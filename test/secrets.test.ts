import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAccounts, type Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine } from "../src/server/engine.ts";
import { withSecrets } from "../src/server/secrets.ts";
import { Store } from "../src/server/store.ts";
import type { Account } from "../src/server/types.ts";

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
  out({ type: "assistant", message: { model: "m", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo " + key } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ANTHROPIC_API_KEY=" + key }] } });
  out({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "Your key is " + key + "." }] } });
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
  for (const [name, script] of [["security", FAKE_SECURITY], ["claude", FAKE_CLAUDE]] as const) {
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

function setup(name: string, env: Account["env"]) {
  const account: Account = { id: "a", vendor: "claude", label: "Keyed", configDir: join(dir, "a"), env: { FAKE_LOG: log, ...env } };
  const config: Config = { port: 0, accounts: [account] };
  const database = join(dir, `${name}.sqlite`);
  const store = new Store(database);
  const engine = new Engine(store, config, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined } });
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
