import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readSubSessionsAtOnce, SUB_SESSIONS_AT_ONCE, type Config } from "../src/server/config.ts";
import { claudeDriver as realClaudeDriver } from "../src/server/drivers/claude.ts";
import { Engine, type AdoptingDriver, type EngineOptions, type UiEvent } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { FOR_USER_RULE } from "../src/server/roles.ts";
import { Store } from "../src/server/store.ts";
import type { Access, Driver, Session, TurnRequest, TurnResult, Vendor } from "../src/server/types.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B", configDir: "/tmp/claude-b" },
    { id: "codex-a", vendor: "codex", label: "Codex A", configDir: "/nowhere/codex-a" },
  ],
};

type Script = (request: TurnRequest) => TurnResult | Promise<TurnResult>;

function fakeDriver(vendor: Vendor, script: Script, calls: TurnRequest[]): Driver {
  return {
    vendor,
    async runTurn(request) {
      calls.push(request);
      return script(request);
    },
  };
}

function reply(text: string, nativeSessionId: string): TurnResult {
  return { outcome: { status: "ok" }, nativeSessionId, text };
}

function setup(claude: Script, codex: Script = () => reply("codex reply", "codex-native"), options: EngineOptions = {}) {
  const store = new Store(":memory:");
  const claudeCalls: TurnRequest[] = [];
  const codexCalls: TurnRequest[] = [];
  const adoptions: string[] = [];
  const claudeDriver: AdoptingDriver = {
    ...fakeDriver("claude", claude, claudeCalls),
    forksNativeSessions: true,
    async adoptSession(nativeSessionId, from, to) {
      adoptions.push(`${nativeSessionId}:${from.id}->${to.id}`);
      return true;
    },
  };
  const engine = new Engine(store, config, { claude: claudeDriver, codex: fakeDriver("codex", codex, codexCalls) }, options);
  const session = store.createSession({ title: "New session", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit" });
  const events: UiEvent[] = [];
  engine.subscribe(session.id, (event) => events.push(event));
  return { store, engine, session, events, claudeCalls, codexCalls, adoptions, claudeDriver };
}

const limit: TurnResult = { outcome: { status: "limit", resetsAt: null, detail: "limit" }, nativeSessionId: "claude-native", text: "" };
/** Out of usage for longer than a session waits by itself, so the user is asked at once. */
const longLimit: TurnResult = { ...limit, outcome: { status: "limit", resetsAt: Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60, detail: "limit" } };

test("an exhausted Claude account hands the same conversation to the next Claude account without asking", async () => {
  const ctx = setup((request) => (request.account.id === "claude-a" ? limit : reply("done on b", "claude-native")));

  await ctx.engine.send(ctx.session.id, "fix the bug");

  expect(ctx.claudeCalls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b"]);
  expect(ctx.claudeCalls[1]!.prompt).toBe("fix the bug");
  expect(ctx.claudeCalls[1]!.nativeSessionId).toBe("claude-native");
  expect(ctx.adoptions).toEqual(["claude-native:claude-a->claude-b"]);
  expect(ctx.store.requireSession(ctx.session.id).accountId).toBe("claude-b");
  expect(ctx.codexCalls).toHaveLength(0);
  expect(ctx.store.listMessages(ctx.session.id).map((message) => message.role)).toEqual(["user", "system", "assistant"]);
});

test("a turn cut off after partial work is continued, not restarted, on the next account", async () => {
  const ctx = setup((request) =>
    request.account.id === "claude-a" ? { ...limit, text: "edited two files" } : reply("finished", "claude-native"),
  );

  await ctx.engine.send(ctx.session.id, "refactor it");

  expect(ctx.claudeCalls[1]!.prompt).toContain("cut off before it finished");
  expect(ctx.claudeCalls[1]!.prompt).not.toContain("Handoff from KerfL");
});

test("when every Claude account is out for days, the session waits for the user instead of moving to another vendor", async () => {
  const ctx = setup(() => longLimit);

  await ctx.engine.send(ctx.session.id, "fix the bug");

  expect(ctx.claudeCalls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b"]);
  expect(ctx.codexCalls).toHaveLength(0);
  expect(ctx.store.requireSession(ctx.session.id).vendor).toBe("claude");
  const ask = ctx.events.find((event) => event.kind === "needs_switch");
  expect(ask?.kind === "needs_switch" && ask.options.map((option) => option.id)).toEqual(["codex-a"]);
});

test("a turn that runs out of attempts says so, and a message its agents never read goes to the next turn", async () => {
  let resets = true;
  const ctx = setup(async (request) => {
    if (!resets) return reply("done", "claude-native");
    request.onSteerable?.(() => true);
    if (ctx.claudeCalls.length === 1) await ctx.engine.send(ctx.session.id, "one more thing");
    request.onSteerable?.(null);
    return { outcome: { status: "limit", resetsAt: 1, detail: "limit" }, nativeSessionId: "claude-native", text: "Partway.", unread: 1 };
  });

  await ctx.engine.send(ctx.session.id, "run the night");

  expect(ctx.claudeCalls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b", "claude-a", "claude-b"]);
  expect(ctx.engine.activity(ctx.session.id)).toBe("failed");
  expect(ctx.store.listMessages(ctx.session.id).at(-1)).toMatchObject({
    role: "system",
    error: true,
    text: "Stopped after 4 attempts: each account this turn moved to ran out of usage or was logged out. Send a message to carry on.",
  });

  resets = false;
  await ctx.engine.send(ctx.session.id, "carry on");
  expect(ctx.claudeCalls.at(-1)!.prompt).toContain("User: one more thing");
});

test("a manual move to another vendor gives it the conversation so far, and a move back sends only what was missed", async () => {
  const ctx = setup(() => reply("claude reply", "claude-native"));

  await ctx.engine.send(ctx.session.id, "first question");
  await ctx.engine.switchTo(ctx.session.id, "codex");
  await ctx.engine.send(ctx.session.id, "second question");

  const codexPrompt = ctx.codexCalls[0]!.prompt;
  expect(codexPrompt).toContain("Handoff from KerfL");
  expect(codexPrompt).toContain("User: first question");
  expect(codexPrompt).toContain("Assistant (claude): claude reply");
  expect(codexPrompt.endsWith("second question")).toBe(true);
  expect(ctx.codexCalls[0]!.nativeSessionId).toBeNull();

  await ctx.engine.switchTo(ctx.session.id, "claude", "claude-a");
  await ctx.engine.send(ctx.session.id, "third question");

  const claudePrompt = ctx.claudeCalls[1]!.prompt;
  expect(ctx.claudeCalls[1]!.nativeSessionId).toBe("claude-native");
  expect(claudePrompt).toContain("User: second question");
  expect(claudePrompt).toContain("Assistant (codex): codex reply");
  expect(claudePrompt).not.toContain("first question");
});

test("picking up after a vendor switch hands over the unanswered request without a new user message", async () => {
  const ctx = setup(() => longLimit);

  await ctx.engine.send(ctx.session.id, "fix the bug");
  await ctx.engine.switchTo(ctx.session.id, "codex");
  await ctx.engine.pickUp(ctx.session.id);

  expect(ctx.codexCalls[0]!.prompt).toContain("User: fix the bug");
  expect(ctx.store.listMessages(ctx.session.id).filter((message) => message.role === "user")).toHaveLength(1);
});

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

async function settle(ctx: Pick<ReturnType<typeof setup>, "engine" | "store">): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    await Bun.sleep(1);
    quiet = ctx.store.listSessions().some((session) => ctx.engine.isRunning(session.id)) ? 0 : quiet + 1;
  }
}

test("a sub-session starts on its parent's account and its report comes back as a turn for the parent", async () => {
  const ctx = setup((request) => reply(request.prompt.includes("Brief from the parent") ? "child finished the audit" : "parent noted", "native"));

  const child = await ctx.engine.startChild(ctx.session.id, { title: "Audit", prompt: "audit the tests" });
  await settle(ctx);

  expect(child.parentId).toBe(ctx.session.id);
  expect(child.accountId).toBe("claude-a");
  expect(ctx.claudeCalls[0]!.prompt).toContain("audit the tests");
  const parentTurn = ctx.claudeCalls[1]!.prompt;
  expect(parentTurn).toContain(`Sub-session "Audit" (${child.id}) finished a turn`);
  expect(parentTurn).toContain("child finished the audit");
  expect(ctx.store.listMessages(ctx.session.id).map((message) => message.role)).toEqual(["system", "note", "assistant"]);
  expect(ctx.engine.family(ctx.session.id).map((member) => [member.relation, member.activity])).toEqual([["child", "idle"]]);
});

test("a long sub-session report reaches its lead with the final reply's ending, not just the opening narration", async () => {
  const narration = Array.from({ length: 4 }, (_, index) => `Step ${index}: ${"working through the merge. ".repeat(80)}`);
  const final = `Merged main.\n${"Checked every conflict. ".repeat(100)}\n48 tests pass. Commit 1a2b3c4.\nLeft: pick a name for the option.`;
  const ctx = setup((request) => {
    if (!request.prompt.includes("Brief from the parent")) return reply("parent noted", "native");
    for (const part of narration) request.onReply?.(part);
    return reply(final, "child-native");
  });

  const child = await ctx.engine.startChild(ctx.session.id, { title: "Merge main", prompt: "merge main" });
  await settle(ctx);

  const report = ctx.store.listMessages(ctx.session.id).find((message) => message.text.startsWith(`[Sub-session "Merge main"`))!.text;
  const body = report.slice(report.indexOf("\n") + 1);
  expect(narration.join("\n\n").length + final.length).toBeGreaterThan(6000);
  expect(body.length).toBeLessThanOrEqual(6000);
  expect(body.endsWith(final)).toBe(true);
  expect(body).toContain("earlier replies from this turn");
  expect(body).toContain(narration.at(-1)!);
  expect(body).not.toContain("Step 0:");

  const read = (await handleMcp(ctx.engine, ctx.store, ctx.session.id, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "read_session", arguments: { session: child.id } },
  })) as { result: { content: { text: string }[] } };
  const text = read.result.content[0]!.text;
  expect(text).toContain(narration[0]!);
  expect(text.endsWith(`assistant: ${final}`)).toBe(true);
});

test("a lead's list of sub-sessions shows the end of each one's last reply", async () => {
  const final = `Merged main.\n${"Checked every conflict. ".repeat(60)}\nLeft: pick a name for the option.`;
  const ctx = setup((request) => reply(request.prompt.includes("Brief from the parent") ? final : "parent noted", "native"));

  await ctx.engine.startChild(ctx.session.id, { title: "Merge main", prompt: "merge main" });
  await settle(ctx);

  const shown = ctx.engine.family(ctx.session.id)[0]!.lastReply!;
  expect(shown.length).toBe(600);
  expect(shown.startsWith("…")).toBe(true);
  expect(final.endsWith(shown.slice(1))).toBe(true);
});

test("a sub-session starts on Opus at extra high, whatever its parent runs on", async () => {
  const ctx = setup(() => reply("ok", "native"));
  ctx.store.updateSession(ctx.session.id, { model: "sonnet", effort: "low" });

  const child = await ctx.engine.startChild(ctx.session.id, { title: "Side task", prompt: "do the side task" });
  await settle(ctx);

  expect([child.model, child.effort]).toEqual(["opus", "xhigh"]);
  const childCall = ctx.claudeCalls.find((call) => call.prompt.includes("do the side task"));
  expect([childCall?.model, childCall?.effort]).toEqual(["opus", "xhigh"]);
});

test("a session that moves back to Claude from another vendor starts on Claude's starting model", async () => {
  const ctx = setup(() => reply("claude reply", "claude-native"));

  await ctx.engine.switchTo(ctx.session.id, "codex");
  expect(ctx.store.requireSession(ctx.session.id).model).toBeNull();
  await ctx.engine.switchTo(ctx.session.id, "claude", "claude-a");

  expect(ctx.store.requireSession(ctx.session.id).model).toBe("fable");
});

test("once one session finds an account out of usage, the rest of the family skips that account", async () => {
  const ctx = setup((request) => (request.account.id === "claude-a" ? limit : reply("ok on b", "claude-native")));

  await ctx.engine.send(ctx.session.id, "first");
  const child = await ctx.engine.startChild(ctx.session.id, { title: "Side task", prompt: "do the side task" });
  await settle(ctx);

  const childCalls = ctx.claudeCalls.filter((call) => call.prompt.includes("do the side task"));
  expect(childCalls.map((call) => call.account.id)).toEqual(["claude-b"]);
  expect(ctx.store.requireSession(child.id).accountId).toBe("claude-b");
});

test("moving a session by hand takes its idle sub-sessions on the same account with it", async () => {
  const ctx = setup(() => reply("done", "claude-native"));
  const child = await ctx.engine.startChild(ctx.session.id, { title: "Side task", prompt: "do the side task" });
  await settle(ctx);

  const { moved } = await ctx.engine.switchTo(ctx.session.id, "claude", "claude-b");

  expect(moved.map((session) => session.id)).toEqual([child.id]);
  expect(ctx.store.requireSession(child.id).accountId).toBe("claude-b");
  expect(ctx.adoptions).toHaveLength(2);
});

test("a session can message only its parent and its own sub-sessions", async () => {
  const ctx = setup(() => reply("done", "claude-native"));
  const child = await ctx.engine.startChild(ctx.session.id, { title: "Side task", prompt: "do the side task" });
  const stranger = ctx.store.createSession({ title: "Other", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit" });
  await settle(ctx);

  expect(() => ctx.engine.sendBetween(child.id, stranger.id, "hello")).toThrow("only message its parent");
  ctx.engine.sendBetween(child.id, ctx.session.id, "question for the parent");
  await settle(ctx);
  expect(ctx.claudeCalls.at(-1)!.prompt).toContain(`Message from the sub-session "Side task"`);
});

test("an approval holds the agent until the user answers, and a denial reaches it as a denial", async () => {
  const answers: string[] = [];
  const ctx = setup(async () => {
    answers.push((await ctx.engine.requestApproval(ctx.session.id, "Bash", { command: "rm -rf build" })).behavior);
    answers.push((await ctx.engine.requestApproval(ctx.session.id, "Bash", { command: "ls" })).behavior);
    return reply("done", "claude-native");
  });

  const turn = ctx.engine.send(ctx.session.id, "clean up");
  await Bun.sleep(1);
  const [first] = ctx.engine.pendingApprovals(ctx.session.id);
  expect(first).toMatchObject({ tool: "Bash", summary: "rm -rf build", canAlwaysAllow: false });
  expect(ctx.engine.activity(ctx.session.id)).toBe("waiting_for_approval");
  expect(ctx.engine.workload()).toEqual({ working: 0, waitingOnUser: 1, next: null });

  ctx.engine.resolveApproval(ctx.session.id, first!.id, "deny");
  await Bun.sleep(1);
  ctx.engine.resolveApproval(ctx.session.id, ctx.engine.pendingApprovals(ctx.session.id)[0]!.id, "allow");
  await turn;

  expect(answers).toEqual(["deny", "allow"]);
  expect(ctx.events.filter((event) => event.kind === "approval" || event.kind === "approval_resolved").map((event) => event.kind)).toEqual([
    "approval",
    "approval_resolved",
    "approval",
    "approval_resolved",
  ]);
});

test("always allowing a tool stops the questions for that tool in that session only", async () => {
  const answers: string[] = [];
  const ctx = setup(async () => {
    answers.push((await ctx.engine.requestApproval(ctx.session.id, "Edit", { file_path: "a.ts" })).behavior);
    answers.push((await ctx.engine.requestApproval(ctx.session.id, "Edit", { file_path: "b.ts" })).behavior);
    return reply("done", "claude-native");
  });

  const turn = ctx.engine.send(ctx.session.id, "edit two files");
  await Bun.sleep(1);
  ctx.engine.resolveApproval(ctx.session.id, ctx.engine.pendingApprovals(ctx.session.id)[0]!.id, "allow_always");
  await turn;

  expect(answers).toEqual(["allow", "allow"]);
  expect(() => ctx.engine.resolveApproval(ctx.session.id, "gone", "allow")).toThrow("no longer waiting");
});

test("an approval left open when the turn ends is denied, and one asked outside a turn is refused", async () => {
  let left: Promise<{ behavior: string }> | undefined;
  const ctx = setup(() => {
    left = ctx.engine.requestApproval(ctx.session.id, "Bash", { command: "sleep 100" });
    return reply("done", "claude-native");
  });

  await ctx.engine.send(ctx.session.id, "go");

  expect((await left!).behavior).toBe("deny");
  expect(ctx.engine.pendingApprovals(ctx.session.id)).toEqual([]);
  expect((await ctx.engine.requestApproval(ctx.session.id, "Bash", { command: "ls" })).behavior).toBe("deny");
});

test("tool calls are kept with the transcript, placed before the reply they led to", async () => {
  const ctx = setup((request) => {
    request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "ls" });
    request.onEvent({ type: "tool_result", id: "t1", ok: true, summary: "a.ts" });
    request.onEvent({ type: "tool", id: "t2", name: "Read", summary: "a.ts" });
    return reply("listed", "claude-native");
  });

  await ctx.engine.send(ctx.session.id, "list files");

  const reply_ = ctx.store.listMessages(ctx.session.id).find((message) => message.role === "assistant")!;
  expect(ctx.store.listToolCalls(ctx.session.id).map((call) => [call.name, call.result, call.ok, call.afterSeq < reply_.seq])).toEqual([
    ["Bash", "a.ts", true, true],
    ["Read", null, null, true],
  ]);
});

test("accounts are named by their login email, and one found logged out is skipped without spending a turn on it", async () => {
  const store = new Store(":memory:");
  const calls: TurnRequest[] = [];
  const accounts: Config["accounts"] = [
    { id: "one", vendor: "claude", label: "Spare key" },
    { id: "two", vendor: "claude", configDir: "/tmp/two" },
  ];
  const engine = new Engine(store, { port: 0, accounts }, { claude: fakeDriver("claude", () => reply("done", "native"), calls) }, {
    identify: async (account) =>
      account.id === "one" ? { email: null, plan: null, loggedIn: false } : { email: "two@example.com", plan: "max", loggedIn: true },
  });
  await engine.refreshIdentities();
  const session = store.createSession({ title: "New session", cwd: "/tmp", vendor: "claude", accountId: "one", model: null, access: "edit" });

  await engine.send(session.id, "hello");

  expect(engine.accounts().map((account) => [account.label, account.availability])).toEqual([
    ["Spare key", "logged_out"],
    ["two@example.com", "ok"],
  ]);
  expect(calls.map((call) => call.account.id)).toEqual(["two"]);
  expect(store.listMessages(session.id).find((message) => message.role === "system")!.text).toBe(
    "Spare key is not logged in. Continuing on two@example.com.",
  );
});

test("a session's effort level reaches the driver, and none is sent when it was never set", async () => {
  const ctx = setup(() => reply("done", "claude-native"));

  await ctx.engine.send(ctx.session.id, "first");
  ctx.store.updateSession(ctx.session.id, { effort: "high" });
  await ctx.engine.send(ctx.session.id, "second");

  expect(ctx.claudeCalls.map((call) => call.effort)).toEqual([null, "high"]);
});

test("a fork carries on separately: its first turn forks the native conversation and the original keeps its own", async () => {
  const ctx = setup((request) => reply("ok", request.forkNative ? "fork-native" : (request.nativeSessionId ?? "claude-native")));

  await ctx.engine.send(ctx.session.id, "first");
  const fork = ctx.engine.fork(ctx.session.id);
  await ctx.engine.send(fork.id, "in the fork");
  await ctx.engine.send(fork.id, "again");
  await ctx.engine.send(ctx.session.id, "in the original");

  expect(ctx.claudeCalls.map((call) => [call.nativeSessionId, call.forkNative])).toEqual([
    [null, false],
    ["claude-native", true],
    ["fork-native", false],
    ["claude-native", false],
  ]);
  expect(ctx.claudeCalls[1]!.prompt).toBe("in the fork");
  expect(fork.title).toBe("first (fork)");
  expect(fork.parentId).toBeNull();
  expect(ctx.store.listMessages(fork.id).map((message) => message.text)).toEqual([
    "first",
    "ok",
    'Forked from "first".',
    "in the fork",
    "ok",
    "again",
    "ok",
  ]);
});

test("a side question is answered from a fork of the conversation and leaves no trace in the session", async () => {
  const ctx = setup((request) => reply(request.planOnly ? "side answer" : "ok", request.forkNative ? "side-native" : "claude-native"));

  await ctx.engine.send(ctx.session.id, "first");
  const answer = await ctx.engine.sideQuestion(ctx.session.id, "what was that?");
  await ctx.engine.send(ctx.session.id, "second");

  expect(answer).toBe("side answer");
  expect(ctx.claudeCalls[1]).toMatchObject({ nativeSessionId: "claude-native", forkNative: true, planOnly: true, access: "read" });
  expect(ctx.claudeCalls[1]!.prompt).toContain("what was that?");
  expect(ctx.claudeCalls[2]!.nativeSessionId).toBe("claude-native");
  expect(ctx.store.listMessages(ctx.session.id).map((message) => message.text)).toEqual(["first", "ok", "second", "ok"]);
});

test("a subagent's tool calls are kept with the call they ran inside", async () => {
  const ctx = setup((request) => {
    request.onEvent({ type: "tool", id: "task1", name: "Task", summary: "Find the bug" });
    request.onEvent({ type: "tool", id: "r1", name: "Read", summary: "a.ts", parent: "task1" });
    request.onEvent({ type: "tool_result", id: "r1", ok: true, summary: "code", parent: "task1" });
    request.onEvent({ type: "tool_result", id: "task1", ok: true, summary: "Found it" });
    return reply("fixed", "claude-native");
  });

  await ctx.engine.send(ctx.session.id, "fix it");

  expect(ctx.store.listToolCalls(ctx.session.id).map((call) => [call.name, call.callId, call.parentCallId])).toEqual([
    ["Read", "r1", "task1"],
    ["Task", "task1", null],
  ]);
});

test("messages sent during a turn wait, then go out together as the next turn", async () => {
  let release!: () => void;
  const ctx = setup(async (request) => {
    if (request.prompt.includes("first")) await new Promise<void>((resolve) => (release = resolve));
    return reply(`done: ${request.prompt}`, "claude-native");
  });

  const first = ctx.engine.send(ctx.session.id, "first");
  await ctx.engine.send(ctx.session.id, "also this");
  await ctx.engine.send(ctx.session.id, "drop me");
  await ctx.engine.send(ctx.session.id, "and this");
  ctx.engine.unqueue(ctx.session.id, 1);
  expect(ctx.engine.queuedMessages(ctx.session.id).map(({ text }) => text)).toEqual(["also this", "and this"]);
  expect(ctx.claudeCalls).toHaveLength(1);

  release();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 0));
  while (ctx.engine.isRunning(ctx.session.id)) await new Promise((resolve) => setTimeout(resolve, 5));

  expect(ctx.claudeCalls.map((call) => call.prompt)).toEqual(["first", "also this\n\nand this"]);
  expect(ctx.engine.queuedMessages(ctx.session.id).map(({ text }) => text)).toEqual([]);
  expect(ctx.store.listMessages(ctx.session.id).filter((message) => message.role === "user").map((message) => message.text)).toEqual([
    "first",
    "also this\n\nand this",
  ]);
  expect(ctx.events.filter((event) => event.kind === "queue").at(-1)).toMatchObject({ kind: "queue", messages: [] });
});

test("a message sent during a turn goes straight into it when the agent can read more input", async () => {
  let release!: () => void;
  const steered: string[] = [];
  const ctx = setup(async (request) => {
    if (request.prompt !== "first") return reply("done later", "claude-native");
    request.onSteerable?.((text) => {
      steered.push(text);
      return true;
    });
    await new Promise<void>((resolve) => (release = resolve));
    request.onSteerable?.(null);
    return reply("done both", "claude-native");
  });

  const first = ctx.engine.send(ctx.session.id, "first");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await ctx.engine.send(ctx.session.id, "and this");
  expect(steered).toEqual(["and this"]);
  expect(ctx.engine.queuedMessages(ctx.session.id).map(({ text }) => text)).toEqual([]);

  release();
  await first;
  await ctx.engine.send(ctx.session.id, "later");
  expect(steered).toEqual(["and this"]);
  expect(ctx.claudeCalls).toHaveLength(2);
  expect(ctx.store.listMessages(ctx.session.id).map((message) => `${message.role}:${message.text}`)).toEqual([
    "user:first",
    "user:and this",
    "assistant:done both",
    "user:later",
    "assistant:done later",
  ]);
});

test("each finished reply is saved as it comes, so a message sent into the turn sits between the replies", async () => {
  let release!: () => void;
  const ctx = setup(async (request) => {
    request.onSteerable?.(() => true);
    request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "ls" });
    request.onEvent({ type: "tool_result", id: "t1", ok: true, summary: "ok" });
    request.onEvent({ type: "tool", id: "t2", name: "Bash", summary: "sleep 60" });
    request.onEvent({ type: "text", text: "First answer." });
    request.onReply?.("First answer.");
    await new Promise<void>((resolve) => (release = resolve));
    request.onSteerable?.(null);
    return reply("Second answer.", "claude-native");
  });

  const first = ctx.engine.send(ctx.session.id, "first");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ctx.engine.liveEvents(ctx.session.id)).toEqual([{ type: "tool", id: "t2", name: "Bash", summary: "sleep 60" }]);
  await ctx.engine.send(ctx.session.id, "and this");
  release();
  await first;

  expect(ctx.store.listMessages(ctx.session.id).map((message) => `${message.role}:${message.text}`)).toEqual([
    "user:first",
    "assistant:First answer.",
    "user:and this",
    "assistant:Second answer.",
  ]);
  expect(ctx.store.getCursor(ctx.session.id, "claude").seenSeq).toBe(ctx.store.lastSeq(ctx.session.id));
});

test("an agent's to-do list is kept with its session and sent to the page", async () => {
  const ctx = setup(() => reply("ok", "native"));
  const call = (items: unknown) =>
    handleMcp(ctx.engine, ctx.store, ctx.session.id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_todos", arguments: { items } } });

  await call([
    { text: "Read the code", status: "done" },
    { text: "Fix the bug", status: "in_progress" },
  ]);
  const refused = (await call([{ text: "Ship it", status: "finished" }])) as { result: { isError?: boolean } };

  expect(ctx.store.getTodos(ctx.session.id).map((item) => item.status)).toEqual(["done", "in_progress"]);
  expect(ctx.events.some((event) => event.kind === "todos" && event.items.length === 2)).toBe(true);
  expect(refused.result.isError).toBe(true);
});

test("a list with an item for the user that says nothing is refused whole, and the agent hears what to add", async () => {
  const ctx = setup(() => reply("ok", "native"));
  const call = async (items: object[]) =>
    ((await handleMcp(ctx.engine, ctx.store, ctx.session.id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_todos", arguments: { items } } })) as { result: { isError?: boolean; content: { text: string }[] } }).result;
  await call([{ text: "Read the code", status: "done" }]);
  const refused = await call([{ text: "Read the code", status: "done" }, { text: "Look at the new version", status: "needs_user" }]);
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).toStartWith("“Look at the new version” needs the user but does not say what they need for it. Add detail:");
  expect(ctx.store.getTodos(ctx.session.id)).toHaveLength(1);
  expect((await call([{ text: "Look at the new version", status: "needs_user", detail: "Say whether it can go out." }])).isError).toBeUndefined();
  expect(ctx.store.getTodos(ctx.session.id)).toMatchObject([{ text: "Look at the new version", detail: "Say whether it can go out." }]);
});

test("the user's next message clears a finished to-do list but for what is for later, and leaves an open one alone", async () => {
  const ctx = setup(() => reply("ok", "native"));
  const left = () => ctx.store.getTodos(ctx.session.id).map((item) => item.text);
  ctx.engine.setTodos(ctx.session.id, [{ text: "Build", status: "done" }, { text: "Tidy up", status: "later" }]);
  await ctx.engine.send(ctx.session.id, "and now the docs");
  expect(left()).toEqual(["Tidy up"]);
  ctx.engine.setTodos(ctx.session.id, [{ text: "Build", status: "done" }, { text: "Pick a colour", status: "needs_user" }]);
  await ctx.engine.send(ctx.session.id, "go on");
  expect(left()).toEqual(["Build", "Pick a colour"]);
});

test("the to-do tool's own description says what each state is for, since a running conversation keeps its old guidance", async () => {
  const ctx = setup(() => reply("ok", "native"));
  const { result } = (await handleMcp(ctx.engine, ctx.store, ctx.session.id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string; description: string }[] } };
  const { description } = result.tools.find((tool) => tool.name === "update_todos")!;
  for (const word of ["needs_user", "waiting, with waits_for", "later", "leave nothing in_progress", FOR_USER_RULE]) expect(description).toContain(word);
});

test("a failed turn marks the session failed until its next turn starts", async () => {
  let fail = true;
  const ctx = setup(() => (fail ? { outcome: { status: "error", detail: "boom" }, nativeSessionId: null, text: "" } : reply("ok", "native")));

  await ctx.engine.send(ctx.session.id, "first");
  expect(ctx.engine.activity(ctx.session.id)).toBe("failed");
  expect(ctx.engine.failedAt(ctx.session.id)).not.toBeNull();

  fail = false;
  await ctx.engine.send(ctx.session.id, "second");
  expect(ctx.engine.activity(ctx.session.id)).toBe("idle");
  expect(ctx.engine.failedAt(ctx.session.id)).toBeNull();
});

test("an account whose saved login was issued for another account names the account its turns run on", async () => {
  const accounts: Config["accounts"] = [
    { id: "a", vendor: "claude" },
    { id: "c", vendor: "claude", configDir: "/tmp/c" },
  ];
  const engine = new Engine(new Store(":memory:"), { port: 0, accounts }, { claude: fakeDriver("claude", () => reply("done", "native"), []) }, {
    identify: async (account) =>
      account.id === "a"
        ? { email: "boss@example.com", plan: "max", loggedIn: true, org: "org-boss", loginOrg: "org-me" }
        : { email: "me@example.com", plan: "max", loggedIn: true, org: "org-me", loginOrg: "org-me" },
  });

  await engine.refreshIdentities();

  expect(engine.accounts().map((account) => [account.label, account.runsAs])).toEqual([
    ["boss@example.com", "me@example.com"],
    ["me@example.com", null],
  ]);
});

test("the / menu asks the vendor once per account and folder, asks again after an empty answer, and is empty for a vendor without one", async () => {
  const ctx = setup(() => reply("ok", "claude-native"));
  const asked: string[] = [];
  let answer = [] as { name: string; description: string; argumentHint: string; source: string; builtin: boolean }[];
  const claude = (ctx.engine as unknown as { drivers: Record<string, Driver> }).drivers.claude!;
  claude.listCommands = async (account, cwd) => {
    asked.push(`${account.id}:${cwd}`);
    return answer;
  };

  expect(await ctx.engine.slashCommands(ctx.session.id)).toEqual([]);
  answer = [{ name: "haiku", description: "Turns a text into a haiku", argumentHint: "[file]", source: "user", builtin: false }];
  expect((await ctx.engine.slashCommands(ctx.session.id)).map((command) => command.name)).toEqual(["haiku"]);
  await ctx.engine.slashCommands(ctx.session.id);
  expect(asked).toEqual(["claude-a:/tmp", "claude-a:/tmp"]);

  const codex = ctx.store.createSession({ title: "Codex", cwd: "/tmp", vendor: "codex", accountId: "codex-a", model: null, access: "edit" });
  expect(await ctx.engine.slashCommands(codex.id)).toEqual([]);
});

test("Claude's questions reach the user even in a read-only session, and the answers go back with them", async () => {
  let answer: unknown;
  const ctx = setup(async () => {
    answer = await ctx.engine.requestApproval(ctx.session.id, "AskUserQuestion", { questions: [{ question: "Red or blue?", header: "Colour", options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }], multiSelect: false }] });
    return reply("you picked", "native");
  });
  ctx.store.updateSession(ctx.session.id, { access: "read" });
  const turn = ctx.engine.send(ctx.session.id, "ask me");
  while (ctx.engine.pendingApprovals(ctx.session.id).length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  const [pending] = ctx.engine.pendingApprovals(ctx.session.id);
  expect(pending!.questions?.[0]?.options.map((option) => option.label)).toEqual(["Red", "Blue"]);
  ctx.engine.resolveApproval(ctx.session.id, pending!.id, "allow", { answers: { "Red or blue?": "Blue" } });
  await turn;
  expect(answer).toEqual({
    behavior: "allow",
    updatedInput: { questions: [{ question: "Red or blue?", header: "Colour", options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }], multiSelect: false }], answers: { "Red or blue?": "Blue" } },
  });
});

test("sending a plan back says what the user wants changed", async () => {
  let answer: unknown;
  const ctx = setup(async () => {
    answer = await ctx.engine.requestApproval(ctx.session.id, "ExitPlanMode", { plan: "1. Add it\n2. Test it" });
    return reply("ok", "native");
  });
  ctx.store.updateSession(ctx.session.id, { access: "full" });
  const turn = ctx.engine.send(ctx.session.id, "plan it");
  while (ctx.engine.pendingApprovals(ctx.session.id).length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  const [pending] = ctx.engine.pendingApprovals(ctx.session.id);
  expect(pending!.plan).toBe("1. Add it\n2. Test it");
  ctx.engine.resolveApproval(ctx.session.id, pending!.id, "deny", { message: "add a test first" });
  await turn;
  expect(answer).toEqual({ behavior: "deny", message: "The user wants to keep planning. They said: add a test first" });
});

test("plan mode writes its own plan file without asking, and approving the plan leaves plan mode", async () => {
  let planFile: unknown;
  let plan: unknown;
  const ctx = setup(async () => {
    planFile = await ctx.engine.requestApproval(ctx.session.id, "Write", { file_path: `${homedir()}/.claude/plans/quiet-river.md`, content: "# Plan" });
    plan = await ctx.engine.requestApproval(ctx.session.id, "ExitPlanMode", { plan: "# Plan" });
    return reply("done", "native");
  });
  ctx.store.updateSession(ctx.session.id, { access: "plan" });
  const turn = ctx.engine.send(ctx.session.id, "plan it");
  while (ctx.engine.pendingApprovals(ctx.session.id).length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  expect(planFile).toEqual({ behavior: "allow", updatedInput: { file_path: `${homedir()}/.claude/plans/quiet-river.md`, content: "# Plan" } });
  ctx.engine.resolveApproval(ctx.session.id, ctx.engine.pendingApprovals(ctx.session.id)[0]!.id, "allow");
  await turn;
  expect(plan).toEqual({ behavior: "allow", updatedInput: { plan: "# Plan" } });
  expect(ctx.store.requireSession(ctx.session.id).access).toBe("auto");
});

test("a new session takes a short title written from its first message, unless the user renamed it first", async () => {
  const ctx = setup(() => reply("done", "claude-native"));
  let finishTitle: (title: string) => void = () => {};
  const asked: string[] = [];
  ctx.claudeDriver.nameSession = (account, text) => {
    asked.push(`${account.id}:${text}`);
    return new Promise((resolve) => (finishTitle = resolve));
  };

  await ctx.engine.send(ctx.session.id, "the login button does nothing when I click it on the settings page, can you look");
  expect(ctx.store.requireSession(ctx.session.id).title).toBe("the login button does nothing when I click it on the settin…");
  finishTitle("Fix the login button");
  await Bun.sleep(0);
  expect(ctx.store.requireSession(ctx.session.id).title).toBe("Fix the login button");
  expect(asked).toEqual(["claude-a:the login button does nothing when I click it on the settings page, can you look"]);

  const other = ctx.store.createSession({ title: "New session", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit" });
  await ctx.engine.send(other.id, "second chat");
  ctx.store.updateSession(other.id, { title: "My own name" });
  finishTitle("Second chat title");
  await Bun.sleep(0);
  expect(ctx.store.requireSession(other.id).title).toBe("My own name");
});

test("a failed turn leaves an error note, and retry runs the same message again without posting it twice", async () => {
  let fail = true;
  const ctx = setup(() => (fail ? { outcome: { status: "error", detail: "The model is not available." }, nativeSessionId: "claude-native", text: "" } : reply("hi", "claude-native")));
  await ctx.engine.send(ctx.session.id, "hello");
  expect(ctx.store.listMessages(ctx.session.id).at(-1)).toMatchObject({ role: "system", error: true });

  fail = false;
  await ctx.engine.retry(ctx.session.id);
  const after = ctx.store.listMessages(ctx.session.id);
  expect(after.map((message) => message.role)).toEqual(["user", "system", "assistant"]);
  expect(ctx.claudeCalls.map((call) => call.prompt)).toEqual(["hello", "hello"]);
});

test("after a turn the user started, a guess at their next message is kept until the next turn starts", async () => {
  const ctx = setup(() => reply("Pillow reads EXIF dates.", "claude-native"));
  const asked: string[] = [];
  ctx.claudeDriver.suggestNext = async (_account, exchange) => {
    asked.push(`${exchange.asked} => ${exchange.answered}`);
    return "write the rename script";
  };

  await ctx.engine.send(ctx.session.id, "which library reads EXIF dates?");
  await settle(ctx);
  expect(asked).toEqual(["which library reads EXIF dates? => Pillow reads EXIF dates."]);
  expect(ctx.store.requireSession(ctx.session.id).suggestion).toBe("write the rename script");

  ctx.claudeDriver.suggestNext = async () => null;
  await ctx.engine.send(ctx.session.id, "thanks");
  expect(ctx.store.requireSession(ctx.session.id).suggestion).toBeNull();
});

test("no guess is kept for a sub-session's own turns, or once something newer happened in the session", async () => {
  const ctx = setup(() => reply("done", "claude-native"));
  let release: (text: string) => void = () => {};
  const calls: string[] = [];
  ctx.claudeDriver.suggestNext = (_account, exchange) => {
    calls.push(exchange.asked);
    return new Promise((resolve) => (release = resolve));
  };

  const child = await ctx.engine.startChild(ctx.session.id, { title: "Side task", prompt: "do the side task" });
  await settle(ctx);
  expect(calls.some((text) => text.includes("do the side task"))).toBe(false);

  await ctx.engine.send(child.id, "and then?");
  ctx.store.appendMessage(child.id, { role: "note", vendor: null, accountId: null, text: "news from the parent" });
  release("keep going");
  await settle(ctx);
  expect(ctx.store.requireSession(child.id).suggestion).toBeNull();
});

test("a running turn reports when it started, so a page opened later counts from the real start", async () => {
  let seenDuring: number | null = null;
  const ctx = setup(() => {
    seenDuring = ctx.engine.runningSince(ctx.session.id);
    return reply("done", "claude-native");
  });
  const before = Date.now();
  await ctx.engine.send(ctx.session.id, "hello");

  expect(seenDuring).not.toBeNull();
  expect(seenDuring!).toBeGreaterThanOrEqual(before);
  const states = ctx.events.filter((event) => event.kind === "state");
  expect(states.find((event) => event.running)?.since).toBe(seenDuring);
  expect(states.at(-1)?.since).toBeNull();
  expect(ctx.engine.runningSince(ctx.session.id)).toBeNull();
});

test("changing a session's access during a turn is passed to the running agent at once", async () => {
  const applied: string[] = [];
  let finish: () => void = () => {};
  const ctx = setup(
    (request) =>
      new Promise((resolve) => {
        request.onAccessSetter?.((access) => {
          applied.push(access);
          return true;
        });
        finish = () => resolve(reply("done", "claude-native"));
      }),
  );
  const turn = ctx.engine.send(ctx.session.id, "look something up");
  await Bun.sleep(5);
  ctx.store.updateSession(ctx.session.id, { access: "auto" });
  ctx.engine.accessChanged(ctx.session.id);
  finish();
  await turn;
  ctx.store.updateSession(ctx.session.id, { access: "ask" });
  ctx.engine.accessChanged(ctx.session.id);
  expect(applied).toEqual(["auto"]);
});

test("the pages that show a session hear of each change to its level in the order the changes were made", () => {
  const ctx = setup(() => reply("done", "claude-native"));
  const heard: [Access, number][] = [];
  ctx.engine.subscribe(ctx.session.id, (event) => event.kind === "state" && heard.push([event.session.access, event.n!]));
  for (const access of ["auto", "ask"] as const) ctx.engine.changeSettings(ctx.session.id, { access });
  const now = ctx.engine.eventCount(ctx.session.id);
  expect(heard).toEqual([["auto", now - 1], ["ask", now]]);
});

test("a session's events are counted on from above after a restart, so an open page does not take the new engine's for old ones", async () => {
  const ctx = setup(() => reply("done", "claude-native"));
  for (let changes = 0; changes < 3; changes++) ctx.engine.sessionChanged(ctx.session.id);
  await Bun.sleep(5);
  const after = new Engine(ctx.store, config, {});
  expect(after.eventCount(ctx.session.id)).toBeGreaterThan(ctx.engine.eventCount(ctx.session.id));
});

test("a page opened mid-turn gets the turn's text and steps so far, including a step still running", async () => {
  let finish: () => void = () => {};
  const ctx = setup(
    (request) =>
      new Promise((resolve) => {
        request.onEvent({ type: "text_delta", text: "Looking " });
        request.onEvent({ type: "text_delta", text: "now." });
        request.onEvent({ type: "text", text: "Looking now." });
        request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "ls" });
        request.onEvent({ type: "tool_result", id: "t1", ok: true, summary: "a.ts" });
        request.onEvent({ type: "tool", id: "t2", name: "Bash", summary: "sleep 25" });
        request.onEvent({ type: "text_delta", text: "Wait" });
        request.onEvent({ type: "text_delta", text: "ing" });
        finish = () => resolve(reply("done", "claude-native"));
      }),
  );
  const turn = ctx.engine.send(ctx.session.id, "check the folder");
  await Bun.sleep(5);

  expect(ctx.engine.liveEvents(ctx.session.id)).toEqual([
    { type: "text", text: "Looking now." },
    { type: "tool", id: "t1", name: "Bash", summary: "ls" },
    { type: "tool_result", id: "t1", ok: true, summary: "a.ts" },
    { type: "tool", id: "t2", name: "Bash", summary: "sleep 25" },
    { type: "text_delta", text: "Waiting" },
  ]);
  const seen: number[] = [];
  const stop = ctx.engine.subscribe(ctx.session.id, (event) => seen.push(event.n ?? 0));
  const counted = ctx.engine.eventCount(ctx.session.id);
  finish();
  await turn;
  stop();

  expect(seen.length).toBeGreaterThan(0);
  expect(Math.min(...seen)).toBe(counted + 1);
  expect(ctx.engine.liveEvents(ctx.session.id)).toEqual([]);
});

test("a page opened while the conversation is summarized is told so, and since when, but not once that is over", async () => {
  let go: () => void = () => {};
  const ctx = setup(
    (request) =>
      new Promise((resolve) => {
        request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "ls" });
        request.onEvent({ type: "compacting", since: 1000 });
        go = () => {
          request.onEvent({ type: "compacting", since: null });
          request.onEvent({ type: "compacted", byUser: false, before: 401_000, after: 21_000 });
          go = () => resolve(reply("done", "claude-native"));
        };
      }),
  );
  const turn = ctx.engine.send(ctx.session.id, "check the folder");
  await Bun.sleep(5);

  const step = { type: "tool" as const, id: "t1", name: "Bash", summary: "ls" };
  expect(ctx.engine.liveEvents(ctx.session.id)).toEqual([step, { type: "compacting", since: 1000 }]);
  go();
  expect(ctx.engine.liveEvents(ctx.session.id)).toEqual([step]);
  go();
  await turn;
});

test("a top-level session is told to lead and hand work to sub-sessions, and a sub-session to do its task and report", async () => {
  const ctx = setup((request) => reply("ok", "native"));
  await ctx.engine.send(ctx.session.id, "scope these tickets");
  const child = await ctx.engine.startChild(ctx.session.id, { title: "Scope", prompt: "scope ticket 14" });
  await Bun.sleep(5);

  const lead = ctx.claudeCalls.find((call) => call.prompt.includes("scope these tickets"));
  const sub = ctx.claudeCalls.find((call) => call.prompt.includes("scope ticket 14"));
  expect(lead?.guidance).toContain("You are the lead session");
  expect(lead?.guidance).toContain("Do not use the Agent tool");
  expect(sub?.guidance).toContain("You are a sub-session");
  expect(child.parentId).toBe(ctx.session.id);
});

const outFor = (hours: number): TurnResult => ({ outcome: { status: "limit", resetsAt: Math.floor(Date.now() / 1000) + hours * 3600, detail: "limit" }, nativeSessionId: "native", text: "" });

/** A lead whose sub-sessions work until `finish` is called with their title, when their brief says to keep going. */
function setupAtOnce(options: EngineOptions = {}) {
  const ending = new Map<string, (result: TurnResult) => void>();
  const ctx = setup((request) => {
    const long = /keep going: (.*)$/m.exec(request.prompt)?.[1];
    return long && !request.guidance?.includes("You are the lead session") ? new Promise((done) => ending.set(long, done)) : reply("ok", "native");
  }, undefined, options);
  const start = (title: string, long = false, from = ctx.session.id) => ctx.engine.startChild(from, { title, prompt: long ? `keep going: ${title}` : "go" });
  return { ...ctx, start, finish: (title: string) => ending.get(title)!(reply("ok", "native")) };
}

test("a lead starts a ninth, a twentieth and a fortieth sub-session while its finished ones are still open", async () => {
  const ctx = setupAtOnce();
  for (let index = 1; index <= 40; index++) {
    await ctx.start(`Task ${index}`);
    await settle(ctx);
  }
  const children = ctx.store.listChildren(ctx.session.id);
  expect(children).toHaveLength(40);
  expect(children.every(({ archivedAt }) => archivedAt === null)).toBe(true);
});

test("a lead with 12 sub-sessions at work gets no thirteenth, is told which are at work, and gets it when one ends", async () => {
  const ctx = setupAtOnce();
  await ctx.start("Finished");
  await settle(ctx);
  const working: Session[] = [];
  for (let index = 1; index <= SUB_SESSIONS_AT_ONCE; index++) working.push(await ctx.start(`Task ${index}`, true));
  await Bun.sleep(5);

  const refused: Error = await ctx.start("One more").then(() => new Error("It started."), (error) => error);
  expect(refused.message).toStartWith('Not started: this session has 12 sub-sessions at work, and 12 is the most at the same time. "One more" can start when one of them ends, which its report will say:\n');
  for (const { id, title } of working) expect(refused.message).toContain(`- "${title}" (${id}): working`);
  expect(refused.message).not.toContain("Finished");
  expect(ctx.store.listChildren(ctx.session.id)).toHaveLength(13);

  // Another lead has a count of its own.
  const other = ctx.store.createSession({ title: "Other lead", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "auto" });
  await ctx.start("Elsewhere", false, other.id);

  ctx.finish("Task 3");
  await until(() => !ctx.engine.isRunning(working[2]!.id));
  expect((await ctx.start("One more")).parentId).toBe(ctx.session.id);
});

test("sub-sessions asked for at the same moment cannot slip past the number at work, and one that fails to start gives its place back", async () => {
  const ctx = setupAtOnce({ subSessionsAtOnce: 2 });
  await expect(ctx.engine.startChild(ctx.session.id, { title: "Bad", prompt: "go", model: "no such model" })).rejects.toThrow();
  const asked = await Promise.allSettled(["First", "Second", "Third", "Fourth"].map((title) => ctx.start(title, true)));
  expect(asked.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
  const reason = String((asked[2] as PromiseRejectedResult).reason);
  expect(reason).toContain('- "First": about to start');
  expect(reason).toContain('- "Second": about to start');
  expect(ctx.store.listChildren(ctx.session.id)).toHaveLength(2);
});

test("a sub-session counts as at work while it waits for an approval or for usage, and while its own sub-sessions work", async () => {
  const refusal = (ctx: ReturnType<typeof setupAtOnce>) => ctx.start("One more").then(() => "It started.", (error) => String(error));

  const asking = setupAtOnce({ subSessionsAtOnce: 1 });
  const { id } = await asking.start("Asks", true);
  await until(() => asking.engine.isRunning(id));
  void asking.engine.requestApproval(id, "Bash", { command: "make" });
  expect(await refusal(asking)).toContain(`- "Asks" (${id}): waiting for the user to `);

  const out = setup(() => outFor(2), undefined, { subSessionsAtOnce: 1 });
  const child = await out.engine.startChild(out.session.id, { title: "Out", prompt: "go" });
  await until(() => out.engine.activity(child.id) === "waiting_for_usage");
  await expect(out.engine.startChild(out.session.id, { title: "One more", prompt: "go" })).rejects.toThrow(`- "Out" (${child.id}): out of usage; continues by itself`);

  const nested = setupAtOnce({ subSessionsAtOnce: 1 });
  const middle = await nested.start("Middle");
  await settle(nested);
  const below = await nested.start("Below", true, middle.id);
  expect(await refusal(nested)).toContain(`- "Middle" (${middle.id}): its own sub-sessions are at work`);
  nested.finish("Below");
  await until(() => !nested.engine.isRunning(below.id));
  await settle(nested);
  expect(await refusal(nested)).toBe("It started.");
});

test("sub-sessions that need another model keep no new one from starting, whether left alone, stopped or archived", async () => {
  for (const how of ["left alone", "stopped", "archived"]) {
    const ctx = setup((request) => (request.prompt.includes("run out") ? outFor(72) : reply("ok", "native")), undefined, { subSessionsAtOnce: 2 });
    const children: Session[] = [];
    for (const title of ["First", "Second"]) children.push(await ctx.engine.startChild(ctx.session.id, { title, prompt: "run out" }));
    await until(() => children.every(({ id }) => ctx.engine.activity(id) === "waiting_for_model_choice"));
    for (const { id } of children) {
      if (how === "stopped") ctx.engine.stopChild(ctx.session.id, id);
      if (how === "archived") ctx.engine.archiveChild(ctx.session.id, id);
    }
    expect((await ctx.engine.startChild(ctx.session.id, { title: `After ${how}`, prompt: "go" })).parentId).toBe(ctx.session.id);
  }
});

test("a lead's message to a finished sub-session goes through while as many as can be are at work", async () => {
  const ctx = setupAtOnce({ subSessionsAtOnce: 1 });
  const done = await ctx.start("Finished");
  await settle(ctx);
  await ctx.start("Long", true);
  ctx.engine.sendBetween(ctx.session.id, done.id, "one more thing");
  await until(() => ctx.claudeCalls.some((call) => call.prompt.includes("one more thing")));
});

test("config.json sets how many sub-sessions can be at work at once, and a value KerfL cannot use changes nothing", () => {
  expect([undefined, 1, 40].map(readSubSessionsAtOnce)).toEqual([12, 1, 40]);
  const log = spyOn(console, "error").mockImplementation(() => {});
  expect([0, -3, 2.5, "20", null, false].map(readSubSessionsAtOnce)).toEqual([12, 12, 12, 12, 12, 12]);
  expect(new Set(log.mock.calls.map(([line]) => line))).toEqual(new Set(["config.json: subSessionsAtOnce has to be a whole number from 1. KerfL uses 12."]));
  expect(log).toHaveBeenCalledTimes(6);
  log.mockRestore();
});

test("sending a queued message now puts it into the turn when it can, and otherwise stops the turn so it goes first", async () => {
  let steerable = false;
  const steered: string[] = [];
  let finish: () => void = () => {};
  const ctx = setup(
    (request) =>
      new Promise((resolve, reject) => {
        request.onSteerable?.((text) => {
          if (!steerable) return false;
          steered.push(text);
          return true;
        });
        request.signal.addEventListener("abort", () => resolve({ outcome: { status: "stopped" }, nativeSessionId: "native", text: "" }));
        finish = () => resolve(reply("done", "native"));
      }),
  );
  const turn = ctx.engine.send(ctx.session.id, "long job");
  await Bun.sleep(5);
  await ctx.engine.send(ctx.session.id, "first extra");
  await ctx.engine.send(ctx.session.id, "second extra");
  expect(ctx.engine.queuedMessages(ctx.session.id).map(({ text }) => text)).toEqual(["first extra", "second extra"]);

  steerable = true;
  expect(ctx.engine.sendQueuedNow(ctx.session.id, 1)).toBe("steered");
  expect(steered).toEqual(["second extra"]);
  expect(ctx.engine.queuedMessages(ctx.session.id).map(({ text }) => text)).toEqual(["first extra"]);

  steerable = false;
  expect(ctx.engine.sendQueuedNow(ctx.session.id, 0)).toBe("interrupted");
  await turn;
  await Bun.sleep(5);
  expect(ctx.claudeCalls.at(-1)?.prompt).toContain("first extra");
  finish();
});

test("a command that moves to another account still runs as one, and what the agent has not seen comes with the next message", async () => {
  const ctx = setup((request) =>
    request.account.id === "claude-a" ? { outcome: { status: "limit", resetsAt: 9_999_999_999, detail: "limit" }, nativeSessionId: "native", text: "" } : reply("done", "native"),
  );
  ctx.store.appendMessage(ctx.session.id, { role: "assistant", vendor: "codex", accountId: "codex-a", text: "The parser is written." });
  await ctx.engine.send(ctx.session.id, "/check src");
  await ctx.engine.send(ctx.session.id, "go on");
  expect(ctx.claudeCalls.map(({ prompt }) => prompt).slice(0, 2)).toEqual(["/check src", "/check src"]);
  expect(ctx.claudeCalls).toHaveLength(3);
  expect(ctx.claudeCalls[2]!.prompt).toContain("The parser is written.");
});

test("Codex, which has no commands, gets what it has not seen with a message that begins like one", async () => {
  const ctx = setup(() => reply("The parser is written.", "native"));
  await ctx.engine.send(ctx.session.id, "write the parser");
  ctx.store.updateSession(ctx.session.id, { vendor: "codex", accountId: "codex-a" });
  await ctx.engine.send(ctx.session.id, "/check src");
  expect(ctx.codexCalls[0]!.prompt).toContain("The parser is written.");
  expect(ctx.codexCalls[0]!.prompt).toEndWith("/check src");
});

test("a queued message has its files with it: it goes out with them alone, and takes them along when it leaves the queue", async () => {
  const [shot, plan] = ["shot.png", "plan.png"].map((name) => ({ name, mediaType: "image/png" as const, path: `/tmp/attachments/${name}` }));
  const names = (files: { name: string }[]) => files.map(({ name }) => name);
  let steerable = false;
  const steered: [string, string[]][] = [];
  const finishes: (() => void)[] = [];
  const ctx = setup(
    (request) =>
      new Promise((resolve) => {
        request.onSteerable?.((text, attachments) => {
          if (steerable) steered.push([text, names(attachments)]);
          return steerable;
        });
        finishes.push(() => resolve(reply("done", "native")));
      }),
  );
  const { engine, session, claudeCalls } = ctx;
  const waiting = () => engine.queuedMessages(session.id).map(({ text, attachments }) => [text, names(attachments)]);
  void engine.send(session.id, "long job");
  await Bun.sleep(5);
  await engine.send(session.id, "what is on this?", [shot!]);
  await engine.send(session.id, "follow the plan", [plan!]);
  await engine.send(session.id, "now rename the files");
  await engine.send(session.id, "and tidy up");
  expect(waiting()).toEqual([["what is on this?", ["shot.png"]], ["follow the plan", ["plan.png"]], ["now rename the files", []], ["and tidy up", []]]);

  engine.unqueue(session.id, 0);
  steerable = true;
  expect(engine.sendQueuedNow(session.id, 1)).toBe("steered");
  expect(engine.sendQueuedNow(session.id, 0)).toBe("steered");
  expect(steered).toEqual([["now rename the files", []], ["follow the plan", ["plan.png"]]]);
  expect(waiting()).toEqual([["and tidy up", []]]);

  finishes.shift()!();
  await Bun.sleep(5);
  expect(claudeCalls.at(-1)).toMatchObject({ prompt: "and tidy up", attachments: [] });
  finishes.shift()!();
});

/** Lets a scripted turn take messages, and records everything the agents are given, in order. */
function hearing(given: string[]) {
  return (request: TurnRequest) => {
    given.push(`${request.account.id} prompt: ${request.prompt}`);
    request.onSteerable?.((text, attachments) => {
      given.push(`${request.account.id} message: ${text}${attachments.map((file) => ` [${file.name}]`).join("")}`);
      return true;
    });
  };
}

test("an agent that had already replied is told to continue on the next account, not given its first request again", async () => {
  const ctx = setup((request) => {
    if (request.account.id !== "claude-a") return reply("finished", "claude-native");
    request.onReply?.("Merged; now waiting on the release.");
    return { ...limit, lostTasks: 3 };
  });

  await ctx.engine.send(ctx.session.id, "looks right to me");

  const resumed = ctx.claudeCalls[1]!.prompt;
  expect(resumed).not.toContain("looks right to me");
  expect(resumed).toContain("cut off before it finished");
  expect(resumed).toContain("3 background tasks running, which stopped with it");
});

test("what waited while an account ran out reaches the agent that takes over, in order and once each", async () => {
  const given: string[] = [];
  const hear = hearing(given);
  let runOut!: () => void;
  const outOfUsage = new Promise<void>((resolve) => (runOut = resolve));
  const photo = { name: "photo.png", mediaType: "image/png" as const, path: "/tmp/photo.png" };
  const ctx = setup(async (request) => {
    if (request.prompt.includes("Brief from the parent")) return reply("audit is clean", "child-native");
    hear(request);
    if (request.account.id !== "claude-a") return reply("caught up", "claude-native");
    request.onReply?.("On it.");
    await outOfUsage;
    request.onSteerable?.(null);
    await ctx.engine.send(ctx.session.id, "typed while it was moving");
    return { ...limit, unread: 1 };
  });

  const turn = ctx.engine.send(ctx.session.id, "run the night");
  await Bun.sleep(1);
  const child = await ctx.engine.startChild(ctx.session.id, { title: "Audit", prompt: "audit the tests" });
  while (ctx.engine.isRunning(child.id)) await Bun.sleep(1);
  await ctx.engine.send(ctx.session.id, "read by the first agent");
  await ctx.engine.send(ctx.session.id, "never read", [photo]);
  runOut();
  await turn;
  await settle(ctx);

  const onB = given.filter((entry) => entry.startsWith("claude-b"));
  expect(onB).toHaveLength(4);
  expect(onB[0]).toContain("cut off before it finished");
  expect(onB[0]).not.toContain("never read");
  expect(onB[1]).toBe("claude-b message: never read [photo.png]");
  expect(onB[2]).toBe("claude-b message: typed while it was moving");
  expect(onB[3]).toContain("audit is clean");
  expect(onB[3]).toContain("not from the user");
  expect(ctx.engine.queuedMessages(ctx.session.id).map(({ text }) => text)).toEqual([]);
  const said = ctx.store.listMessages(ctx.session.id).filter((message) => message.role === "user" || message.role === "note");
  expect(said.map((message) => message.text.split("\n")[0])).toEqual([
    "run the night",
    "read by the first agent",
    "never read",
    "typed while it was moving",
    `[Sub-session "Audit" (${child.id}) finished a turn. Its report:]`,
  ]);
});

test("an account that turns the agent away at once passes on what it was to continue, and what it never read", async () => {
  const given: string[] = [];
  const hear = hearing(given);
  const accounts: Config["accounts"] = ["one", "two", "three"].map((id) => ({ id, vendor: "claude", label: id, configDir: `/tmp/${id}` }));
  const store = new Store(":memory:");
  const engine: Engine = new Engine(store, { port: 0, accounts }, {
    claude: {
      ...fakeDriver("claude", async (request) => {
        hear(request);
        if (request.account.id === "three") return reply("done", "native");
        if (request.account.id === "two") return { ...limit, unread: 1 };
        request.onReply?.("Working.");
        await engine.send(session.id, "one more thing");
        return { ...limit, lostTasks: 2, unread: 1 };
      }, []),
      adoptSession: async () => true,
    } as AdoptingDriver,
  });
  const session = store.createSession({ title: "Lead", cwd: "/tmp", vendor: "claude", accountId: "one", model: null, access: "edit" });

  await engine.send(session.id, "run the night");

  const onThree = given.filter((entry) => entry.startsWith("three"));
  expect(onThree).toHaveLength(2);
  expect(onThree[0]).toContain("cut off before it finished");
  expect(onThree[0]).toContain("2 background tasks running");
  expect(onThree[1]).toBe("three message: one more thing");
});

test("with no account left, a message the agent never read is given to whichever agent carries on", async () => {
  const given: string[] = [];
  const hear = hearing(given);
  let limited = true;
  const ctx = setup(async (request) => {
    hear(request);
    if (!limited) return reply("done", "claude-native");
    if (request.account.id === "claude-b") return { ...longLimit, unread: 1 };
    await ctx.engine.send(ctx.session.id, "one more thing");
    return { ...longLimit, unread: 1, text: "Partway." };
  });

  await ctx.engine.send(ctx.session.id, "run the night");
  expect(ctx.engine.isWaitingForModelChoice(ctx.session.id)).toBe(true);
  expect(ctx.store.getCursor(ctx.session.id, "claude")).toMatchObject({ seenSeq: 3, missed: [2] });
  limited = false;
  await ctx.engine.switchTo(ctx.session.id, "codex");
  await ctx.engine.pickUp(ctx.session.id);

  expect(ctx.codexCalls[0]!.prompt).toContain("User: one more thing");
});

test("stopping a turn while it moves to another account does not start it there", async () => {
  const ctx = setup(() => limit);
  ctx.claudeDriver.adoptSession = async () => {
    ctx.engine.stop(ctx.session.id);
    await ctx.engine.send(ctx.session.id, "typed after stopping");
    return true;
  };

  const turn = ctx.engine.send(ctx.session.id, "run the night");
  while (ctx.claudeCalls.length === 0) await Bun.sleep(1);
  ctx.claudeDriver.runTurn = async (request) => {
    ctx.claudeCalls.push(request);
    return reply("done", "claude-native");
  };
  await turn;
  await settle(ctx);

  expect(ctx.claudeCalls.map((call) => [call.account.id, call.prompt.endsWith("typed after stopping")])).toEqual([
    ["claude-a", false],
    ["claude-b", true],
  ]);
  expect(ctx.store.listMessages(ctx.session.id).map((message) => message.text)).toContain("Stopped.");
});

/** A lead whose agent takes messages and stays open on a background task until `finish`; `waits` says whether that is all it does. */
function openLead() {
  const given: string[] = [];
  let request!: TurnRequest;
  let finish!: () => void;
  const ctx = setup(async (turn) => {
    if (ctx.claudeCalls.length > 1) return reply("later turn", "claude-native");
    request = turn;
    turn.onSteerable?.((text) => {
      given.push(text.split("\n")[1]!);
      waits(false);
      return true;
    });
    await new Promise<void>((resolve) => (finish = resolve));
    turn.onSteerable?.(null);
    return reply("", "claude-native");
  });
  const waits = (idle: boolean) => request.onEvent({ type: "background", tasks: 1, idle });
  const child = ctx.store.createSession({ title: "Audit", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit", parentId: ctx.session.id });
  const report = (text: string) => ctx.engine.sendBetween(child.id, ctx.session.id, text);
  const notes = () => ctx.store.listMessages(ctx.session.id).filter((message) => message.role === "note").map((message) => message.text.split("\n").filter((line) => !line.startsWith("[") && line));
  return { ctx, given, waits, report, notes, finish: () => finish() };
}

test("a report reaches a lead that only waits on background tasks at once, and is not given to it again", async () => {
  const lead = openLead();
  const turn = lead.ctx.engine.send(lead.ctx.session.id, "run the night");
  await Bun.sleep(1);
  lead.waits(true);

  lead.report("audit is clean");
  expect(lead.given).toEqual(["audit is clean"]);
  expect(lead.notes()).toEqual([["audit is clean"]]);

  lead.finish();
  await turn;
  await settle(lead.ctx);
  expect(lead.given).toEqual(["audit is clean"]);
  expect(lead.notes()).toEqual([["audit is clean"]]);
  expect(lead.ctx.claudeCalls).toHaveLength(1);
});

test("reports that come while the lead is answering are held until that answer is done, then go in together in order", async () => {
  const lead = openLead();
  const turn = lead.ctx.engine.send(lead.ctx.session.id, "run the night");
  await Bun.sleep(1);
  lead.report("first report");
  lead.waits(true);
  expect(lead.given).toEqual(["first report"]);

  lead.report("second report");
  lead.report("third report");
  expect(lead.given).toEqual(["first report"]);
  lead.waits(true);
  expect(lead.notes()).toEqual([["first report"], ["second report", "third report"]]);

  lead.report("fourth report");
  lead.finish();
  await turn;
  await settle(lead.ctx);
  expect(lead.given).toEqual(["first report", "second report"]);
  expect(lead.notes()).toEqual([["first report"], ["second report", "third report"], ["fourth report"]]);
  expect(lead.ctx.claudeCalls).toHaveLength(2);
  expect(lead.ctx.claudeCalls[1]!.prompt).toContain("fourth report");
  expect(lead.ctx.claudeCalls[1]!.prompt).not.toContain("third report");
});

test("a page is told that the lead is at work again after a report went in, not that it still waits", async () => {
  const lead = openLead();
  const turn = lead.ctx.engine.send(lead.ctx.session.id, "run the night");
  await Bun.sleep(1);
  lead.report("audit is clean");
  lead.waits(true);

  const shown = lead.ctx.events.flatMap((event) => (event.kind === "agent" && event.event.type === "background" ? [event.event.idle] : []));
  expect(shown).toEqual([true, false]);
  expect(lead.ctx.engine.liveEvents(lead.ctx.session.id).at(-1)).toMatchObject({ type: "background", idle: false });
  lead.finish();
  await turn;
});

test("a report the agent had read before its account ran out is in its own conversation, and is not repeated to it", async () => {
  const given: string[] = [];
  const hear = hearing(given);
  const ctx = setup((request) => {
    hear(request);
    if (request.account.id !== "claude-a") return reply("carried on", "claude-native");
    request.onReply?.("Waiting on the release.");
    request.onEvent({ type: "background", tasks: 1, idle: true });
    ctx.engine.sendBetween(child.id, ctx.session.id, "audit is clean");
    return { ...limit, lostTasks: 1, unread: 0 };
  });
  const child = ctx.store.createSession({ title: "Audit", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit", parentId: ctx.session.id });

  await ctx.engine.send(ctx.session.id, "run the night");

  expect(given.filter((entry) => entry.includes("audit is clean"))).toHaveLength(1);
  expect(ctx.claudeCalls[1]!.prompt).toStartWith("The previous attempt at this turn was cut off");
});

/**
 * A stand-in for the `claude` binary, scripted on a lead that waited on a release watcher: when it finished, the agent
 * started a watcher on the publish, and the user asked how it was going while that one ran. Like Claude Code, it
 * stays up while the publish watcher runs even if its input is closed, and answers only what reaches it.
 */
const WATCHING_LEAD = `#!/usr/bin/env bun
const { appendFileSync } = require("node:fs");
if (!process.argv.includes("stream-json")) process.exit(0);
const log = (line) => appendFileSync(process.env.FAKE_CLAUDE_LOG, line + "\\n");
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "fake-native", ...event }) + "\\n");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffered = "";
async function nextMessage() {
  for (;;) {
    const newline = buffered.indexOf("\\n");
    if (newline !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      return JSON.parse(line).message.content;
    }
    const { value, done } = await reader.read();
    if (done) return null;
    buffered += decoder.decode(value, { stream: true });
  }
}
const tasks = (...ids) => out({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((task_id) => ({ task_id })) });
const say = (text, wake) => {
  out({ type: "assistant", message: { content: [{ type: "text", text }] } });
  out({ type: "result", subtype: "success", result: text, ...(wake ? { origin: { kind: "task-notification" } } : {}) });
};
const wake = () => {
  out({ type: "system", subtype: "task_notification", status: "completed" });
  tasks();
  out({ type: "system", subtype: "init" });
};
log("started");
const prompt = await nextMessage();
out({ type: "system", subtype: "init" });
out({ type: "user", isReplay: true, message: { role: "user", content: prompt } });
tasks("release");
say("Watching the release.");
await sleep(20);
wake();
out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "watch the publish", run_in_background: true } }] } });
tasks("publish");
say("Built; watching the publish.", true);
const message = await nextMessage();
if (message === null) {
  log("input closed while the publish watcher ran");
  await sleep(300);
} else {
  log("got: " + message);
  out({ type: "user", isReplay: true, message: { role: "user", content: message } });
  say("Not yet; it is publishing.");
  await sleep(20);
}
wake();
say("Published.", true);
while ((await nextMessage()) !== null) {}
`;

test("a message to a lead that started a new watcher when its last one finished goes into the running turn", async () => {
  const bin = mkdtempSync(join(tmpdir(), "kerfl-fake-claude-"));
  const log = join(bin, "log");
  writeFileSync(join(bin, "claude"), WATCHING_LEAD);
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(log, "");
  const accounts: Config["accounts"] = [{ id: "claude-a", vendor: "claude", env: { PATH: `${bin}:${process.env.PATH}`, FAKE_CLAUDE_LOG: log } }];
  const store = new Store(":memory:");
  const engine = new Engine(store, { port: 0, accounts }, { claude: realClaudeDriver });
  const session = store.createSession({ title: "Release", cwd: tmpdir(), vendor: "claude", accountId: "claude-a", model: null, access: "edit" });
  const events: UiEvent[] = [];
  engine.subscribe(session.id, (event) => events.push(event));
  const waits = () => events.filter((event) => event.kind === "agent" && event.event.type === "background" && event.event.idle && event.event.tasks === 1).length;

  try {
    const turn = engine.send(session.id, "watch the release");
    for (let waited = 0; waits() < 2 && waited < 5000; waited += 5) await Bun.sleep(5);
    expect(waits()).toBe(2);

    await engine.send(session.id, "is it out yet?");
    expect(engine.queuedMessages(session.id).map(({ text }) => text)).toEqual([]);
    expect(events.some((event) => event.kind === "queue")).toBe(false);
    await turn;
    for (let waited = 0; engine.isRunning(session.id) && waited < 2000; waited += 5) await Bun.sleep(5);

    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["started", "got: is it out yet?"]);
    expect(store.listMessages(session.id).map((message) => [message.role, message.text])).toEqual([
      ["user", "watch the release"],
      ["assistant", "Watching the release."],
      ["assistant", "Built; watching the publish."],
      ["user", "is it out yet?"],
      ["assistant", "Not yet; it is publishing."],
      ["assistant", "Published."],
    ]);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
