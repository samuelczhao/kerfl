import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDriver, claudeTerminalCommand } from "../src/server/drivers/claude.ts";
import { codexDriver, codexTerminalCommand } from "../src/server/drivers/codex.ts";
import type { Engine } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { LEAD_GUIDANCE } from "../src/server/roles.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, TerminalRequest, TurnRequest } from "../src/server/types.ts";

/** A stand-in `claude` that writes down what it was started with and answers the first message. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
for await (const chunk of process.stdin) {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "native-1" }) + "\\n");
  break;
}
`;

/** A stand-in `codex` that does the same. */
const FAKE_CODEX = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
await Bun.stdin.text();
for (const event of [{ type: "thread.started", thread_id: "thread-1" }, { type: "item.completed", item: { id: "1", type: "agent_message", text: "ok" } }, { type: "turn.completed" }]) {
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

/** Runs one turn and returns the arguments and environment the vendor's program was given. */
async function runOf(driver: Driver, overrides: Partial<TurnRequest>): Promise<{ args: string[]; env: Record<string, string> }> {
  rmSync(log, { force: true });
  await driver.runTurn({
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
  return JSON.parse(readFileSync(log, "utf8"));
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
    expect(Bun.TOML.parse(setting)).toEqual({ developer_instructions: guidance });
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
