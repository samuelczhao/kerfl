import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeAccountTrouble, claudeTerminalCommand, claudeTurnsSince } from "../src/server/drivers/claude.ts";
import { codexTerminalCommand } from "../src/server/drivers/codex.ts";
import { Engine, type UiEvent } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import { clampSize, Terminals } from "../src/server/terminal.ts";
import type { Account, AccountTrouble, Driver, NativeTurn, TerminalRequest } from "../src/server/types.ts";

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
  expect(resumed.cmd).toEqual(["claude", "--permission-mode", "acceptEdits", "--resume", "native-1", "--model", "opus", "--effort", "high", "--chrome"]);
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

test("Auto runs Claude Code in auto mode with rules that stop before production and spending money", () => {
  const { cmd } = claudeTerminalCommand({ ...base, nativeSessionId: "native-1", access: "auto" });
  expect(cmd.slice(0, 3)).toEqual(["claude", "--permission-mode", "auto"]);
  const rules = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!).autoMode;
  expect(rules.soft_deny[0]).toBe("$defaults");
  expect(rules.soft_deny.join(" ")).toContain("production");
  expect(rules.soft_deny.join(" ")).toContain("money");
});

test("the Codex terminal resumes only a conversation it already knows", () => {
  const codex: Account = { id: "codex-a", vendor: "codex", configDir: "/tmp/codex-a" };
  const userReviews = ["-c", 'approvals_reviewer="user"'];
  expect(codexTerminalCommand({ ...base, account: codex }).cmd).toEqual(["codex", ...userReviews]);
  const resumed = codexTerminalCommand({ ...base, account: codex, nativeSessionId: "rollout-1", access: "read" });
  expect(resumed.cmd).toEqual(["codex", "resume", "-s", "read-only", ...userReviews, "rollout-1"]);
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

  expect(await claudeTurnsSince(reader, "native-1", 1_000_000 + 5000)).toMatchObject([
    { role: "user", text: "rename the file" },
    { role: "assistant", text: "On it.\n\nRenamed." },
  ]);
  expect(await claudeTurnsSince(reader, "missing", 0)).toBeNull();
});

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude" }, { id: "codex-a", vendor: "codex", configDir: "/nowhere/codex-a" }] };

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
      return { cmd: ["claude"], env: {}, nativeSessionId: request.forkNative ? "native-fork" : (request.nativeSessionId ?? "native-new") };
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

test("a terminal on a borrowed conversation keeps the session on it when nothing was said, and follows the fork once something was", async () => {
  const quiet = terminalEngine([]);
  quiet.store.setCursor(quiet.session.id, "claude", { nativeSessionId: "app-native", seenSeq: 0, forkOnResume: true });
  quiet.engine.openTerminal(quiet.session.id);
  await quiet.engine.terminalClosed(quiet.session.id);
  expect(quiet.store.getCursor(quiet.session.id, "claude")).toEqual({ nativeSessionId: "app-native", seenSeq: 0, forkOnResume: true });

  const spoken = terminalEngine([
    { role: "user", text: "keep going" },
    { role: "assistant", text: "Going." },
  ]);
  spoken.store.setCursor(spoken.session.id, "claude", { nativeSessionId: "app-native", seenSeq: 0, forkOnResume: true });
  spoken.engine.openTerminal(spoken.session.id);
  await spoken.engine.terminalClosed(spoken.session.id);
  expect(spoken.store.getCursor(spoken.session.id, "claude")).toEqual({ nativeSessionId: "native-fork", seenSeq: 2, forkOnResume: false });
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

test("a shell is busy only while a command runs in it", async () => {
  const terminals = new Terminals();
  expect(await terminals.isBusy("shell")).toBe(false);
  terminals.open("shell", { cmd: ["/bin/sh", "-i"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" } }, clampSize(80, 24), () => {});
  const becomes = async (busy: boolean) => {
    for (let tries = 0; tries < 200; tries++) {
      if ((await terminals.isBusy("shell")) === busy) return true;
      await Bun.sleep(20);
    }
    return false;
  };
  expect(await becomes(false)).toBe(true);
  terminals.write("shell", "sleep 60\r");
  expect(await becomes(true)).toBe(true);
  terminals.write("shell", "\x03");
  expect(await becomes(false)).toBe(true);
  await terminals.close("shell");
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

test("a usage limit or a lost login recorded in a Claude conversation is found, and older ones and passing errors are not", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "kerfl-claude-"));
  await mkdir(join(configDir, "projects", "-some-folder"), { recursive: true });
  const at = (seconds: number) => new Date(2_000_000 + seconds * 1000).toISOString();
  const apiError = (seconds: number, extra: Record<string, unknown>, text: string) => ({
    type: "assistant",
    timestamp: at(seconds),
    isApiErrorMessage: true,
    message: { model: "<synthetic>", content: [{ type: "text", text }] },
    ...extra,
  });
  const write = (name: string, lines: unknown[]) =>
    writeFile(join(configDir, "projects", "-some-folder", `${name}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const reader: Account = { id: "claude-x", vendor: "claude", configDir };
  const rejected = { error: "rate_limit", apiErrorStatus: 429, quotaLimits: { status: "rejected", resetsAt: 1796184000, rateLimitType: "seven_day" } };

  await write("limited", [
    apiError(1, rejected, "You've hit your weekly limit"),
    { type: "user", timestamp: at(10), message: { content: "isApiErrorMessage is a word a user can type" } },
    apiError(11, { error: "server_error" }, "API Error: Connection dropped"),
    apiError(12, { error: "rate_limit", apiErrorStatus: 429 }, "API Error: 429 slow down"),
  ]);
  expect(await claudeAccountTrouble(reader, "limited", 2_000_000 + 5000)).toBeNull();
  expect(await claudeAccountTrouble(reader, "limited", 2_000_000)).toEqual({ status: "limit", resetsAt: 1796184000, detail: "You've hit your weekly limit" });

  await write("logged-out", [apiError(20, { error: "authentication_failed" }, "Not logged in · Please run /login")]);
  expect(await claudeAccountTrouble(reader, "logged-out", 2_000_000)).toMatchObject({ status: "logged_out" });
  expect(await claudeAccountTrouble(reader, "missing", 0)).toBeNull();
});

function failoverEngine(accounts: Account[]) {
  const store = new Store(":memory:");
  const requests: TerminalRequest[] = [];
  let trouble: AccountTrouble | null = null;
  const adoptions: string[] = [];
  const claude: Driver & { adoptSession(id: string, from: Account, to: Account): Promise<boolean> } = {
    vendor: "claude",
    runTurn: async () => ({ outcome: { status: "ok" }, nativeSessionId: "native-1", text: "" }),
    terminalCommand(request) {
      requests.push(request);
      return { cmd: ["claude"], env: {}, nativeSessionId: request.nativeSessionId ?? "native-1" };
    },
    turnsSince: async () => [
      { role: "user", text: "build the thing" },
      { role: "assistant", text: "Started on it." },
    ],
    accountTrouble: async () => trouble,
    async adoptSession(nativeSessionId, from, to) {
      adoptions.push(`${nativeSessionId}:${from.id}->${to.id}`);
      return true;
    },
  };
  const engine = new Engine(store, { port: 0, accounts }, { claude });
  const session = store.createSession({ title: "New session", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "ask" });
  return { store, engine, session, requests, adoptions, setTrouble: (value: AccountTrouble | null) => (trouble = value) };
}

const twoClaudes: Account[] = [
  { id: "claude-a", vendor: "claude" },
  { id: "claude-b", vendor: "claude", configDir: "/tmp/claude-b" },
];

test("a terminal whose account runs out is reopened on the next account, on the same conversation, and told to carry on", async () => {
  const ctx = failoverEngine(twoClaudes);
  ctx.engine.openTerminal(ctx.session.id);
  expect(await ctx.engine.terminalTrouble(ctx.session.id)).toBeNull();

  const limit: AccountTrouble = { status: "limit", resetsAt: Math.floor(Date.now() / 1000) + 3600, detail: "weekly limit" };
  ctx.setTrouble(limit);
  expect(await ctx.engine.terminalTrouble(ctx.session.id)).toEqual(limit);

  await ctx.engine.terminalClosed(ctx.session.id);
  expect(await ctx.engine.leaveAccount(ctx.session.id, limit)).toBe(true);

  expect(ctx.store.requireSession(ctx.session.id).accountId).toBe("claude-b");
  expect(ctx.adoptions).toEqual(["native-1:claude-a->claude-b"]);
  expect(ctx.engine.accounts().find((status) => status.id === "claude-a")!.availability).toBe("limited");

  ctx.engine.openTerminal(ctx.session.id, { continueLastRequest: true });
  const reopened = ctx.requests[1]!;
  expect(reopened.account.id).toBe("claude-b");
  expect(reopened.nativeSessionId).toBe("native-1");
  expect(reopened.catchUp).toContain("ran out of usage");
  expect(reopened.catchUp).not.toContain("build the thing");
  expect(ctx.store.listMessages(ctx.session.id).map((message) => message.role)).toEqual(["user", "assistant", "system"]);
});

test("with no other account of the same vendor, the session stays put and waits for the user to pick", async () => {
  const ctx = failoverEngine([{ id: "claude-a", vendor: "claude" }]);
  ctx.engine.openTerminal(ctx.session.id);
  await ctx.engine.terminalClosed(ctx.session.id);

  expect(await ctx.engine.leaveAccount(ctx.session.id, { status: "logged_out", detail: "Not logged in" })).toBe(false);

  expect(ctx.store.requireSession(ctx.session.id).accountId).toBe("claude-a");
  expect(ctx.engine.activity(ctx.session.id)).toBe("waiting_for_model_choice");
});

test("opening a terminal on an account already known to be out moves the session first; a usable account is left alone", async () => {
  const ctx = failoverEngine(twoClaudes);
  expect(await ctx.engine.leaveAccount(ctx.session.id)).toBe(true);
  expect(ctx.store.requireSession(ctx.session.id).accountId).toBe("claude-a");

  const other = ctx.store.createSession({ title: "Other", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "ask" });
  await ctx.engine.leaveAccount(other.id, { status: "limit", resetsAt: null, detail: "limit" });

  expect(await ctx.engine.leaveAccount(ctx.session.id)).toBe(true);
  expect(ctx.store.requireSession(ctx.session.id).accountId).toBe("claude-b");
});

test("swapping the program in a terminal keeps its viewers, who see a notice and then the next program", async () => {
  const terminals = new Terminals();
  const decoder = new TextDecoder();
  let seen = "";
  let exits = 0;
  const env = { PATH: "/usr/bin:/bin" };
  terminals.open("swap", { cmd: ["/bin/sh", "-c", "printf first; sleep 60"], cwd: "/tmp", env }, clampSize(90, 20), () => {});
  terminals.attach("swap", { data: (chunk) => (seen += decoder.decode(chunk)), exit: () => exits++ });
  await Bun.sleep(150);

  expect(await terminals.swapOut("swap", "Moving to the next account")).toEqual({ cols: 90, rows: 20 });
  expect(exits).toBe(0);
  expect(terminals.isOpen("swap")).toBe(false);

  const done = new Promise<number>((resolve) => {
    terminals.open("swap", { cmd: ["/bin/sh", "-c", "printf second"], cwd: "/tmp", env }, clampSize(90, 20), resolve);
  });
  await done;
  await Bun.sleep(50);

  expect(seen).toContain("first");
  expect(seen).toContain("Moving to the next account");
  expect(seen.indexOf("second")).toBeGreaterThan(seen.indexOf("Moving"));
  expect(exits).toBe(1);
  expect(await terminals.swapOut("swap", "again")).toBeNull();
});

test("checking usage takes a reading on each logged-in account and clears a limit that has lifted", async () => {
  const store = new Store(":memory:");
  const asked: string[] = [];
  const claude: Driver = {
    vendor: "claude",
    runTurn: async () => ({ outcome: { status: "ok" }, nativeSessionId: null, text: "" }),
    async checkUsage(account) {
      asked.push(account.id);
      if (account.id === "claude-b") return { outcome: { status: "limit", resetsAt: Math.floor(Date.now() / 1000) + 600, detail: "limit" }, usage: null };
      return { outcome: { status: "ok" }, usage: { window: "seven_day", utilization: 0.4, resetsAt: 1797728400 } };
    },
  };
  const accounts: Account[] = [...twoClaudes, { id: "claude-c", vendor: "claude", configDir: "/tmp/claude-c" }, { id: "codex-a", vendor: "codex", configDir: "/nowhere/codex-a" }];
  const engine = new Engine(store, { port: 0, accounts }, { claude });
  const session = store.createSession({ title: "Other", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "ask" });
  await engine.leaveAccount(session.id, { status: "limit", resetsAt: null, detail: "limit" });
  await engine.leaveAccount(store.createSession({ title: "Gone", cwd: "/tmp", vendor: "claude", accountId: "claude-c", model: null, access: "ask" }).id, { status: "logged_out", detail: "x" });

  let announced = 0;
  engine.onChange(() => announced++);
  await Promise.all([engine.checkUsage(), engine.checkUsage()]);

  expect(asked.sort()).toEqual(["claude-a", "claude-b"]);
  const byId = Object.fromEntries(engine.accounts().map((status) => [status.id, status]));
  expect(byId["claude-a"]).toMatchObject({ availability: "ok", usage: { window: "seven_day", utilization: 0.4, resetsAt: 1797728400 } });
  expect(byId["claude-a"]!.usage!.checkedAt).toBeGreaterThan(Date.now() - 5000);
  expect(byId["claude-b"]).toMatchObject({ availability: "limited", usage: null });
  expect(byId["claude-c"]).toMatchObject({ availability: "logged_out", usage: null });
  expect(byId["codex-a"]!.usage).toBeNull();
  expect(announced).toBeGreaterThan(0);
});

test("checking usage first re-reads who each account is, so a new login shows and gets a reading", async () => {
  const store = new Store(":memory:");
  const asked: string[] = [];
  const claude: Driver = {
    vendor: "claude",
    runTurn: async () => ({ outcome: { status: "ok" }, nativeSessionId: null, text: "" }),
    async checkUsage(account) {
      asked.push(account.id);
      return { outcome: { status: "ok" }, usage: { window: "seven_day", utilization: 0.1, resetsAt: null } };
    },
  };
  const logins: Record<string, { email: string; loggedIn: boolean }> = {
    "claude-a": { email: "one@example.com", loggedIn: true },
    "claude-b": { email: "one@example.com", loggedIn: false },
  };
  const engine = new Engine(store, { port: 0, accounts: twoClaudes }, { claude }, {
    identify: async (account) => ({ ...logins[account.id]!, plan: "max" }),
  });
  await engine.refreshIdentities();
  expect(engine.accounts().map((status) => status.availability)).toEqual(["ok", "logged_out"]);

  logins["claude-b"] = { email: "two@example.com", loggedIn: true };
  await engine.checkUsage();

  expect(asked.sort()).toEqual(["claude-a", "claude-b"]);
  expect(engine.accounts().map((status) => [status.email, status.availability])).toEqual([
    ["one@example.com", "ok"],
    ["two@example.com", "ok"],
  ]);
});

test("a terminal counts as printing only while its program does", async () => {
  const terminals = new Terminals();
  const env = { PATH: process.env.PATH! };
  terminals.open("busy", { cmd: ["sh", "-c", "while :; do echo working; sleep 0.02; done"], cwd: "/tmp", env }, clampSize(80, 24), () => {});
  terminals.open("quiet", { cmd: ["sh", "-c", "echo ready; sleep 30"], cwd: "/tmp", env }, clampSize(80, 24), () => {});
  const from = Date.now();
  expect(terminals.printedSince(from - 1000)).toBe(2);
  for (let tries = 0; !terminals.output("quiet")?.length; tries++) {
    if (tries > 200) throw new Error("The terminal printed nothing.");
    await Bun.sleep(10);
  }
  await Bun.sleep(400);
  expect(terminals.printedSince(Date.now() - 300)).toBe(1);
  await Promise.all([terminals.close("busy"), terminals.close("quiet")]);
  expect(terminals.printedSince(0)).toBe(0);
});
