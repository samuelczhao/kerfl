import { expect, test } from "bun:test";
import { ClaudeStream, cleanTitle, parseClaudeCommands } from "../src/server/drivers/claude.ts";
import { codexCommand, CodexStream } from "../src/server/drivers/codex.ts";
import { nextSameVendorAccount, withCatchUp } from "../src/server/handoff.ts";
import type { Account, AgentEvent, CommandRun, Message } from "../src/server/types.ts";

const cleanExit = { exitCode: 0, stderrTail: "", aborted: false };

function rateLimit(status: string): string {
  return JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { status, resetsAt: 1797123600, rateLimitType: "seven_day", utilization: 0.96 },
  });
}

test("Claude: a usage warning is reported but the turn still succeeds", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  stream.push(JSON.stringify({ type: "system", subtype: "init", session_id: "abc" }));
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "pong" }] } }));
  stream.push(rateLimit("allowed_warning"));
  stream.push(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "pong" }));

  expect(stream.outcome(cleanExit)).toEqual({ status: "ok" });
  expect(stream.nativeSessionId).toBe("abc");
  expect(stream.text).toBe("pong");
  expect(events).toContainEqual({ type: "usage", window: "seven_day", utilization: 0.96, resetsAt: 1797123600, status: "allowed_warning" });
});

test("Claude: a rejected rate limit ends the turn as out of usage with its reset time", () => {
  const stream = new ClaudeStream(() => {});
  stream.push(rateLimit("rejected"));
  stream.push(JSON.stringify({ type: "result", is_error: true, result: "You've hit your weekly limit" }));

  expect(stream.outcome({ ...cleanExit, exitCode: 1 })).toEqual({ status: "limit", resetsAt: 1797123600, detail: "seven_day limit reached" });
});

test("Claude: a logged-out account is told apart from a failure", () => {
  const stream = new ClaudeStream(() => {});
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } }));
  stream.push(JSON.stringify({ type: "result", is_error: true, result: "Not logged in · Please run /login" }));

  expect(stream.outcome(cleanExit).status).toBe("logged_out");
  expect(stream.text).toBe("");
});

test("Codex: messages, commands and the thread id are read from the event stream", () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));
  stream.push(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
  stream.push(JSON.stringify({ type: "item.started", item: { id: "i1", type: "command_execution", command: "echo hi", status: "in_progress" } }));
  stream.push(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "command_execution", command: "echo hi", aggregated_output: "hi\n", exit_code: 0, status: "completed" } }));
  stream.push(JSON.stringify({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "done" } }));

  expect(stream.outcome(cleanExit)).toEqual({ status: "ok" });
  expect(stream.nativeSessionId).toBe("t1");
  expect(stream.text).toBe("done");
  expect(events.map((event) => event.type)).toEqual(["tool", "tool_result", "text"]);
});

test("Codex: a remark that is no failure, such as on a model it does not know, shows its words as a step", () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));
  const message = "Model metadata for `made-up/large` not found. Defaulting to fallback metadata.";
  stream.push(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "error", message } }));

  expect(events[0]).toMatchObject({ type: "tool", name: "error", summary: message });
  expect(stream.outcome(cleanExit)).toEqual({ status: "ok" });
});

test("Codex: a failed turn that mentions the usage limit counts as out of usage", () => {
  const stream = new CodexStream(() => {});
  stream.push(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } }));

  expect(stream.outcome({ ...cleanExit, exitCode: 1 }).status).toBe("limit");
});

function message(seq: number, role: Message["role"], text: string): Message {
  return { seq, role, vendor: role === "assistant" ? "claude" : null, accountId: null, text, createdAt: 0 };
}

test("catch-up keeps the original ask and the newest messages when the history is too long", () => {
  const long = "x".repeat(3900);
  const history = [message(1, "user", "ORIGINAL ASK"), ...Array.from({ length: 12 }, (_, index) => message(index + 2, "assistant", `${index}:${long}`))];

  const prompt = withCatchUp("now do this", history);

  expect(prompt).toContain("User: ORIGINAL ASK");
  expect(prompt).toContain("11:x");
  expect(prompt).not.toContain("Assistant (claude): 0:x");
  expect(prompt).toMatch(/\[\d+ earlier messages left out\]/);
  expect(prompt.endsWith("now do this")).toBe(true);
});

test("catch-up gives what no agent has read whole, however much else there is, and says where something is left out", () => {
  const long = "x".repeat(3900);
  const pasted = `PASTED ${"y".repeat(30_000)} END`;
  const history = Array.from({ length: 20 }, (_, index) => message(index + 1, "assistant", `${index + 1}:${long}`));
  history[3] = { ...message(4, "user", pasted), unread: true };
  history[6] = { ...message(7, "note", `A REPORT ${long}`), unread: true };

  const prompt = withCatchUp("now do this", history);

  expect(prompt).toContain(`User: ${pasted}`);
  const parts = prompt.split("\n\n").map((part) => part.match(/^Assistant \(claude\): \d+|PASTED|A REPORT|^\[\d+ earlier.*|^\[End/)?.[0]).filter(Boolean);
  expect(parts).toEqual([
    "Assistant (claude): 1",
    "[2 earlier messages left out]",
    "PASTED",
    "[2 earlier messages left out]",
    "A REPORT",
    "[8 earlier messages left out]",
    ...[16, 17, 18, 19, 20].map((seq) => `Assistant (claude): ${seq}`),
    "[End",
  ]);
});

test("catch-up leaves the prompt alone when nothing was missed", () => {
  expect(withCatchUp("hello", [message(1, "system", "Switched.")])).toBe("hello");
});

test("the next account is chosen within the same vendor only", () => {
  const accounts: Account[] = [
    { id: "claude-a", vendor: "claude", label: "A" },
    { id: "codex-a", vendor: "codex", label: "C", configDir: "/nowhere/codex-a" },
    { id: "claude-b", vendor: "claude", label: "B" },
  ];

  expect(nextSameVendorAccount(accounts, "claude", "claude-a", () => false)?.id).toBe("claude-b");
  expect(nextSameVendorAccount(accounts, "claude", "claude-a", (id) => id === "claude-b")).toBeNull();
  expect(nextSameVendorAccount(accounts, "codex", "codex-a", () => false)).toBeNull();
});

test("Claude: a subagent's steps carry its call id and its words stay out of the reply", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "task1", name: "Task", input: { description: "Find the bug" } }] } }));
  stream.push(JSON.stringify({ type: "assistant", parent_tool_use_id: "task1", message: { content: [{ type: "text", text: "Looking in src" }] } }));
  stream.push(JSON.stringify({ type: "assistant", parent_tool_use_id: "task1", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "a.ts" } }] } }));
  stream.push(JSON.stringify({ type: "user", parent_tool_use_id: "task1", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "code" }] } }));
  stream.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "task1", content: "Found it" }] } }));
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Fixed." }] } }));

  expect(stream.text).toBe("Fixed.");
  expect(events).toEqual([
    { type: "tool", id: "task1", name: "Task", summary: "Find the bug" },
    { type: "text", text: "Looking in src", parent: "task1" },
    { type: "tool", id: "r1", name: "Read", summary: "a.ts", parent: "task1" },
    { type: "tool_result", id: "r1", ok: true, summary: "code", parent: "task1" },
    { type: "tool_result", id: "task1", ok: true, summary: "Found it" },
    { type: "text", text: "Fixed." },
  ]);
});

test("Claude Code's handshake answer becomes the / menu, with MCP prompts typed the way the app expects", () => {
  const answer = JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "kerfl-commands",
      response: {
        commands: [
          { name: "haiku", description: "Turns a text into a haiku", argumentHint: "[file]", descriptionEnding: " (user)" },
          { name: "compact", description: "Free up context", argumentHint: "<instructions>", builtin: true },
          { name: "code-review", description: "A long description", menuDescription: "Review the current diff", argumentHint: "" },
          { name: "spell-check", description: "Checks the spelling (project)", argumentHint: "", descriptionEnding: " (project)" },
          { name: "weather:today (MCP)", description: "Today's weather", argumentHint: "" },
          { name: "__remote-workflow", description: "internal", argumentHint: "" },
        ],
      },
    },
  });
  expect(parseClaudeCommands('{"type":"system","subtype":"hook_started"}')).toBeNull();
  expect(parseClaudeCommands(answer)).toEqual([
    { name: "haiku", description: "Turns a text into a haiku", argumentHint: "[file]", source: "user", builtin: false },
    { name: "compact", description: "Free up context", argumentHint: "<instructions>", source: "", builtin: true },
    { name: "code-review", description: "Review the current diff", argumentHint: "", source: "", builtin: false },
    { name: "spell-check", description: "Checks the spelling", argumentHint: "", source: "project", builtin: false },
    { name: "mcp__weather__today", label: "weather:today (MCP)", description: "Today's weather", argumentHint: "", source: "MCP", builtin: false },
  ]);
});

test("a built-in command's answer is shown, while a limit message sent the same way is not", () => {
  const events: AgentEvent[] = [];
  const answered = new ClaudeStream((event) => events.push(event));
  answered.push(JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "## Context Usage" }] } }));
  answered.push(JSON.stringify({ type: "result", is_error: false, result: "## Context Usage" }));
  expect(answered.text).toBe("## Context Usage");
  expect(events).toEqual([{ type: "text", text: "## Context Usage" }]);

  const limited = new ClaudeStream((event) => events.push(event));
  limited.push(JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your limit" }] } }));
  limited.push(JSON.stringify({ type: "result", is_error: true, result: "You've hit your limit" }));
  expect(limited.text).toBe("");
  expect(events).toHaveLength(1);
});

test("live typing and thinking are reported, and only for the main agent", () => {
  const events: AgentEvent[] = [];
  let results = 0;
  const stream = new ClaudeStream((event) => events.push(event), () => results++);
  stream.push(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } }));
  stream.push(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } }));
  stream.push(JSON.stringify({ type: "stream_event", parent_tool_use_id: "agent-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "sub" } } }));
  stream.push(JSON.stringify({ type: "result", is_error: false, result: "Hello" }));
  expect(events).toEqual([{ type: "thinking" }, { type: "text_delta", text: "Hel" }]);
  expect(results).toBe(1);
});

test("a tool call carries the agent's description and, for an edit, the lines it changes", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  stream.push(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test", description: "Run the tests" } },
          { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/w/a.py", old_string: "a\nb\nc\nd", new_string: "a\nb\nC\nd" } },
        ],
      },
    }),
  );
  expect(events).toEqual([
    { type: "tool", id: "t1", name: "Bash", summary: "bun test", title: "Run the tests" },
    { type: "tool", id: "t2", name: "Edit", summary: "/w/a.py", change: " a\n b\n-c\n+C\n d" },
  ]);
});

test("an edit's change keeps moved-around unchanged lines as context, not as removed and added", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const old_string = "    return a + b\n\n\ndef subtract(a, b):";
  const new_string = '    """Add."""\n    return a + b\n\n\ndef minus(a, b):';
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Edit", input: { file_path: "/w/c.py", old_string, new_string } }] } }));
  expect(events[0]).toMatchObject({ change: '+    """Add."""\n     return a + b\n \n \n-def subtract(a, b):\n+def minus(a, b):' });
});

test("a model-written title is trimmed to one plain line, and anything that is not a title is refused", () => {
  expect(cleanTitle('{"title": "Sort recipes by cooking time"}')).toBe("Sort recipes by cooking time");
  expect(cleanTitle('```json\n{"title": "Python zip() with unequal lengths"}\n```')).toBe("Python zip() with unequal lengths");
  expect(cleanTitle("Rename subtract and document add")).toBe("Rename subtract and document add");
  expect(cleanTitle('\n"Fix the login button."\n')).toBe("Fix the login button");
  expect(cleanTitle("Title: Plan the Q3 launch")).toBe("Plan the Q3 launch");
  expect(cleanTitle("Label: Reply with OK")).toBe("Reply with OK");
  expect(cleanTitle("")).toBeNull();
  expect(cleanTitle("I can't write a title for this because the message is empty and there is nothing to go on here")).toBeNull();
});

test("a step's summary is the field that says what it is about, not the whole input", () => {
  const { summarizeInput } = require("../src/server/spawn.ts") as typeof import("../src/server/spawn.ts");
  expect(summarizeInput({ skill: "bake-bread" })).toBe("bake-bread");
  expect(summarizeInput({ items: [{ content: "Read notes" }], intro: "Checking the notes first." })).toBe("Checking the notes first.");
  expect(summarizeInput({ limit: 5 })).toBe('{"limit":5}');
});

test("at the end of a turn the stream reports how full the main conversation's context window is", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const usage = (input: number) => ({ input_tokens: input, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 20 });
  stream.push(JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", usage: usage(5), content: [{ type: "text", text: "hi" }] } }));
  stream.push(JSON.stringify({ type: "assistant", parent_tool_use_id: "task-1", message: { model: "claude-haiku-5-5", usage: usage(90000), content: [] } }));
  stream.push(JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", usage: usage(7), content: [] } }));
  stream.push(JSON.stringify({ type: "result", is_error: false, result: "hi", modelUsage: { "claude-sonnet-5-5": { contextWindow: 1000000 }, "claude-haiku-5-5": { contextWindow: 200000 } } }));
  expect(events.filter((event) => event.type === "context")).toEqual([{ type: "context", used: 1127, window: 1000000 }]);
});

test("an overload that lasts is told once, and again only after the API has answered in between", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const retry = (attempt: number, error = "overloaded") => stream.push(JSON.stringify({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 1000, error }));
  for (const attempt of [1, 4, 5, 6, 6]) retry(attempt);
  retry(9, "unknown");
  expect(events).toEqual([{ type: "notice", text: "The API is overloaded. This turn keeps trying for up to 6 hours." }]);

  stream.push(JSON.stringify({ type: "assistant", message: { content: [] } }));
  retry(1);
  expect(events).toHaveLength(1);
  retry(5);
  expect(events).toHaveLength(2);
});

test("the context is measured against the point where Claude Code says it compacts the conversation", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const start = { type: "stream_event", event: { type: "message_start" } };
  const said = { type: "assistant", message: { model: "claude-opus-5-6", usage: { input_tokens: 183_500 }, content: [{ type: "text", text: "hi" }] } };
  const result = { type: "result", is_error: false, result: "hi", modelUsage: { "claude-opus-5-6": { contextWindow: 1_000_000 } } };
  const answer = (response: object) => ({ type: "control_response", response: { subtype: "success", request_id: "kerfl-context", response } });
  const push = (...lines: object[]) => lines.forEach((line) => stream.push(JSON.stringify(line)));

  expect(stream.takeContextRequest()).toBeNull();
  push({ ...start, parent_tool_use_id: "task-1" });
  expect(stream.takeContextRequest()).toBeNull();
  push(start);
  expect(JSON.parse(stream.takeContextRequest()!)).toEqual({ type: "control_request", request_id: "kerfl-context", request: { subtype: "get_context_usage", detail: "summary" } });
  push(said, result);
  push(start);
  expect(stream.takeContextRequest()).toBeNull();
  push(answer({ isAutoCompactEnabled: true, autoCompactThreshold: 367_000, maxTokens: 400_000 }), said, result);

  push({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } }, start);
  expect(stream.takeContextRequest()).not.toBeNull();
  push(answer({ isAutoCompactEnabled: false, autoCompactThreshold: 367_000 }), said, result);

  const windows = events.flatMap((event) => (event.type === "context" ? [event.window] : []));
  expect(windows).toEqual([null, 367_000, 1_000_000]);
});

test("browser tools that are still starting when the turn begins are asked about with each reply until that is known", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const push = (line: object) => stream.push(JSON.stringify(line));
  const begins = (status: string) => push({ type: "system", subtype: "init", mcp_servers: [{ name: "kerfl", status: "connected" }, { name: "kerfl-chrome", status }] });
  const reply = () => push({ type: "stream_event", event: { type: "message_start" } });
  const answer = (status: string) => push({ type: "control_response", response: { subtype: "success", request_id: "kerfl-servers", response: { mcpServers: [{ name: "slow", status: "failed" }, { name: "kerfl-chrome", status }] } } });
  const told = () => events.filter((event) => event.type === "no_browser_tools").length;

  begins("connected");
  reply();
  expect(stream.takeServersRequest()).toBeNull();

  begins("pending");
  expect(stream.takeServersRequest()).toBeNull();
  reply();
  expect(JSON.parse(stream.takeServersRequest()!)).toEqual({ type: "control_request", request_id: "kerfl-servers", request: { subtype: "mcp_status" } });
  expect(stream.takeServersRequest()).toBeNull();
  answer("pending");
  reply();
  expect(stream.takeServersRequest()).not.toBeNull();
  expect(told()).toBe(0);
  answer("failed");
  expect(told()).toBe(1);
  reply();
  expect(stream.takeServersRequest()).toBeNull();
});

test("a compaction is reported with its sizes, and the context shrinks to the size after it", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  stream.push(JSON.stringify({ type: "system", subtype: "status", status: "compacting" }));
  stream.push(JSON.stringify({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 9727, post_tokens: 4714 } }));
  stream.push(JSON.stringify({ type: "result", is_error: false, result: "", modelUsage: {} }));
  expect(events).toEqual([
    { type: "compacting", since: expect.any(Number) },
    { type: "compacting", since: null },
    { type: "compacted", byUser: true, before: 9727, after: 4714 },
    { type: "context", used: 4714, window: null },
  ]);
  const { compactedNote } = require("../src/server/engine.ts") as typeof import("../src/server/engine.ts");
  expect(compactedNote(true, 9727, 4714)).toBe("Conversation compacted (10k → 5k tokens).");
  expect(compactedNote(false, null, null)).toBe("The conversation was getting long, so it was compacted.");
});

test("a compaction is told of once when it begins, though Claude Code repeats itself, and once when it ends, also in vain or with the run", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const status = (more: object) => stream.push(JSON.stringify({ type: "system", subtype: "status", ...more }));
  const began = { type: "compacting", since: expect.any(Number) };
  const ended = { type: "compacting", since: null };

  status({ status: "requesting" });
  status({ status: null });
  expect(events).toEqual([]);

  const before = Date.now();
  status({ status: "compacting", compact_output_chars: 0 });
  status({ status: "compacting", compact_output_chars: 800 });
  expect(events).toEqual([began] as AgentEvent[]);
  const [first] = events.splice(0);
  expect(first!.type === "compacting" && first!.since! >= before && first!.since! <= Date.now()).toBe(true);

  status({ status: null, compact_result: "failed", compact_error: "too_few_groups" });
  expect(events.splice(0)).toEqual([ended] as AgentEvent[]);

  status({ status: "compacting" });
  stream.close();
  stream.close();
  expect(events).toEqual([began, ended] as AgentEvent[]);
});

test("a suggested next message is kept only when it is one short line", () => {
  const { cleanSuggestion } = require("../src/server/drivers/claude.ts") as typeof import("../src/server/drivers/claude.ts");
  expect(cleanSuggestion('{"next": "  write the rename script "}')).toBe("write the rename script");
  expect(cleanSuggestion('Sure: {"next": "\\"yes, go ahead\\""}')).toBe("yes, go ahead");
  expect(cleanSuggestion('{"next": ""}')).toBeNull();
  expect(cleanSuggestion('{"next": "one\\ntwo"}')).toBeNull();
  expect(cleanSuggestion(`{"next": "${"word ".repeat(40)}"}`)).toBeNull();
  expect(cleanSuggestion("write the rename script")).toBeNull();
});

test("Claude: input stays open while a background task runs, and the turn ends after the follow-up answer", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  const task = { task_id: "b1", task_type: "local_bash", description: "sleep" };

  line({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
  line({ type: "assistant", message: { content: [{ type: "text", text: "STARTED" }] } });
  line({ type: "result", subtype: "success", result: "STARTED" });
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);

  line({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);

  line({ type: "system", subtype: "init" });
  line({ type: "assistant", message: { content: [{ type: "text", text: "DONE" }] } });
  line({ type: "result", subtype: "success", result: "DONE", origin: { kind: "task-notification" } });
  expect(stream.done).toBe(true);
  expect(inputEnded).toBe(1);
});

test("Claude: a lead that starts new watchers when its last one finishes can still be sent messages", () => {
  const events: AgentEvent[] = [];
  let inputEnded = 0;
  const stream = new ClaudeStream((event) => events.push(event), () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  const echo = (text: string) => line({ type: "user", isReplay: true, message: { role: "user", content: text } });
  const tasks = (...ids: string[]) => line({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((task_id) => ({ task_id, task_type: "local_bash" })) });
  const answer = (text: string, origin?: object) => {
    line({ type: "assistant", message: { content: [{ type: "text", text }] } });
    line({ type: "result", subtype: "success", result: text, ...(origin ? { origin } : {}) });
  };
  const wake = { kind: "task-notification" };

  echo("build the docs and put them online");
  tasks("release");
  answer("Done; watching the release.");
  line({ type: "system", subtype: "task_notification", status: "completed" });
  tasks();
  line({ type: "system", subtype: "init" });
  tasks("stack");
  answer("The stack is creating; watching it.", wake);
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);
  expect(events.at(-1)).toEqual({ type: "background", tasks: 1, idle: true });

  stream.noteSent();
  echo("is the site up yet?");
  answer("Still creating.");
  expect(inputEnded).toBe(0);

  line({ type: "system", subtype: "task_notification", status: "completed" });
  tasks();
  line({ type: "system", subtype: "init" });
  answer("The stack is up.", wake);
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: a task that finishes while the agent writes its answer keeps the input open for the answer to it", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "system", subtype: "init" });
  line({ type: "user", isReplay: true, message: { role: "user", content: "start the watcher" } });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
  line({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  line({ type: "assistant", message: { content: [{ type: "text", text: "Watching." }] } });
  line({ type: "result", subtype: "success", result: "Watching." });
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);

  line({ type: "system", subtype: "init" });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b2" }] });
  line({ type: "assistant", message: { content: [{ type: "text", text: "It finished; watching the next step." }] } });
  line({ type: "result", subtype: "success", result: "It finished; watching the next step.", origin: { kind: "task-notification" } });
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);
});

test("Claude: news of a task folded into the answer, or of one the agent stopped, ends the turn with that answer", () => {
  const run = (finish: (line: (event: object) => void) => void) => {
    let inputEnded = 0;
    const stream = new ClaudeStream(() => {}, () => inputEnded++);
    const line = (event: object) => stream.push(JSON.stringify(event));
    line({ type: "user", isReplay: true, message: { role: "user", content: "start the watcher" } });
    line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
    finish(line);
    line({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    line({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } });
    line({ type: "result", subtype: "success", result: "Done." });
    return { inputEnded, done: stream.done, unread: stream.unread };
  };
  const folded = run((line) => {
    line({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" });
    line({ type: "user", isReplay: true, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>…</task-notification>" } });
  });
  const stopped = run((line) => line({ type: "system", subtype: "task_notification", task_id: "b1", status: "stopped" }));
  expect(folded).toEqual({ inputEnded: 1, done: true, unread: 0 });
  expect(stopped).toEqual({ inputEnded: 1, done: true, unread: 0 });
});

test("Claude: news of a finished task folded into the answer is not taken for the user's message", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "user", isReplay: true, message: { role: "user", content: "start the watcher" } });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
  stream.noteSent();
  line({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  line({ type: "user", isReplay: true, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>…</task-notification>" } });
  line({ type: "result", subtype: "success", result: "The watcher is done." });
  expect(stream.unread).toBe(1);
  expect(inputEnded).toBe(0);

  line({ type: "user", isReplay: true, message: { role: "user", content: "and the logs?" } });
  line({ type: "result", subtype: "success", result: "Clean." });
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: when no answer starts after the last background task finishes, the input ends so Claude Code can exit", async () => {
  const run = (wakes: boolean) => {
    let inputEnded = 0;
    const stream = new ClaudeStream(() => {}, () => inputEnded++, null, 5);
    const line = (event: object) => stream.push(JSON.stringify(event));
    line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
    line({ type: "result", subtype: "success", result: "Watching." });
    line({ type: "system", subtype: "task_notification", status: "completed" });
    line({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    if (wakes) line({ type: "system", subtype: "init" });
    return () => inputEnded;
  };
  const silent = run(false);
  const woken = run(true);
  expect(silent()).toBe(0);
  await Bun.sleep(30);
  expect(silent()).toBe(1);
  expect(woken()).toBe(0);
});

test("Claude: once everything is answered, the stream says the turn only waits on its background tasks", () => {
  const events: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }, { task_id: "b2" }] });
  line({ type: "assistant", message: { content: [{ type: "text", text: "Started both." }] } });
  line({ type: "result", subtype: "success", result: "Started both." });
  expect(events.filter((event) => event.type === "background")).toEqual([
    { type: "background", tasks: 2, idle: false },
    { type: "background", tasks: 2, idle: true },
  ]);
});

test("Claude: a turn with no background task ends its input at the result and is done", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }));
  stream.push(JSON.stringify({ type: "result", subtype: "success", result: "hi" }));
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: the empty result sent on resuming a session whose tasks died does not end the turn", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "system", subtype: "task_notification", task_id: "w1", status: "stopped" });
  line({ type: "result", subtype: "success", result: "", num_turns: 0, origin: { kind: "task-notification" } });
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);

  line({ type: "assistant", message: { content: [{ type: "text", text: "They stopped; restarting them." }] } });
  line({ type: "result", subtype: "success", result: "They stopped; restarting them.", num_turns: 1 });
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
  expect(stream.text).toBe("They stopped; restarting them.");
});

test("Claude: a message sent into the turn keeps its input open until that message is answered too", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  stream.noteSent();
  stream.push(JSON.stringify({ type: "result", subtype: "success", result: "first" }));
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);
  stream.push(JSON.stringify({ type: "result", subtype: "success", result: "second" }));
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: a message folded into the answer being written ends the turn with that one result", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  const echo = (text: string) => line({ type: "user", isReplay: true, message: { role: "user", content: text } });

  echo("run sleep 12, then say ONE");
  stream.noteSent();
  line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 12" } }] } });
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "" }] } });
  echo("also, what is 2+2?");
  line({ type: "assistant", message: { content: [{ type: "text", text: "ONE\n\n4" }] } });
  line({ type: "result", subtype: "success", result: "ONE\n\n4", num_turns: 2 });

  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: a message taken in after a result keeps the turn open until its own answer", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  const echo = (text: string) => line({ type: "user", isReplay: true, message: { role: "user", content: text } });

  echo("first");
  stream.noteSent();
  line({ type: "result", subtype: "success", result: "first answer" });
  expect(inputEnded).toBe(0);
  expect(stream.done).toBe(false);

  echo("second");
  line({ type: "assistant", message: { content: [{ type: "text", text: "second answer" }] } });
  line({ type: "result", subtype: "success", result: "second answer" });
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("with a reply handler, each answer is handed over as it finishes, and what came before a message sent mid-turn goes first", () => {
  const replies: string[] = [];
  const stream = new ClaudeStream(() => {}, () => {}, (text) => replies.push(text));
  const said = (text: string) => stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  const result = (text: string) => stream.push(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }));

  said("Looking now.");
  stream.handOver();
  stream.noteSent();
  said("Found it.");
  result("Found it.");
  said("And the second answer.");
  result("And the second answer.");

  expect(replies).toEqual(["Looking now.", "Found it.", "And the second answer."]);
  expect(stream.text).toBe("");
});

test("a reply handler gets no empty part, and a failed turn's text stays with its outcome", () => {
  const replies: string[] = [];
  const stream = new ClaudeStream(() => {}, () => {}, (text) => replies.push(text));
  stream.handOver();
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Partway" }] } }));
  stream.push(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error" }));
  expect(replies).toEqual([]);
  expect(stream.text).toBe("Partway");
});

test("Claude: a message sent while /compact runs is still to be read when that ends, though the command is echoed twice", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "system", subtype: "status", status: "compacting" });
  stream.noteSent();
  line({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 27403, post_tokens: 4438 } });
  line({ type: "user", isReplay: true, local_command_run: { command: "compact", args: "" }, message: { role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" } });
  line({ type: "user", isReplay: true, message: { role: "user", content: "<command-name>/compact</command-name>" } });
  line({ type: "result", subtype: "success", is_error: false, result: "" });
  expect([stream.unread, inputEnded, stream.done]).toEqual([1, 0, false]);

  line({ type: "user", isReplay: true, message: { role: "user", content: "What is 2+2?" } });
  line({ type: "result", subtype: "success", is_error: false, result: "4" });
  expect([stream.unread, inputEnded, stream.done]).toEqual([0, 1, true]);
});

test("Claude: a message dropped just after the last answer ends the turn, for nothing more is to come", () => {
  let inputEnded = 0;
  const settled: boolean[] = [];
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "user", isReplay: true, message: { role: "user", content: "build it" } });
  stream.noteSent();
  line({ type: "result", subtype: "success", is_error: false, result: "Built." });
  expect([stream.unread, inputEnded]).toEqual([1, 0]);
  stream.onTakenBack("r1", (dropped) => settled.push(dropped));
  line({ type: "control_response", response: { subtype: "success", request_id: "r1", response: { cancelled: true } } });
  expect([stream.unread, inputEnded, stream.done, settled]).toEqual([0, 1, true, [true]]);

  stream.onTakenBack("r2", (dropped) => settled.push(dropped));
  stream.close();
  expect(settled).toEqual([true, false]);
});

test("Claude: a request the account turns away ends the turn at once, whatever background tasks are running", () => {
  const events: AgentEvent[] = [];
  let inputEnded = 0;
  const stream = new ClaudeStream((event) => events.push(event), () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  line({ type: "user", isReplay: true, message: { role: "user", content: "watch the release" } });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }, { task_id: "b2" }] });
  line({ type: "assistant", message: { content: [{ type: "text", text: "Watching." }] } });
  line({ type: "result", subtype: "success", is_error: false, result: "Watching." });
  stream.noteSent();
  expect(stream.done).toBe(false);

  stream.push(rateLimit("rejected"));
  expect(stream.refused).toBeNull();
  line({ type: "result", subtype: "success", is_error: true, result: "You've hit your weekly limit", origin: { kind: "task-notification" } });

  expect(stream.refused).toEqual({ status: "limit", resetsAt: 1797123600, detail: "seven_day limit reached" });
  expect(inputEnded).toBe(1);
  expect(stream.lostTasks).toBe(2);
  expect(stream.unread).toBe(1);
  expect(events.at(-1)).toEqual({ type: "background", tasks: 0, idle: false });
});

test("Claude: a login that is gone ends the turn at once too, and any other failed request does not", () => {
  const end = (result: string) => {
    const stream = new ClaudeStream(() => {});
    stream.push(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] }));
    stream.push(JSON.stringify({ type: "result", is_error: true, result }));
    return stream.refused?.status ?? null;
  };
  expect(end("Not logged in · Please run /login")).toBe("logged_out");
  expect(end("API Error: 500 Internal server error")).toBeNull();
});

test("Claude: the turn ends with its last background task when an earlier message was folded into another's answer", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  const echo = (text: string) => line({ type: "user", isReplay: true, message: { role: "user", content: text } });
  echo("start the watcher");
  stream.noteSent();
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }, { task_id: "b2" }] });
  echo("and tell me when it is done");
  line({ type: "result", subtype: "success", result: "Started." });
  expect(stream.done).toBe(false);

  for (const left of [[{ task_id: "b2" }], []]) {
    line({ type: "system", subtype: "task_notification", status: "completed" });
    line({ type: "system", subtype: "background_tasks_changed", tasks: left });
    line({ type: "assistant", message: { content: [{ type: "text", text: "One is done." }] } });
    line({ type: "result", subtype: "success", result: "One is done.", origin: { kind: "task-notification" } });
  }
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: a message folded into the answer to a finished task counts as answered", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  const line = (event: object) => stream.push(JSON.stringify(event));
  const echo = (text: string) => line({ type: "user", isReplay: true, message: { role: "user", content: text } });
  echo("start the watcher");
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
  line({ type: "result", subtype: "success", result: "Started." });

  line({ type: "system", subtype: "task_notification", status: "completed" });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 1" } }] } });
  stream.noteSent();
  echo("how is it going?");
  line({ type: "assistant", message: { content: [{ type: "text", text: "It is done." }] } });
  line({ type: "result", subtype: "success", result: "It is done.", origin: { kind: "task-notification" } });
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});

test("Claude: the stream says when the agent only waits on its tasks, and when it is at work again", () => {
  const waits: boolean[] = [];
  const stream = new ClaudeStream((event) => event.type === "background" && waits.push(event.idle));
  const line = (event: object) => stream.push(JSON.stringify(event));
  const text = (words: string) => line({ type: "assistant", message: { content: [{ type: "text", text: words }] } });
  line({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }, { task_id: "b2" }] });
  text("Started.");
  line({ type: "result", subtype: "success", result: "Started." });
  expect(waits).toEqual([false, true]);

  line({ type: "assistant", parent_tool_use_id: "agent-1", message: { content: [{ type: "text", text: "A subagent at work" }] } });
  expect(waits).toHaveLength(2);
  text("One finished; looking.");
  text("Still looking.");
  expect(waits).toEqual([false, true, false]);
  line({ type: "result", subtype: "success", result: "Still looking.", origin: { kind: "task-notification" } });
  stream.noteSent();
  expect(waits).toEqual([false, true, false, true, false]);
});

test("Claude: a command counts as passed only when its result proves exit 0, in the background too, and a subagent's commands are left out", () => {
  const runs: CommandRun[] = [];
  const stream = new ClaudeStream(() => {}, undefined, null, undefined, (run) => runs.push(run));
  const use = (id: string, command: string, parent?: string) =>
    stream.push(JSON.stringify({ type: "assistant", parent_tool_use_id: parent ?? null, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } }));
  const result = (id: string, details: unknown, isError?: boolean) =>
    stream.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "", is_error: isError }] }, tool_use_result: details }));
  const plain = { stdout: "", stderr: "", interrupted: false };
  const notified = (id: string, status: string, summary: string) => stream.push(JSON.stringify({ type: "system", subtype: "task_notification", tool_use_id: id, status, summary }));

  use("good", "true");
  result("good", plain, false);
  use("bad", "false");
  result("bad", "Error: Exit code 1", true);
  use("quiet", "test -f nope");
  result("quiet", { ...plain, returnCodeInterpretation: "Condition is false", exitMeaning: "condition_false" });
  use("bare", "true");
  result("bare", undefined);
  use("inside", "true", "agent-1");
  expect(runs).toEqual([
    { id: "good", command: "true" },
    { id: "good", passed: true },
    { id: "bad", command: "false" },
    { id: "bad", passed: false },
    { id: "quiet", command: "test -f nope" },
    { id: "quiet", passed: false },
    { id: "bare", command: "true" },
    { id: "bare", passed: false },
  ]);

  runs.length = 0;
  use("slow", "sleep 9; test -f nope");
  notified("slow", "completed", "Look for nope");
  expect(runs).toHaveLength(1);
  result("slow", { ...plain, returnCodeInterpretation: "Condition is false" });
  expect(runs.at(-1)).toEqual({ id: "slow", passed: false });

  runs.length = 0;
  for (const id of ["later", "grep", "killed"]) {
    use(id, "slow");
    result(id, { ...plain, backgroundTaskId: `task-${id}` }, false);
  }
  expect(runs.filter((run) => "passed" in run)).toEqual([]);
  notified("later", "completed", 'Background command "slow" completed (exit code 0)');
  notified("grep", "completed", 'Background command "slow" completed (exit code 1: No matches found)');
  notified("killed", "killed", 'Background command "slow" was stopped');
  expect(runs.filter((run) => "passed" in run)).toEqual([
    { id: "later", passed: true },
    { id: "grep", passed: false },
    { id: "killed", passed: false },
  ]);
});

test("Codex: a command is read out of the shell call it is reported in, and passes on exit 0 only", () => {
  expect(codexCommand("/bin/zsh -lc 'test -f nope.txt'")).toBe("test -f nope.txt");
  expect(codexCommand(`/bin/zsh -lc "echo hi && echo 'a b' \\"c\\""`)).toBe(`echo hi && echo 'a b' "c"`);
  expect(codexCommand(`bash -lc 'echo '"'"'x'"'"' done'`)).toBe("echo 'x' done");
  expect(codexCommand("/bin/zsh -lc true")).toBe("true");
  expect(codexCommand("bun test")).toBe("bun test");
  expect(codexCommand("/bin/zsh -lc 'bun test' extra")).toBe("/bin/zsh -lc 'bun test' extra");

  const runs: CommandRun[] = [];
  const stream = new CodexStream(() => {}, (run) => runs.push(run));
  const item = (type: string, id: string, exit_code: number | null, status: string) =>
    stream.push(JSON.stringify({ type, item: { id, type: "command_execution", command: "/bin/zsh -lc 'bun test'", aggregated_output: "", exit_code, status } }));
  item("item.started", "item_0", null, "in_progress");
  item("item.completed", "item_0", 1, "failed");
  item("item.started", "item_1", null, "in_progress");
  item("item.completed", "item_1", 0, "completed");
  item("item.completed", "item_2", null, "declined");
  expect(runs).toEqual([
    { id: "item_0", command: "bun test" },
    { id: "item_0", passed: false },
    { id: "item_1", command: "bun test" },
    { id: "item_1", passed: true },
    { id: "item_2", passed: false },
  ]);
});

test("Claude: a slow command in the foreground announces its end too, which is no reason to wait for another answer", () => {
  let inputEnded = 0;
  const stream = new ClaudeStream(() => {}, () => inputEnded++);
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 9" } }] } }));
  stream.push(JSON.stringify({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "t1", task_type: "local_bash" }));
  stream.push(JSON.stringify({ type: "system", subtype: "task_notification", task_id: "b1", tool_use_id: "t1", status: "completed", summary: "Sleep" }));
  stream.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "" }] } }));
  stream.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));
  stream.push(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }));
  expect(inputEnded).toBe(1);
  expect(stream.done).toBe(true);
});
