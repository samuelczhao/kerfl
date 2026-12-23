import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDriver, claudeTerminalCommand } from "../src/server/drivers/claude.ts";
import type { TurnRequest } from "../src/server/types.ts";

/** A stand-in `claude` that writes down what it was started with and answers the first message. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
for await (const chunk of process.stdin) {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "native-1" }) + "\\n");
  break;
}
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-arguments-"));
const log = join(dir, "runs.jsonl");
const realPath = process.env.PATH;
beforeAll(() => {
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE);
  chmodSync(join(dir, "claude"), 0o755);
  process.env.PATH = `${dir}:${realPath}`;
});
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

/** Runs one Claude turn and returns the arguments and environment Claude Code was given. */
async function claudeRun(overrides: Partial<TurnRequest> = {}): Promise<{ args: string[]; env: Record<string, string> }> {
  rmSync(log, { force: true });
  await claudeDriver.runTurn({
    prompt: "review the branch",
    cwd: dir,
    account: { id: "a", vendor: "claude", configDir: join(dir, "a"), env: { FAKE_LOG: log } },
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

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;

test("KerfL's own tools are loaded from the start, in a turn, a side question and the terminal", async () => {
  const toolServerUrl = "http://127.0.0.1:1/mcp/s1";
  const terminal = claudeTerminalCommand({
    account: { id: "a", vendor: "claude" },
    nativeSessionId: null,
    forkNative: false,
    model: null,
    effort: null,
    access: "auto",
    catchUp: null,
    toolServerUrl,
  });
  const runs = [(await claudeRun({ toolServerUrl })).args, (await claudeRun({ toolServerUrl, planOnly: true })).args, terminal.cmd];

  for (const args of runs) expect(JSON.parse(after(args, "--mcp-config"))).toEqual({ mcpServers: { kerfl: { type: "http", url: toolServerUrl, alwaysLoad: true } } });
});
