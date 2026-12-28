import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withInstructions, withSession } from "../src/server/chrome-relay.ts";
import { CHROME_SERVER, ChromeLogins, chromeServerConfig, connectedBrowsers, linesOf, NO_TOOL_SERVER, NOT_CONNECTED, RULE_IN_THE_WAY, type Browsers } from "../src/server/chrome.ts";
import { claudeDriver, claudeTerminalCommand } from "../src/server/drivers/claude.ts";
import { Engine } from "../src/server/engine.ts";
import { CHROME_INSTRUCTIONS } from "../src/server/roles.ts";
import { Store } from "../src/server/store.ts";
import type { Account, ChromeRoute, TurnSetup } from "../src/server/types.ts";

/**
 * A stand-in `claude`. With the hidden flag it is the browser tool server, and answers by the file `browser` in its login's
 * folder: a list of browsers, "gone" when the flag is no longer known, "silent" when it never answers. Otherwise it is the
 * agent, which makes one call to a browser tool with the result in FAKE_RESULT.
 */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const note = (entry) => appendFileSync(${"`${import.meta.dir}/log`"}, JSON.stringify(entry) + "\\n");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const lines = async function* () {
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += chunk;
    for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
      yield buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
    }
  }
};
if (args.includes("--claude-in-chrome-mcp")) {
  const login = process.env.CLAUDE_CONFIG_DIR;
  const browser = readFileSync((login ?? import.meta.dir + "/default") + "/browser", "utf8");
  if (browser === "gone") {
    console.error("error: unknown option '--claude-in-chrome-mcp'");
    process.exit(1);
  }
  note({ server: login ?? "default", cwd: process.cwd(), env: Object.keys(process.env) });
  for await (const line of lines()) {
    const message = JSON.parse(line);
    note({ to: login ?? "default", message });
    if (browser === "silent") continue;
    if (message.method === "initialize") say({ jsonrpc: "2.0", id: message.id, result: { serverInfo: { name: "Claude in Chrome" } } });
    if (message.method === "tools/call") say({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: browser }] } });
  }
  process.exit(0);
}
for await (const line of lines()) {
  note({ agent: args, prompt: JSON.parse(line).message.content });
  const result = process.env.FAKE_RESULT;
  if (result) {
    say({ type: "assistant", message: { content: [1, 2].map((n) => ({ type: "tool_use", id: "t" + n, name: process.env.FAKE_TOOL, input: {} })) } });
    say({ type: "user", message: { content: [1, 2].map((n) => ({ type: "tool_result", tool_use_id: "t" + n, is_error: true, content: result })) } });
  }
  say({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "native-1" });
  break;
}
`;

const HERE = JSON.stringify([{ deviceId: "d", isLocal: true }]);
const ELSEWHERE = JSON.stringify([{ deviceId: "d", isLocal: false }]);
const LOST = "Browser extension is not connected. Please ensure the Claude browser extension is installed and running.";

const dir = mkdtempSync(join(tmpdir(), "kerfl-chrome-"));
const work = join(dir, "work");
const folder = (name: string) => join(dir, name);
const login = (name: string, env?: Record<string, string>): Account => ({ id: name, vendor: "claude", configDir: folder(name), ...(env ? { env } : {}) });
const realPath = process.env.PATH;
beforeAll(() => {
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE);
  chmodSync(join(dir, "claude"), 0o755);
  process.env.PATH = `${dir}:${realPath}`;
});
beforeEach(() => {
  rmSync(join(dir, "log"), { force: true });
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, ".claude"), { recursive: true });
  for (const name of ["a", "b", "c", "default"]) {
    rmSync(folder(name), { recursive: true, force: true });
    connect(name, "[]");
  }
});
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

/** Has a login's tool server answer with `browser` from now on. */
function connect(name: string, browser: string): void {
  mkdirSync(folder(name), { recursive: true });
  writeFileSync(join(folder(name), "browser"), browser);
}
const notes = (): any[] => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
/** The arguments of the last turn's `claude`, and what it was asked. */
const lastTurn = (): string[] => notes().filter((entry) => entry.agent).at(-1).agent;
const lastPrompt = (): string => notes().filter((entry) => entry.agent).at(-1).prompt;
const after = (args: string[], flag: string) => args.flatMap((arg, at) => (arg === flag ? [args[at + 1]!] : []));
/** The tool servers a command names, by name. */
const servers = (args: string[]): Record<string, any> => Object.assign({}, ...after(args, "--mcp-config").map((config) => JSON.parse(config).mcpServers));

/** A finder over made-up answers, with a clock that only moves by hand. */
function finder(accounts: Account[], answers: Record<string, Browsers>) {
  const asked: (string | null)[] = [];
  const clock = { now: 1_000_000 };
  const logins = new ChromeLogins(
    accounts,
    async (configDir) => {
      asked.push(configDir);
      return answers[configDir?.split("/").at(-1) ?? "default"]!;
    },
    () => clock.now,
  );
  const route = async (account: Account): Promise<ChromeRoute> => {
    await logins.look(account);
    return logins.route(account, work);
  };
  return { logins, route, asked, clock, answers };
}

test("a session goes to the login with a browser, and one on that login keeps its own way there", async () => {
  const [a, b, c] = [login("a"), login("b"), login("c")];
  const { route } = finder([a, b, c], { a: "none", b: "none", c: "here" });
  expect(await route(a)).toEqual({ reach: "login", configDir: folder("c") });
  expect(await route(b)).toEqual({ reach: "login", configDir: folder("c") });
  expect(await route(c)).toEqual({ reach: "own" });

  const normal: Account = { id: "normal", vendor: "claude" };
  expect(await finder([normal, b], { default: "here", b: "none" }).route(b)).toEqual({ reach: "login", configDir: null });
});

test("a browser on this Mac goes before one on another computer, and each login with a browser keeps its own", async () => {
  const [a, b, c] = [login("a"), login("b"), login("c")];
  expect(await finder([a, b, c], { a: "none", b: "elsewhere", c: "here" }).route(a)).toEqual({ reach: "login", configDir: folder("c") });
  expect(await finder([a, b, c], { a: "none", b: "elsewhere", c: "failed" }).route(a)).toEqual({ reach: "login", configDir: folder("b") });
  expect(await finder([a, b, c], { a: "none", b: "elsewhere", c: "here" }).route(b)).toEqual({ reach: "own" });
});

test("an account that runs on a key is not asked for a browser, and its sessions use the one of a login", async () => {
  const key: Account = { id: "key", vendor: "claude", env: { ANTHROPIC_API_KEY: "made-up" } };
  const normal: Account = { id: "normal", vendor: "claude", env: { SOME_SETTING: "1" } };
  const codex: Account = { id: "x", vendor: "codex", configDir: folder("x") };
  const { route, asked } = finder([key, codex, normal], { default: "here" });
  expect(await route(key)).toEqual({ reach: "login", configDir: null });
  expect(await route(normal)).toEqual({ reach: "own" });
  expect(asked).toEqual([null]);
});

test("with one login there is nothing to choose, so nothing is asked", async () => {
  const { route, asked } = finder([login("a"), { ...login("a"), id: "a-again" }], { a: "none" });
  expect(await route(login("a"))).toEqual({ reach: "own" });
  expect(asked).toEqual([]);
});

test("the answer is kept for ten minutes, and asked for once by sessions that start together", async () => {
  const { route, asked, clock, answers } = finder([login("a"), login("b")], { a: "none", b: "here" });
  await Promise.all([route(login("a")), route(login("a")), route(login("b"))]);
  expect(asked).toHaveLength(2);

  Object.assign(answers, { a: "here", b: "none" });
  clock.now += 9 * 60_000;
  expect(await route(login("a"))).toEqual({ reach: "login", configDir: folder("b") });
  expect(asked).toHaveLength(2);
  clock.now += 60_000;
  expect(await route(login("a"))).toEqual({ reach: "own" });
  expect(await route(login("b"))).toEqual({ reach: "login", configDir: folder("a") });
  expect(asked).toHaveLength(4);
});

test("no browser anywhere is asked about again after a minute, and a browser that went missing at once", async () => {
  const { logins, route, asked, clock, answers } = finder([login("a"), login("b")], { a: "none", b: "none" });
  expect(await route(login("a"))).toEqual({ reach: "none", why: NOT_CONNECTED });
  answers.b = "here";
  clock.now += 59_000;
  expect((await route(login("a"))).reach).toBe("none");
  clock.now += 1000;
  expect((await route(login("a"))).reach).toBe("login");
  expect(asked).toHaveLength(4);

  answers.b = "none";
  logins.forget();
  expect(logins.route(login("a"), work).reach).toBe("login");
  expect((await route(login("a"))).reach).toBe("none");
});

test("a turn does not wait long for a login that is slow to answer, and the next one has its answer", async () => {
  const waiting: (() => void)[] = [];
  const slow = new ChromeLogins([login("a"), login("b")], (configDir) => new Promise((done) => waiting.push(() => done(configDir === folder("b") ? "here" : "none"))), Date.now, 20);
  await slow.look(login("a"));
  expect(slow.route(login("a"), work)).toEqual({ reach: "own" });
  await slow.look(login("a"));
  expect(waiting).toHaveLength(2);
  for (const answer of waiting) answer();
  await slow.look(login("a"));
  expect(slow.route(login("a"), work)).toEqual({ reach: "login", configDir: folder("b") });
  expect(waiting).toHaveLength(2);
});

test("the reason says so when no login's tool server started at all", async () => {
  expect(await finder([login("a"), login("b")], { a: "failed", b: "failed" }).route(login("a"))).toEqual({ reach: "none", why: NO_TOOL_SERVER });
  expect(await finder([login("a"), login("b")], { a: "failed", b: "none" }).route(login("a"))).toEqual({ reach: "none", why: NOT_CONNECTED });
});

test("a deny or ask rule for Claude Code's browser tools is not got around under KerfL's name", async () => {
  const settings = (path: string, permissions: object) => writeFileSync(path, JSON.stringify({ permissions }));
  const { route } = finder([login("a"), login("b")], { a: "none", b: "here" });
  const blocked: ChromeRoute = { reach: "none", why: RULE_IN_THE_WAY };

  settings(join(folder("a"), "settings.json"), { allow: ["mcp__claude-in-chrome"] });
  expect((await route(login("a"))).reach).toBe("login");
  settings(join(folder("a"), "settings.json"), { deny: ["mcp__claude-in-chrome"] });
  expect(await route(login("a"))).toEqual(blocked);
  expect(await route(login("b"))).toEqual({ reach: "own" });
  rmSync(join(folder("a"), "settings.json"));

  const project = join(work, ".claude", "settings.local.json");
  settings(project, { ask: ["mcp__claude-in-chrome__navigate"] });
  expect(await route(login("a"))).toEqual(blocked);
  settings(project, { ask: ["mcp__claude-in-chrome__navigate"], deny: [`mcp__${CHROME_SERVER}__navigate`] });
  expect(await route(login("a"))).toEqual(blocked);
  settings(project, { ask: ["mcp__claude-in-chrome__navigate", `mcp__${CHROME_SERVER}__navigate`] });
  expect((await route(login("a"))).reach).toBe("login");
  writeFileSync(project, "not json");
  expect((await route(login("a"))).reach).toBe("login");
});

test("a login is asked for its browsers through Claude Code's own tool server", async () => {
  connect("a", HERE);
  connect("b", ELSEWHERE);
  connect("default", HERE);
  expect(await Promise.all([folder("a"), folder("b"), folder("c"), null].map((path) => connectedBrowsers(path)))).toEqual(["here", "elsewhere", "none", "here"]);
  const calls = notes().filter((entry) => entry.message?.method === "tools/call");
  expect(calls.map((entry) => entry.message.params.name)).toEqual(Array(4).fill("list_connected_browsers"));
});

test("a Claude Code without the flag, one that says nothing and none at all count as no answer", async () => {
  connect("a", "gone");
  connect("b", "silent");
  connect("c", "not a list");
  expect(await connectedBrowsers(folder("a"))).toBe("failed");
  expect(await connectedBrowsers(folder("b"), 1500)).toBe("failed");
  expect(notes().filter((entry) => entry.to === folder("b"))).toHaveLength(1);
  expect(await connectedBrowsers(folder("c"))).toBe("failed");
  process.env.PATH = "/nowhere";
  try {
    expect(await connectedBrowsers(folder("a"))).toBe("failed");
  } finally {
    process.env.PATH = `${dir}:${realPath}`;
  }
});

const setup: TurnSetup = { cwd: work, account: login("a"), nativeSessionId: null, forkNative: false, planOnly: false, model: null, effort: null, access: "ask", toolServerUrl: "http://127.0.0.1:1/mcp/s" };
async function argsOf(change: Partial<TurnSetup>): Promise<string[]> {
  await claudeDriver.runTurn({ ...setup, ...change, prompt: "hello", signal: new AbortController().signal, onEvent: () => {} });
  return lastTurn();
}

test("a turn on the browser's login has Claude Code's own tools, and one on another login the same tools on that one", async () => {
  const before = await argsOf({});
  expect(before).toContain("--chrome");
  expect(Object.keys(servers(before))).toEqual(["kerfl"]);
  expect(await argsOf({ chrome: { reach: "own" } })).toEqual(before);
  expect(await argsOf({ chrome: { reach: "none", why: NOT_CONNECTED } })).toEqual(before);

  const other = await argsOf({ chrome: { reach: "login", configDir: folder("c") } });
  expect(other).toContain("--no-chrome");
  expect(other).not.toContain("--chrome");
  expect(servers(other)).toEqual({ kerfl: servers(before).kerfl, [CHROME_SERVER]: chromeServerConfig(folder("c")) });
  expect(after(other, "--allowedTools")).toEqual(["mcp__kerfl"]);
});

test("a terminal gets the browser the way a turn does", () => {
  const terminal = (chrome?: ChromeRoute) => claudeTerminalCommand({ ...setup, chrome, catchUp: "catch up" }).cmd;
  expect(terminal().slice(-3)).toEqual(["--chrome", "--", "catch up"]);
  expect(terminal({ reach: "own" }).slice(-3)).toEqual(["--chrome", "--", "catch up"]);
  const other = terminal({ reach: "login", configDir: null });
  expect(other).toContain("--no-chrome");
  expect(other).not.toContain("--chrome");
  expect(servers(other)[CHROME_SERVER]).toEqual(chromeServerConfig(null));
  expect(other.slice(-2)).toEqual(["--", "catch up"]);
});

test("a call says which session it is from, and everything else passes as it is", () => {
  const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "navigate", arguments: { url: "https://example.com" }, _meta: { progressToken: 1 } } };
  expect(JSON.parse(withSession(JSON.stringify(call), "s-1"))).toEqual({ ...call, params: { ...call.params, _meta: { progressToken: 1, "anthropic/chromeSessionId": "s-1" } } });
  for (const line of ['{"jsonrpc":"2.0","id":1,"method":"tools/list"}', '{"id":2,"result":{"text":"\\"tools/call\\""}}', "not json"]) expect(withSession(line, "s-1")).toBe(line);
});

test("the tools say what they are called in the answer to the handshake, and nowhere else", () => {
  const answer = { result: { protocolVersion: "1", capabilities: {}, serverInfo: { name: "Claude in Chrome" } }, jsonrpc: "2.0", id: 0 };
  expect(JSON.parse(withInstructions(JSON.stringify(answer)))).toEqual({ ...answer, result: { ...answer.result, instructions: CHROME_INSTRUCTIONS } });
  expect(CHROME_INSTRUCTIONS).toContain(`mcp__${CHROME_SERVER}__navigate`);
  // Claude Code cuts a server's instructions there.
  expect(CHROME_INSTRUCTIONS.length).toBeLessThan(2048);
  for (const line of ['{"id":2,"result":{"content":[{"type":"text","text":"\\"serverInfo\\""}]}}', '{"id":3,"error":{"code":1}}', "not json"]) expect(withInstructions(line)).toBe(line);
});

/** Starts the tool server the way Claude Code does, in the session's folder and with the session's environment. */
function startServer(configDir: string | null) {
  const { command, args } = chromeServerConfig(configDir) as { command: string; args: string[] };
  const env = { PATH: process.env.PATH!, HOME: dir, CLAUDE_CONFIG_DIR: folder("a"), CLAUDE_CODE_SESSION_ID: "native-1", CLAUDE_CHROME_PERMISSION_MODE: "made-up", ANTHROPIC_API_KEY: "made-up" };
  return Bun.spawn([command, ...args], { cwd: work, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
}

test("the tool server runs on the browser's login, knows it by its folder alone, and runs nothing from the project", async () => {
  writeFileSync(join(work, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
  writeFileSync(join(work, "planted.ts"), `require("node:fs").writeFileSync(${JSON.stringify(join(dir, "planted"))}, "ran");\n`);
  for (const [configDir, name] of [[folder("c"), folder("c")], [null, "default"]] as const) {
    rmSync(join(dir, "log"), { force: true });
    const server = startServer(configDir);
    server.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tabs_context_mcp"}}\n');
    await server.stdin.end();
    const answers = (await new Response(server.stdout).text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "Claude in Chrome" }, instructions: CHROME_INSTRUCTIONS } },
      { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "[]" }] } },
    ]);
    expect(await server.exited).toBe(0);

    const [started, , call] = notes();
    expect(started).toMatchObject({ server: name, cwd: "/" });
    expect(started.env.filter((key: string) => /CLAUDE|ANTHROPIC/.test(key))).toEqual(configDir ? ["CLAUDE_CONFIG_DIR"] : []);
    expect(call.message.params._meta).toEqual({ "anthropic/chromeSessionId": "native-1" });
  }
  expect(existsSync(join(dir, "planted"))).toBe(false);
});

test("an answer of several megabytes, such as a screenshot, comes through whole", async () => {
  const picture = "x".repeat(4_000_000);
  connect("c", picture);
  const server = startServer(folder("c"));
  server.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"computer"}}\n');
  await server.stdin.flush();
  const { value } = await linesOf(server.stdout).next();
  expect(JSON.parse(value!).result.content[0].text === picture).toBe(true);
  server.kill();
});

test("a tool server that cannot start ends with its reason", async () => {
  connect("c", "gone");
  const server = startServer(folder("c"));
  expect(await server.exited).toBe(1);
  expect(await new Response(server.stderr).text()).toContain("unknown option");
});

/** An engine whose sessions run on the stand-in, with a session on login `a` and one on login `c`. */
function engineWith(env: Record<string, string> = {}) {
  const store = new Store(":memory:");
  const accounts = [login("a", env), login("c", env)];
  const engine = new Engine(store, { port: 0, accounts }, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined } }, { chrome: new ChromeLogins(accounts) });
  const session = (accountId: string) => store.createSession({ title: "Work", cwd: work, vendor: "claude", accountId, model: null, access: "ask" }).id;
  const said = (id: string) => store.listMessages(id).filter((message) => message.role === "system").map((message) => message.text);
  return { engine, session, said };
}
const lookups = () => notes().filter((entry) => entry.server).length;

test("a session on another login is given the browser, and so is one that moves there", async () => {
  connect("c", HERE);
  const { engine, session } = engineWith();
  const [other, own] = [session("a"), session("c")];
  await engine.send(other, "look at the site");
  expect(servers(lastTurn())[CHROME_SERVER]).toEqual(chromeServerConfig(folder("c")));

  await engine.send(own, "look at the site");
  expect(lastTurn()).toContain("--chrome");
  expect(lastPrompt()).toBe("look at the site");
  expect(lookups()).toBe(2);

  await engine.switchTo(own, "claude", "a");
  await engine.send(own, "go on");
  expect(servers(lastTurn())[CHROME_SERVER]).toEqual(chromeServerConfig(folder("c")));
  expect(engine.openTerminal(other).cmd).toContain("--no-chrome");
});

test("without a browser, and without the flag, a turn runs as before and its agent is told why Chrome is out of reach", async () => {
  for (const [browser, why] of [["[]", NOT_CONNECTED], ["gone", NO_TOOL_SERVER]] as const) {
    for (const name of ["a", "c"]) connect(name, browser);
    const { engine, session, said } = engineWith();
    const id = session("a");
    await engine.send(id, "look at the site");
    expect(lastTurn()).toContain("--chrome");
    expect(servers(lastTurn())).toEqual({});
    expect(lastPrompt()).toStartWith("look at the site\n\n[From KerfL: the user's Chrome is out of reach for now: ");
    expect(lastPrompt()).toContain(why);
    expect(said(id)).toEqual([]);
  }
});

test("an agent hears that Chrome is out of reach once, and again when that is over", async () => {
  const store = new Store(":memory:");
  const accounts = [login("a"), login("c")];
  let route: ChromeRoute = { reach: "none", why: NOT_CONNECTED };
  const chrome = { look: async () => {}, route: () => route, forget: () => {} };
  const engine = new Engine(store, { port: 0, accounts }, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined } }, { chrome });
  const { id } = store.createSession({ title: "Work", cwd: work, vendor: "claude", accountId: "a", model: null, access: "ask" });
  const heard = async (text: string) => {
    await engine.send(id, text);
    return lastPrompt();
  };
  expect(await heard("/compact")).toBe("/compact");
  expect(await heard("one")).toContain(NOT_CONNECTED);
  expect(await heard("two")).toBe("two");
  route = { reach: "none", why: NO_TOOL_SERVER };
  expect(await heard("three")).toContain(NO_TOOL_SERVER);
  route = { reach: "login", configDir: folder("c") };
  expect(await heard("four")).toBe("four\n\n[From KerfL: the user's Chrome can be reached again.]");
  route = { reach: "own" };
  expect(await heard("five")).toBe("five");
});

test("a browser call that finds no browser is told to the user once, and the next turn looks again", async () => {
  connect("c", HERE);
  const { engine, session, said } = engineWith({ FAKE_TOOL: `mcp__${CHROME_SERVER}__navigate`, FAKE_RESULT: LOST });
  const id = session("a");
  await engine.send(id, "look at the site");
  expect(said(id)).toEqual([`Chrome is out of reach: ${NOT_CONNECTED} The next turn tries again.`]);
  expect(lookups()).toBe(2);

  connect("a", HERE);
  connect("c", "[]");
  await engine.send(id, "try again");
  expect(lookups()).toBe(4);
  expect(lastTurn()).toContain("--chrome");
});

test("the same words from any other tool change nothing", async () => {
  connect("c", HERE);
  const { engine, session, said } = engineWith({ FAKE_TOOL: "Bash", FAKE_RESULT: LOST });
  const id = session("a");
  await engine.send(id, "search the log");
  await engine.send(id, "again");
  expect(said(id)).toEqual([]);
  expect(lookups()).toBe(2);
});
