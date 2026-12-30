import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDriver, claudeTerminalCommand } from "../src/server/drivers/claude.ts";
import { codexDriver, codexTerminalCommand } from "../src/server/drivers/codex.ts";
import { Engine } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { LEAD_GUIDANCE } from "../src/server/roles.ts";
import { Store } from "../src/server/store.ts";
import type { Access, AgentEvent, Driver, Effort, TerminalRequest, TurnRequest, TurnResult } from "../src/server/types.ts";

/** A stand-in `claude` that writes down what it was started with and answers the first message. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
for await (const chunk of process.stdin) {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "native-1" }) + "\\n");
  break;
}
`;

/** A stand-in `claude` that answers only once KerfL has asked it how full its context is, as Claude Code 2.1.355 says it. */
const FAKE_CLAUDE_WITH_CONTEXT = `#!/usr/bin/env bun
const out = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
let buffer = "";
for await (const chunk of process.stdin) {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
    const line = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (line.type === "user") out({ type: "stream_event", event: { type: "message_start" } });
    if (line.type !== "control_request" || line.request.subtype !== "get_context_usage") continue;
    out({ type: "control_response", response: { subtype: "success", request_id: line.request_id, response: { totalTokens: 35504, maxTokens: 400000, autoCompactThreshold: 367000, isAutoCompactEnabled: true } } });
    out({ type: "assistant", message: { model: "claude-haiku-5-5", usage: { input_tokens: 36700 }, content: [{ type: "text", text: "ok" }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "ok", modelUsage: { "claude-haiku-5-5": { contextWindow: 1000000 } } });
  }
}
`;

/** A stand-in `codex` that does the same. Given `FAKE_COUNT`, it notes that count in the conversation's file, as Codex does. */
const FAKE_CODEX = `#!/usr/bin/env bun
import { appendFileSync, mkdirSync } from "node:fs";
const { FAKE_LOG, FAKE_COUNT, FAKE_FAILURE, CODEX_HOME } = process.env;
appendFileSync(FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
await Bun.stdin.text();
if (FAKE_COUNT) {
  const day = CODEX_HOME + "/sessions/2026/12/23";
  mkdirSync(day, { recursive: true });
  appendFileSync(day + "/rollout-2026-12-23T08-51-13-thread-1.jsonl", JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", ...JSON.parse(FAKE_COUNT) } }) + "\\n{}\\n");
}
const end = FAKE_FAILURE ? { type: "turn.failed", error: { message: FAKE_FAILURE } } : { type: "turn.completed" };
for (const event of [{ type: "thread.started", thread_id: "thread-1" }, { type: "item.completed", item: { id: "1", type: "agent_message", text: "ok" } }, end]) {
  process.stdout.write(JSON.stringify(event) + "\\n");
}
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-arguments-"));
const log = join(dir, "runs.jsonl");
const realPath = process.env.PATH;
beforeAll(() => {
  for (const [name, program] of Object.entries({ claude: FAKE_CLAUDE, codex: FAKE_CODEX })) {
    writeFileSync(join(dir, name), program);
    chmodSync(join(dir, name), 0o755);
  }
  process.env.PATH = `${dir}:${realPath}`;
});
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

/** Runs one turn and returns the arguments and environment the vendor's program was given, and how the turn went. */
async function runOf(driver: Driver, overrides: Partial<TurnRequest>): Promise<{ args: string[]; env: Record<string, string>; result: TurnResult }> {
  rmSync(log, { force: true });
  const result = await driver.runTurn({
    prompt: "review the branch",
    cwd: dir,
    account: { id: "a", vendor: driver.vendor, configDir: join(dir, "a"), env: { FAKE_LOG: log } },
    nativeSessionId: null,
    forkNative: false,
    planOnly: false,
    model: null,
    effort: null,
    access: "auto",
    toolServerUrl: null,
    signal: new AbortController().signal,
    onEvent: () => {},
    ...overrides,
  });
  return { ...JSON.parse(readFileSync(log, "utf8")), result };
}

const claudeRun = (overrides: Partial<TurnRequest> = {}) => runOf(claudeDriver, overrides);
const codexRun = (overrides: Partial<TurnRequest> = {}) => runOf(codexDriver, overrides);

const terminalRequest: TerminalRequest = {
  account: { id: "a", vendor: "claude" },
  nativeSessionId: null,
  forkNative: false,
  model: null,
  effort: null,
  access: "auto",
  catchUp: null,
  toolServerUrl: null,
};

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;

test("a turn waits 6 seconds at most for the user's tool servers, and not at all when its agent knows none of their tools yet or answers a side question", async () => {
  const waits = async (overrides: Partial<TurnRequest>) => (await runOf(claudeDriver, overrides)).env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS;
  expect(await waits({ nativeSessionId: null })).toBe("0");
  expect(await waits({ nativeSessionId: "native-1", forkNative: true, planOnly: true })).toBe("0");
  expect(await waits({ nativeSessionId: "native-1" })).toBe("6000");
  expect(await waits({ nativeSessionId: "native-1", forkNative: true })).toBe("6000");
});

test("only the copy a quick question is asked in is not summarized first, however long the conversation is", async () => {
  const compacts = async (overrides: Partial<TurnRequest>) => (await runOf(claudeDriver, overrides)).env.DISABLE_AUTO_COMPACT === undefined;
  expect(await compacts({ nativeSessionId: "native-1", forkNative: true, planOnly: true })).toBe(false);
  expect(await compacts({ nativeSessionId: "native-1", forkNative: true })).toBe(true);
  expect(await compacts({ nativeSessionId: "native-1" })).toBe(true);
});

test("KerfL's own tools are loaded from the start, in a turn, a side question and the terminal", async () => {
  const toolServerUrl = "http://127.0.0.1:1/mcp/s1";
  const terminal = claudeTerminalCommand({ ...terminalRequest, toolServerUrl });
  const runs = [(await claudeRun({ toolServerUrl })).args, (await claudeRun({ toolServerUrl, planOnly: true })).args, terminal.cmd];

  for (const args of runs) expect(JSON.parse(after(args, "--mcp-config"))).toEqual({ mcpServers: { kerfl: { type: "http", url: toolServerUrl, alwaysLoad: true } } });
});

test("the standing guidance reaches each agent whole and once: on its command line, not in the tool server's instructions", async () => {
  const guidance = LEAD_GUIDANCE;
  expect(after((await claudeRun({ guidance })).args, "--append-system-prompt")).toBe(guidance);
  expect(after(claudeTerminalCommand({ ...terminalRequest, guidance }).cmd, "--append-system-prompt")).toBe(guidance);

  const forCodex = [(await codexRun({ guidance })).args, codexTerminalCommand({ ...terminalRequest, guidance }).cmd];
  for (const args of forCodex) {
    const setting = args.find((arg) => arg.startsWith("developer_instructions="))!;
    const { developer_instructions: told } = Bun.TOML.parse(setting) as { developer_instructions: string };
    expect(told.split(guidance)).toEqual(["", expect.stringMatching(/need the user's yes[^]*production[^]*real money/)]);
  }

  const reply = (await handleMcp({} as Engine, new Store(":memory:"), "s1", { jsonrpc: "2.0", id: 1, method: "initialize" })) as { result: { instructions: string } };
  expect(reply.result.instructions.length).toBeLessThan(300);
  expect(reply.result.instructions).not.toContain("lead session");
});

test("a turn waits out an overloaded API, but a usage limit or a lost network still ends it as before", async () => {
  const { env } = await claudeRun();
  expect(env.CLAUDE_CODE_RETRY_WATCHDOG).toBe("1");
  expect(Number(env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS)).toBe(6 * 60 * 60 * 1000);
  expect(env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS).toBe("1");
  expect(env.CLAUDE_CODE_MAX_RETRIES).toBe("10");
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(dir, "a"));

  const sideQuestion = await claudeRun({ planOnly: true });
  expect(sideQuestion.env.CLAUDE_CODE_RETRY_WATCHDOG).toBeUndefined();
  expect(sideQuestion.env.CLAUDE_CONFIG_DIR).toBe(join(dir, "a"));
});

test("a session's context is measured against the point where Claude Code compacts it, not the model's whole window", async () => {
  const bin = join(dir, "with-context");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), FAKE_CLAUDE_WITH_CONTEXT);
  chmodSync(join(bin, "claude"), 0o755);
  const store = new Store(":memory:");
  const account = { id: "a", vendor: "claude" as const, label: "a", configDir: join(dir, "a"), env: { PATH: `${bin}:${realPath}` } };
  const engine = new Engine(store, { port: 0, accounts: [account] }, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined } });
  const lead = store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "a", model: null, access: "auto" });
  const sub = store.createSession({ title: "Sub", cwd: dir, vendor: "claude", accountId: "a", model: null, access: "auto", parentId: lead.id });
  process.env.PATH = `${bin}:${process.env.PATH}`;

  await engine.send(sub.id, "hello");

  expect(engine.family(lead.id)[0]!.context).toBe("10% full (37k of 367k tokens)");
});

test("Codex reviews risky steps itself in Auto, in a new conversation, a resumed one and the terminal, and only there", async () => {
  const resumed = (await codexRun({ nativeSessionId: "thread-1" })).args;
  expect(resumed.indexOf("--approve-for-me")).toBeGreaterThan(0);
  expect(resumed.indexOf("--approve-for-me")).toBeLessThan(resumed.indexOf("resume"));
  for (const args of [resumed, (await codexRun()).args, codexTerminalCommand(terminalRequest).cmd]) {
    expect(args).toContain("--approve-for-me");
    // Codex refuses the flag together with either of these.
    expect(args).not.toContain("-s");
    expect(args).not.toContain("-a");
  }

  for (const access of ["read", "plan", "ask", "edit"] satisfies Access[]) {
    const chat = (await codexRun({ access })).args;
    expect(chat).not.toContain("--approve-for-me");
    expect(after(chat, "-s")).toBe(access === "edit" ? "workspace-write" : "read-only");
    const terminal = codexTerminalCommand({ ...terminalRequest, access, nativeSessionId: "thread-1" }).cmd;
    expect(terminal).not.toContain("--approve-for-me");
    expect(terminal).toContain('approvals_reviewer="user"');
  }
  expect(after((await codexRun({ planOnly: true })).args, "-s")).toBe("read-only");
});

test("Codex may call KerfL's own tools at every access level", async () => {
  const toolServerUrl = "http://127.0.0.1:1/mcp/s1";
  for (const args of [(await codexRun({ toolServerUrl, access: "read" })).args, codexTerminalCommand({ ...terminalRequest, toolServerUrl }).cmd]) {
    const settings = args.filter((arg) => arg.startsWith("mcp_servers.")).join("\n");
    expect(Bun.TOML.parse(settings)).toEqual({ mcp_servers: { kerfl: { url: toolServerUrl, default_tools_approval_mode: "approve" } } });
  }
});

test("Codex gets the effort that was picked, or the highest below it that the model takes", async () => {
  const configDir = join(dir, "efforts");
  mkdirSync(configDir);
  const account = { id: "a", vendor: "codex" as const, configDir };
  const effortOf = (model: string | null, effort: Effort) =>
    codexTerminalCommand({ ...terminalRequest, account, model, effort }).cmd.find((arg) => arg.startsWith("model_reasoning_effort="))?.split("=")[1];
  expect(effortOf("gpt-6-luna", "max")).toBe('"high"');

  const levels = (...efforts: string[]) => efforts.map((effort) => ({ effort, description: "" }));
  const models = [
    { slug: "gpt-6-luna", supported_reasoning_levels: levels("low", "medium", "high", "xhigh", "max") },
    { slug: "older", supported_reasoning_levels: levels("low", "medium", "high", "xhigh") },
  ];
  writeFileSync(join(configDir, "models_cache.json"), JSON.stringify({ models }));
  expect(effortOf("gpt-6-luna", "max")).toBe('"max"');
  expect(effortOf("gpt-6-luna", "low")).toBe('"low"');
  expect(effortOf("older", "max")).toBe('"xhigh"');
  expect(effortOf("not-listed", "max")).toBe('"high"');
  expect(effortOf(null, "max")).toBe('"xhigh"');

  const turn = await codexRun({ account: { ...account, env: { FAKE_LOG: log } }, model: "gpt-6-luna", effort: "max" });
  expect(turn.args).toContain('model_reasoning_effort="max"');
});

test("after a Codex turn its usage, reset time and context are read from the conversation's file", async () => {
  const now = Math.floor(Date.now() / 1000);
  const run = async (count: object | null, failure = "") => {
    const events: AgentEvent[] = [];
    const env = { FAKE_LOG: log, FAKE_COUNT: count ? JSON.stringify(count) : "", FAKE_FAILURE: failure };
    const { result } = await codexRun({ account: { id: "a", vendor: "codex", configDir: join(dir, "counts"), env }, onEvent: (event) => events.push(event) });
    return { outcome: result.outcome, events: events.filter((event) => event.type === "usage" || event.type === "context") };
  };
  const info = { total_token_usage: { total_tokens: 100256 }, last_token_usage: { total_tokens: 27651 }, model_context_window: 258400 };
  const limit = (used_percent: number, window_minutes: number, resets_at: number) => ({ used_percent, window_minutes, resets_at });
  const context = { type: "context" as const, used: 27651, window: 244800 };

  expect(await run(null)).toEqual({ outcome: { status: "ok" }, events: [] });
  expect(await run({ info, rate_limits: { primary: limit(42, 300, now + 60), secondary: limit(71, 10080, now + 900) } })).toEqual({
    outcome: { status: "ok" },
    events: [context, { type: "usage", window: "seven_day", utilization: 0.71, resetsAt: now + 900, status: "allowed" }],
  });
  // The free plan has one window, of 30 days.
  expect((await run({ info, rate_limits: { primary: limit(1, 43200, now + 900), secondary: null } })).events.at(-1)).toMatchObject({ window: "30_day", utilization: 0.01 });

  const usedUp = "You've hit your usage limit. Try again later.";
  const limited = await run({ info: null, rate_limits: { primary: limit(100, 300, now + 60), secondary: limit(71, 10080, now + 900) } }, usedUp);
  expect(limited.outcome).toEqual({ status: "limit", resetsAt: now + 60, detail: usedUp });
  expect(limited.events).toEqual([{ type: "usage", window: "five_hour", utilization: 1, resetsAt: now + 60, status: "rejected" }]);

  // A turn that writes no count of its own does not repeat an earlier turn's.
  expect(await run(null, usedUp)).toEqual({ outcome: { status: "limit", resetsAt: null, detail: usedUp }, events: [] });
});

test("a conversation that moved between accounts opens in the terminal without Claude Code asking whose it is", () => {
  expect(claudeTerminalCommand({ ...terminalRequest, nativeSessionId: "native-1" }).env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBe("1");
});
