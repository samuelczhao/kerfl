import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeTerminalCommand, claudeTurnsSince } from "../src/server/drivers/claude.ts";
import { codexTerminalCommand } from "../src/server/drivers/codex.ts";
import { Engine, type UiEvent } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import { clampSize, Terminals } from "../src/server/terminal.ts";
import type { Account, Driver, NativeTurn, TerminalRequest } from "../src/server/types.ts";

const account: Account = { id: "claude-b", vendor: "claude", configDir: "/tmp/claude-b" };
const base: TerminalRequest = {
  account,
  nativeSessionId: null,
  forkNative: false,
  model: null,
  effort: null,
  access: "ask",
  catchUp: null,
  toolServerUrl: null,
};

test("the Claude terminal resumes a known conversation on the session's account and names a new one up front", () => {
  const resumed = claudeTerminalCommand({ ...base, nativeSessionId: "native-1", model: "opus", effort: "high", access: "edit" });
  expect(resumed.cmd).toEqual(["claude", "--permission-mode", "acceptEdits", "--resume", "native-1", "--model", "opus", "--effort", "high"]);
  expect(resumed.nativeSessionId).toBe("native-1");
  expect(resumed.env.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-b");
  expect(resumed.env.TERM).toBe("xterm-256color");

  const fresh = claudeTerminalCommand({ ...base, catchUp: "--not-a-flag" });
  expect(fresh.cmd.slice(0, 5)).toEqual(["claude", "--permission-mode", "manual", "--session-id", fresh.nativeSessionId!]);
  expect(fresh.cmd.slice(-2)).toEqual(["--", "--not-a-flag"]);

  const forked = claudeTerminalCommand({ ...base, nativeSessionId: "native-1", forkNative: true });
  expect(forked.cmd).toContain("--fork-session");
  expect(forked.nativeSessionId).not.toBe("native-1");
  expect(forked.cmd).toContain(forked.nativeSessionId!);
});

test("the Codex terminal resumes only a conversation it already knows", () => {
  const codex: Account = { id: "codex-a", vendor: "codex", configDir: "/tmp/codex-a" };
  expect(codexTerminalCommand({ ...base, account: codex }).cmd).toEqual(["codex"]);
  const resumed = codexTerminalCommand({ ...base, account: codex, nativeSessionId: "rollout-1", access: "read" });
  expect(resumed.cmd).toEqual(["codex", "resume", "-s", "read-only", "rollout-1"]);
  expect(resumed.env.CODEX_HOME).toBe("/tmp/codex-a");
});

test("reading a Claude conversation back keeps typed prompts and replies after the start time, and nothing else", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "kerfl-claude-"));
  await mkdir(join(configDir, "projects", "-some-folder"), { recursive: true });
  const at = (seconds: number) => new Date(1_000_000 + seconds * 1000).toISOString();
  const lines = [
    { type: "user", timestamp: at(1), message: { content: "from before" } },
    { type: "user", timestamp: at(10), message: { content: "rename the file" } },
    { type: "assistant", timestamp: at(11), message: { content: [{ type: "text", text: "On it." }] } },
    { type: "assistant", timestamp: at(12), message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
    { type: "user", timestamp: at(13), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "assistant", timestamp: at(14), message: { content: [{ type: "text", text: "Renamed." }] } },
    { type: "user", timestamp: at(15), isMeta: true, message: { content: "caveat" } },
    { type: "user", timestamp: at(16), message: { content: "<command-name>/model</command-name>" } },
    { type: "assistant", timestamp: at(17), isSidechain: true, message: { content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "assistant", timestamp: at(18), message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } },
  ];
  await writeFile(join(configDir, "projects", "-some-folder", "native-1.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot json\n`);
  const reader: Account = { id: "claude-x", vendor: "claude", configDir };

  expect(await claudeTurnsSince(reader, "native-1", 1_000_000 + 5000)).toEqual([
    { role: "user", text: "rename the file" },
    { role: "assistant", text: "On it.\n\nRenamed." },
  ]);
  expect(await claudeTurnsSince(reader, "missing", 0)).toBeNull();
});

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude" }, { id: "codex-a", vendor: "codex" }] };

function terminalEngine(turns: NativeTurn[] | null) {
  const store = new Store(":memory:");
  const requests: TerminalRequest[] = [];
  const reads: { nativeSessionId: string; sinceMs: number }[] = [];
  const prompts: string[] = [];
  const claude: Driver = {
    vendor: "claude",
    async runTurn(request) {
      prompts.push(request.prompt);
      return { outcome: { status: "ok" }, nativeSessionId: request.nativeSessionId ?? "native-1", text: "reply" };
    },
    terminalCommand(request) {
      requests.push(request);
      return { cmd: ["claude"], env: {}, nativeSessionId: request.nativeSessionId ?? "native-new" };
    },
    async turnsSince(_account, nativeSessionId, sinceMs) {
      reads.push({ nativeSessionId, sinceMs });
      return turns;
    },
  };
  const codex: Driver = {
    vendor: "codex",
    runTurn: async () => ({ outcome: { status: "ok" }, nativeSessionId: null, text: "" }),
    terminalCommand: () => ({ cmd: ["codex"], env: {}, nativeSessionId: null }),
  };
  const engine = new Engine(store, config, { claude, codex });
  const session = store.createSession({ title: "New session", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "ask" });
  return { store, engine, session, requests, reads, prompts };
}

test("what is said in the terminal is copied into the transcript once, and the next turn resumes that conversation without repeating it", async () => {
  const ctx = terminalEngine([
    { role: "user", text: "add a readme" },
    { role: "assistant", text: "Added README.md." },
  ]);

  const events: UiEvent[] = [];
  ctx.engine.subscribe(ctx.session.id, (event) => events.push(event));
  const command = ctx.engine.openTerminal(ctx.session.id);
  expect(command.cwd).toBe("/tmp");
  expect(ctx.requests[0]!.catchUp).toBeNull();
  expect(ctx.engine.hasTerminal(ctx.session.id)).toBe(true);
  expect(ctx.engine.send(ctx.session.id, "hello")).rejects.toThrow("open in the terminal");
  expect(() => ctx.engine.openTerminal(ctx.session.id)).toThrow("already open");

  await Promise.all([ctx.engine.terminalClosed(ctx.session.id), ctx.engine.terminalClosed(ctx.session.id)]);

  expect(ctx.reads).toHaveLength(1);
  expect(ctx.engine.hasTerminal(ctx.session.id)).toBe(false);
  expect(events.at(-1)).toMatchObject({ kind: "state", running: false, terminal: false });
  expect(ctx.store.listMessages(ctx.session.id).map((message) => `${message.role}:${message.text}`)).toEqual([
    "user:add a readme",
    "assistant:Added README.md.",
  ]);
  expect(ctx.store.requireSession(ctx.session.id).title).toBe("add a readme");
  expect(ctx.store.getCursor(ctx.session.id, "claude")).toMatchObject({ nativeSessionId: "native-new", seenSeq: 2 });

  await ctx.engine.send(ctx.session.id, "now commit it");
  expect(ctx.prompts).toEqual(["now commit it"]);
});

test("a terminal opened on a conversation the app has not fully seen is first given what it missed, and that prompt is not copied back", async () => {
  const ctx = terminalEngine([]);
  ctx.store.appendMessage(ctx.session.id, { role: "user", vendor: null, accountId: null, text: "said elsewhere" });

  ctx.engine.openTerminal(ctx.session.id);
  const catchUp = ctx.requests[0]!.catchUp!;
  expect(catchUp).toContain("said elsewhere");

  const withPrompt = terminalEngine([
    { role: "user", text: catchUp.trim() },
    { role: "assistant", text: "Caught up." },
  ]);
  withPrompt.store.appendMessage(withPrompt.session.id, { role: "user", vendor: null, accountId: null, text: "said elsewhere" });
  withPrompt.engine.openTerminal(withPrompt.session.id);
  await withPrompt.engine.terminalClosed(withPrompt.session.id);

  expect(withPrompt.store.listMessages(withPrompt.session.id).map((message) => message.text)).toEqual(["said elsewhere", "Caught up."]);
  expect(withPrompt.store.getCursor(withPrompt.session.id, "claude").seenSeq).toBe(2);
});

test("a vendor whose conversation cannot be read back says so when its terminal closes", async () => {
  const ctx = terminalEngine(null);
  const codexSession = ctx.store.createSession({ title: "Codex", cwd: "/tmp", vendor: "codex", accountId: "codex-a", model: null, access: "ask" });

  ctx.engine.openTerminal(codexSession.id);
  await ctx.engine.terminalClosed(codexSession.id);

  const messages = ctx.store.listMessages(codexSession.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]!.text).toContain("could not be copied");
});

test("a program in a terminal sees a real terminal, takes typed input, and replays its output to a late viewer", async () => {
  const terminals = new Terminals();
  const seen: string[] = [];
  const decoder = new TextDecoder();
  const exited = new Promise<number>((resolve) => {
    terminals.open(
      "one",
      { cmd: ["/bin/sh", "-c", 'test -t 1 && printf "tty:$(stty size)\\n"; read line; printf "got:%s\\n" "$line"'], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" } },
      clampSize(100, 30),
      resolve,
    );
  });
  expect(() => terminals.open("one", { cmd: ["/bin/sh"], cwd: "/tmp", env: {} }, clampSize(80, 24), () => {})).toThrow("already open");
  const attached = terminals.attach("one", { data: (chunk) => seen.push(decoder.decode(chunk)), exit: () => seen.push("<exit>") })!;

  await Bun.sleep(200);
  terminals.write("one", "hello\r");
  expect(await exited).toBe(0);

  const output = attached.replay.map((chunk) => decoder.decode(chunk)).join("") + seen.join("");
  expect(output).toContain("tty:30 100");
  expect(output).toContain("got:hello");
  expect(seen.at(-1)).toBe("<exit>");
  expect(terminals.isOpen("one")).toBe(false);
  expect(terminals.attach("one", { data() {}, exit() {} })).toBeNull();
});

test("closing a terminal ends a program that is still running", async () => {
  const terminals = new Terminals();
  const exited = new Promise<number>((resolve) => {
    terminals.open("two", { cmd: ["/bin/sh", "-c", "sleep 60"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" } }, clampSize(80, 24), resolve);
  });
  await terminals.close("two");
  await exited;
  expect(terminals.isOpen("two")).toBe(false);
});

test("terminal sizes outside what a terminal can be fall back or are capped", () => {
  expect(clampSize("120", "40")).toEqual({ cols: 120, rows: 40 });
  expect(clampSize(null, "x")).toEqual({ cols: 80, rows: 24 });
  expect(clampSize(99999, 0)).toEqual({ cols: 500, rows: 24 });
});
