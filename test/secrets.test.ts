import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAccounts, type Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { PieceByPiece, withSecrets } from "../src/server/secrets.ts";
import { SignIns, signInViews } from "../src/server/sign-ins.ts";
import { Store } from "../src/server/store.ts";
import type { Account, Driver } from "../src/server/types.ts";

/** Made up. The quote in the second one is written differently inside JSON, which is how the CLIs print. */
const SECRET = "made-up-secret-4711";
const QUOTED = 'made-up"secret-4712';

/** A stand-in for macOS's `security`, which has one item, in a file, so that a test can replace it. No test may touch the real Keychain. */
const FAKE_SECURITY = `#!/bin/sh
echo "$@" >> "$(dirname "$0")/security.log"
case "$3" in
  made-up-item) cat "$(dirname "$0")/item"; echo ;;
  locked-item) echo "security: SecKeychainSearchCopyNext: User interaction is not allowed." >&2; exit 36 ;;
  *) echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44 ;;
esac
`;

/** A stand-in `aws` whose sign-in has run out. It writes down all it was started with, and names whatever is in a file as the source profile. */
const FAKE_AWS = `#!/bin/sh
here="$(dirname "$0")"
{ echo "$@"; env; } >> "$here/aws.log"
[ "$1" = configure ] && exec cat "$here/source"
echo "Your session has expired. Please reauthenticate using 'aws login'." >&2
exit 255
`;

/** A stand-in `claude` that writes down the key it was given and is careless enough to say it, in its answer, a step and its errors. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const key = process.env.ANTHROPIC_API_KEY;
appendFileSync(process.env.FAKE_LOG, key + "\\n");
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
for await (const chunk of process.stdin) {
  if (String(chunk).includes("fail")) {
    console.error("could not log in with " + key);
    process.exit(1);
  }
  if (String(chunk).includes("needs aws")) {
    out({ type: "assistant", message: { model: "m", content: [{ type: "tool_use", id: "t0", name: "Bash", input: { command: "aws s3 ls --profile " + key + "; TOKEN=" + key + " aws s3 ls --profile staging" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t0", is_error: true, content: key + ": Your session has expired. Please reauthenticate using 'aws login'." }] } });
  }
  out({ type: "assistant", message: { model: "m", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo " + key } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ANTHROPIC_API_KEY=" + key }] } });
  const reply = "Your key is " + key + ".";
  const size = Number(process.env.FAKE_PIECE);
  for (let at = 0; at < reply.length; at += size) out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: reply.slice(at, at + size) } } });
  out({ type: "assistant", message: { model: "m", content: [{ type: "text", text: reply }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "" });
  break;
}
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-secrets-"));
const bin = join(dir, "bin");
const log = join(dir, "keys.log");
const before = { PATH: process.env.PATH, KERFL_HOME: process.env.KERFL_HOME, MADE_UP_KEY: process.env.MADE_UP_KEY };
const putItem = (secret: string) => writeFileSync(join(bin, "item"), secret);
const given = () => readFileSync(log, "utf8").trim().split("\n");

beforeAll(() => {
  mkdirSync(bin);
  for (const [name, script] of [["security", FAKE_SECURITY], ["aws", FAKE_AWS], ["claude", FAKE_CLAUDE]] as const) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${before.PATH}`;
  process.env.KERFL_HOME = dir;
});
afterAll(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function setup(name: string, env: Account["env"], more: Partial<Driver> = {}) {
  const account: Account = { id: "a", vendor: "claude", label: "Keyed", configDir: join(dir, "a"), env: { FAKE_LOG: log, FAKE_PIECE: "7", ...env } };
  const config: Config = { port: 0, accounts: [account] };
  const database = join(dir, `${name}.sqlite`);
  const store = new Store(database);
  const signIns = new SignIns(store, { tell: (id, text) => engine.tell(id, text), type: () => {}, isShellBusy: async () => false, changed: () => {} });
  const engine: Engine = new Engine(store, config, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined, ...more } }, { signIns });
  const session = store.createSession({ title: "Keyed work", cwd: dir, vendor: "claude", accountId: "a", model: null, access: "edit" });
  const sent: unknown[] = [];
  engine.subscribe(session.id, (event) => sent.push(event));
  const lastNote = () => store.listMessages(session.id).at(-1)!.text;
  return { account, store, engine, session, sent, lastNote, database };
}

test("a key that is only named reaches the CLI, and is hidden in whatever that prints before it is kept or shown", async () => {
  putItem(QUOTED);
  process.env.MADE_UP_KEY = SECRET;
  for (const [source, secret] of [[{ keychain: "made-up-item" }, QUOTED], [{ variable: "MADE_UP_KEY" }, SECRET]] as const) {
    const ctx = setup(Object.keys(source)[0]!, { ANTHROPIC_API_KEY: source });
    await ctx.engine.send(ctx.session.id, "hello");
    expect(given().at(-1)).toBe(secret);
    expect(ctx.lastNote()).toBe("Your key is [hidden by KerfL].");
    expect(ctx.store.listToolCalls(ctx.session.id)[0]).toMatchObject({ summary: "echo [hidden by KerfL]", result: "ANTHROPIC_API_KEY=[hidden by KerfL]" });
    await ctx.engine.send(ctx.session.id, "fail");
    expect(ctx.lastNote()).toBe("Keyed failed: could not log in with [hidden by KerfL]\n");

    const shown = JSON.stringify([ctx.sent, ctx.engine.accounts(), ctx.account]);
    const kept = ["", "-wal"].map((end) => ctx.database + end).filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1")).join("");
    for (const place of [shown, kept]) expect(place).toContain("Your key is [hidden by KerfL].");
    for (const form of [secret, JSON.stringify(secret).slice(1, -1)]) {
      expect(shown.includes(form)).toBe(false);
      expect(kept.includes(form)).toBe(false);
    }
  }
  expect(readFileSync(join(bin, "security.log"), "utf8").split("\n")[0]).toBe("find-generic-password -s made-up-item -w");
});

test("a key is hidden while the reply is still being written, however it is cut into pieces", async () => {
  process.env.MADE_UP_KEY = SECRET;
  for (const size of [1, 5, 7, 16, 100]) {
    const ctx = setup(`pieces-${size}`, { ANTHROPIC_API_KEY: { variable: "MADE_UP_KEY" }, FAKE_PIECE: String(size) });
    await ctx.engine.send(ctx.session.id, "hello");
    const pieces = (ctx.sent as { event?: { type: string; text: string } }[]).flatMap(({ event }) => (event?.type === "text_delta" ? [event.text] : []));
    expect(pieces.join("")).toBe("Your key is [hidden by KerfL].");
    expect(pieces.length > 1).toBe(size < 100);
  }
  // Words that only begin like the key come out whole, once it is clear that they are not it.
  const words = new PieceByPiece();
  expect(["A made-up", "-secret", " plan, ma", "de-up."].map((piece) => words.push(piece))).toEqual(["A ", "", "made-up-secret plan, ", "made-up."]);
});

test("a key the agent puts into a step, a message to KerfL or the terminal is not shown either, and the step still runs with it", async () => {
  process.env.MADE_UP_KEY = SECRET;
  const said = async () => [{ role: "assistant" as const, text: `The key is ${SECRET}` }];
  const ctx = setup("told", { ANTHROPIC_API_KEY: { variable: "MADE_UP_KEY" } }, { turnsSince: said });
  const { id } = ctx.session;
  const account = await withSecrets(ctx.account);

  const turn = ctx.engine.send(id, "hello");
  // The second one has the key where the card's summary is cut off.
  for (const command of [`curl -H "x-api-key: ${SECRET}" https://made-up.example`, `echo ${"-".repeat(220)} ${SECRET}`]) {
    const answer = ctx.engine.requestApproval(id, "Bash", { command });
    const [card] = ctx.engine.pendingApprovals(id);
    expect(card!.detail).toContain("[hidden by KerfL]");
    expect(card!.summary).toContain("[hidden");
    expect(card!.summary).not.toContain("made-up-");
    ctx.engine.resolveApproval(id, card!.id, "allow");
    expect(await answer).toEqual({ behavior: "allow", updatedInput: { command } });
  }
  await handleMcp(ctx.engine, ctx.store, id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_todos", arguments: { items: [{ text: `Try ${SECRET}`, status: "done" }] } } });
  expect(ctx.store.getTodos(id)[0]!.text).toBe("Try [hidden by KerfL]");
  await turn;

  ctx.engine.openTerminal(id, { account });
  await ctx.engine.terminalClosed(id);
  expect(ctx.lastNote()).toBe("The key is [hidden by KerfL]");
  expect(JSON.stringify([ctx.sent, ctx.store.cardsSince(0)])).not.toContain(SECRET);
});

test("the check of a command-line sign-in gets nothing of an account's env, and neither its notice nor what the session hears shows a key", async () => {
  process.env.MADE_UP_KEY = SECRET;
  const ctx = setup("signed-out", { ANTHROPIC_BASE_URL: "https://gateway.example/api", ANTHROPIC_API_KEY: { variable: "MADE_UP_KEY" }, MADE_UP_SETTING: "of-the-account" });
  // A name read from what the check prints goes into the notice, so a key there would too.
  writeFileSync(join(bin, "source"), `${SECRET}\n`);
  await ctx.engine.send(ctx.session.id, "needs aws");
  const notes = () => ctx.store.listMessages(ctx.session.id).filter(({ role }) => role === "note").map(({ text }) => text);
  for (let tries = 0; notes().length === 0 && tries < 300; tries++) await Bun.sleep(10);

  expect(signInViews(ctx.store).map(({ name, command }) => [name, command])).toEqual([["AWS (staging)", "aws login --profile staging"]]);
  expect(notes()).toHaveLength(1);
  expect(notes()[0]).toStartWith("[From KerfL: the AWS (staging) sign-in on this Mac has run out.");
  const started = readFileSync(join(bin, "aws.log"), "utf8");
  expect(started).toContain("sts get-caller-identity --profile staging");
  expect(started).toContain("configure get source_profile --profile staging");
  for (const [place, text] of Object.entries({ started, shown: JSON.stringify([ctx.sent, signInViews(ctx.store), notes()]) })) {
    expect([place, text.includes(SECRET)]).toEqual([place, false]);
  }
  expect(started).not.toMatch(/ANTHROPIC|MADE_UP|of-the-account|gateway\.example/);
  while (ctx.engine.isRunning(ctx.session.id)) await Bun.sleep(5);
});

test("a key is looked up for every start, so one that was replaced counts at once", async () => {
  const ctx = setup("replaced", { ANTHROPIC_API_KEY: { keychain: "made-up-item" } });
  putItem("made-up-first-key");
  await ctx.engine.send(ctx.session.id, "hello");
  putItem("made-up-second-key");
  await ctx.engine.send(ctx.session.id, "hello again");
  expect(given().slice(-2)).toEqual(["made-up-first-key", "made-up-second-key"]);
});

test("a key that cannot be had stops the turn with the reason, and the CLI is not started without it", async () => {
  delete process.env.MADE_UP_KEY;
  const reasons = {
    "there is no item \"no-such-item\" in the Keychain.": { keychain: "no-such-item" },
    "the Keychain did not give out \"locked-item\" (security exited 36). It may be locked.": { keychain: "locked-item" },
    "the variable MADE_UP_KEY is not set where KerfL's engine runs.": { variable: "MADE_UP_KEY" },
  };
  const starts = given().length;
  for (const [why, source] of Object.entries(reasons)) {
    const ctx = setup(`refused-${Object.values(source)[0]}`, { ANTHROPIC_API_KEY: source });
    await ctx.engine.send(ctx.session.id, "hello");
    expect(ctx.lastNote()).toBe(`KerfL could not get ANTHROPIC_API_KEY for the account "Keyed": ${why}`);
    expect(ctx.engine.activity(ctx.session.id)).toBe("failed");
  }
  expect(given().length).toBe(starts);
});

test("the terminal is started with the key looked up, and not at all while it is only a name", async () => {
  putItem(SECRET);
  const ctx = setup("terminal", { ANTHROPIC_API_KEY: { keychain: "made-up-item" } });
  expect(() => ctx.engine.openTerminal(ctx.session.id)).toThrow('ANTHROPIC_API_KEY of the account "Keyed" was not looked up.');
  const { env, cmd } = ctx.engine.openTerminal(ctx.session.id, { account: await ctx.engine.readyAccount(ctx.session.id) });
  expect(env.ANTHROPIC_API_KEY).toBe(SECRET);
  expect(cmd.join(" ")).not.toContain(SECRET);
});

test("a value written in config.json still works as it is, and costs no look at the Keychain", async () => {
  const looks = () => readFileSync(join(bin, "security.log"), "utf8").length;
  const seen = looks();
  const account: Account = { id: "a", vendor: "claude", env: { ANTHROPIC_API_KEY: "written-down" } };
  expect(await withSecrets(account)).toBe(account);
  const ctx = setup("plain", { ANTHROPIC_API_KEY: "written-down" });
  await ctx.engine.send(ctx.session.id, "hello");
  expect(given().at(-1)).toBe("written-down");
  expect(looks()).toBe(seen);
});

test("config.json: an account with an env value KerfL cannot use is left out and named in the log, without the value", () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const accounts = readAccounts([
      { id: "plain", vendor: "claude", env: { A: "x", PORT: 1 } },
      { id: "named", vendor: "claude", env: { A: { keychain: "item" }, B: { variable: "NAME" } }, failover: false },
      { id: "typo", vendor: "claude", env: { A: { keychian: "made-up-value" } } },
      { id: "both", vendor: "claude", env: { A: { keychain: "made-up-value", variable: "made-up-value" } } },
      { id: "empty", vendor: "claude", env: { A: { variable: "" } } },
      { id: "word", vendor: "codex", failover: "no" },
      { id: "elsewhere", vendor: "acme" },
    ]);
    expect(accounts).toEqual([
      { id: "plain", vendor: "claude", env: { A: "x", PORT: "1" } },
      { id: "named", vendor: "claude", env: { A: { keychain: "item" }, B: { variable: "NAME" } }, failover: false },
      { id: "word", vendor: "codex", failover: false },
    ]);
    const said = logged.mock.calls.map(([line]) => String(line));
    expect(said.map((line) => /account (\w+)/.exec(line)![1])).toEqual(["typo", "both", "empty", "word"]);
    expect(said.join("\n")).not.toContain("made-up-value");
  } finally {
    logged.mockRestore();
  }
});
