import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { checkChoice, smallModel, startingModel } from "../src/server/defaults.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { codexDriver } from "../src/server/drivers/codex.ts";
import { Engine, type AdoptingDriver, type EngineOptions } from "../src/server/engine.ts";
import { gatewayOf, hasAuto, inPool, realModels } from "../src/server/gateway.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import type { Access, Account, Driver, TurnRequest, TurnResult } from "../src/server/types.ts";

/**
 * A stand-in for both CLIs. It writes down what it was started with, prints the lines in `FAKE_SAYS` after the first line
 * of its input, and ends with `FAKE_EXIT`, or stays until it is stopped when that is "stay". The lines in this file are
 * what Claude Code 2.1.358 and Codex 0.164.0 printed when a stand-in for OpenRouter gave them OpenRouter's documented errors.
 */
const FAKE_CLI = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const { FAKE_LOG, FAKE_SAYS, FAKE_EXIT } = process.env;
appendFileSync(FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");
for await (const _ of process.stdin) break;
for (const line of JSON.parse(FAKE_SAYS)) process.stdout.write(JSON.stringify(line) + "\\n");
if (FAKE_EXIT === "stay") await new Promise((resolve) => setTimeout(resolve, 60000));
process.exit(Number(FAKE_EXIT ?? 0));
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-gateway-"));
const before = { PATH: process.env.PATH, KERFL_HOME: process.env.KERFL_HOME };
beforeAll(() => {
  mkdirSync(join(dir, "bin"));
  for (const name of ["claude", "codex"]) {
    writeFileSync(join(dir, "bin", name), FAKE_CLI);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  process.env.PATH = `${join(dir, "bin")}:${before.PATH}`;
  process.env.KERFL_HOME = dir;
});
afterAll(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const HOST = "openrouter.ai";
const ENV = {
  ANTHROPIC_BASE_URL: `https://${HOST}/api`,
  ANTHROPIC_AUTH_TOKEN: "made-up",
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "made-up/large[1m]",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "made-up/medium",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "made-up/small",
};
const gateway = (more: Partial<Account> = {}): Account => ({ id: "router", vendor: "claude", label: "Router", configDir: join(dir, "router"), env: ENV, ...more });
const LOGINS: Account[] = [
  { id: "claude-a", vendor: "claude", label: "Claude A", configDir: join(dir, "a") },
  { id: "claude-b", vendor: "claude", label: "Claude B", configDir: join(dir, "b") },
  { id: "codex-a", vendor: "codex", label: "Codex A", configDir: join(dir, "x") },
];

const HOUR = 60 * 60 * 1000;
const ok = (text = "Done."): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });
const out = (ms = HOUR): TurnResult => ({ outcome: { status: "limit", resetsAt: (Date.now() + ms) / 1000, detail: "limit" }, nativeSessionId: "native", text: "" });

/** The engine with drivers that answer as `answer` says and note who was asked for what. */
function setup(accounts: Account[], answer: (request: TurnRequest, call: number) => TurnResult = () => ok(), options: EngineOptions = {}) {
  const store = new Store(":memory:");
  const calls: TurnRequest[] = [];
  const jobs: string[] = [];
  const job = (name: string) => async (account: Account) => jobs.push(`${name} on ${account.id}`) && null;
  const driver = (vendor: "claude" | "codex"): AdoptingDriver => ({
    vendor,
    runTurn: async (request) => answer(request, calls.push(request) - 1),
    adoptSession: async () => true,
    checkUsage: async (account) => ({ outcome: { status: "ok" }, usage: jobs.push(`usage on ${account.id}`) ? null : null }),
    ...(vendor === "claude" ? { nameSession: job("title"), suggestNext: job("suggestion"), judgeFinish: job("verdict"), reviewsWithCommands: true } : {}),
  });
  const config: Config = { port: 0, accounts };
  const engine = new Engine(store, config, { claude: driver("claude"), codex: driver("codex") }, { usageWait: { marginMs: 5, stepMs: 1000, retryMs: [20], budgetMs: 24 * HOUR }, ...options });
  const newSession = (accountId: string, more: { access?: Access; model?: string; parentId?: string } = {}) =>
    store.createSession({ title: "Work", cwd: dir, vendor: accounts.find(({ id }) => id === accountId)!.vendor, accountId, model: null, access: "ask", ...more });
  const lastNote = (id: string) => store.listMessages(id).findLast(({ role }) => role === "system")?.text;
  return { store, engine, calls, jobs, newSession, lastNote, ranOn: () => calls.map((call) => call.account.id) };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

/* Which accounts are a gateway's */

test("an account is a gateway's when it sends its vendor's CLI anywhere but to the vendor", () => {
  const claude = (url: string) => gatewayOf({ id: "a", vendor: "claude", env: { ANTHROPIC_BASE_URL: url } })?.host;
  expect(claude(`https://${HOST}/api`)).toBe(HOST);
  expect(claude("http://127.0.0.1:4000")).toBe("127.0.0.1:4000");
  expect(claude("https://api.anthropic.com")).toBeUndefined();
  expect(claude("https://anthropic.com.made-up.example")).toBe("anthropic.com.made-up.example");
  expect(claude("")).toBeUndefined();
  expect(gatewayOf({ id: "a", vendor: "claude", env: { ANTHROPIC_API_KEY: "made-up" } })).toBeNull();
  expect(gatewayOf({ id: "a", vendor: "claude", env: { ANTHROPIC_BASE_URL: { variable: "SOMEWHERE" } } })).toEqual({ host: null, url: null });

  const codex = (config: string) => {
    const home = mkdtempSync(join(dir, "codex-"));
    writeFileSync(join(home, "config.toml"), config);
    return gatewayOf({ id: "x", vendor: "codex", configDir: home });
  };
  expect(codex(`model_provider = "openrouter"\nmodel = "made-up/large"\n[model_providers.openrouter]\nbase_url = "https://${HOST}/api/v1"`)).toEqual({ host: HOST, url: `https://${HOST}/api/v1`, model: "made-up/large" });
  // OpenAI's own provider can be sent elsewhere too.
  expect(codex(`model = "made-up/large"\nopenai_base_url = "https://${HOST}/v1"`)).toEqual({ host: HOST, url: `https://${HOST}/v1`, model: "made-up/large" });
  expect(codex('openai_base_url = "https://eu.api.openai.com/v1"')).toBeNull();
  expect(codex('model = "gpt-x"')).toBeNull();
  expect(codex("not = = toml")).toBeNull();
  expect(gatewayOf({ id: "x", vendor: "codex", configDir: join(dir, "nowhere") })).toBeNull();
  // Codex 0.164 takes no notice of this one and goes to OpenAI.
  expect(gatewayOf({ id: "x", vendor: "codex", configDir: join(dir, "nowhere"), env: { OPENAI_BASE_URL: `https://${HOST}/v1` } })).toBeNull();
});

test("Codex set to a gateway in its usual folder, ~/.codex, counts as one too, and no session moves there by itself", async () => {
  const home = mkdtempSync(join(dir, "home-"));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), CODEX_CONFIG);
  const login: Account = { id: "codex-login", vendor: "codex", label: "Codex Login", configDir: join(dir, "x") };
  const usual: Account = { id: "codex-a", vendor: "codex", label: "Usual Codex" };
  // Asked first with a made-up home, since the engine would look in the real one.
  expect(gatewayOf(usual, home)).toEqual({ host: HOST, url: `https://${HOST}/api/v1`, model: "made-up/large" });
  expect(gatewayOf({ id: "y", vendor: "codex", env: { CODEX_HOME: join(home, ".codex") } })?.host).toBe(HOST);

  const ctx = setup([login, usual], (_, call) => (call === 0 ? out() : ok()));
  expect(ctx.engine.accounts()[1]).toMatchObject({ gateway: HOST, inPool: false, models: { "": "made-up/large" } });
  const session = ctx.store.createSession({ title: "Work", cwd: dir, vendor: "codex", accountId: "codex-login", model: null, access: "ask" });
  const turn = ctx.engine.send(session.id, "go");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  expect(ctx.ranOn()).toEqual(["codex-login"]);
  ctx.engine.stop(session.id);
  await turn;
});

test("a gateway's account is out of the pool unless config.json puts it in, and any other is in unless it is taken out", () => {
  expect([gateway(), gateway({ failover: true }), LOGINS[0]!, { ...LOGINS[0]!, failover: false }].map(inPool)).toEqual([false, true, true, false]);
});

/* The pool */

test("no session moves to an account that is out of the pool, or waits for it, when its own runs out", async () => {
  const ctx = setup([LOGINS[0]!, gateway(), LOGINS[1]!], (request, call) => (call < 2 ? out((call + 1) * HOUR) : ok()));
  const session = ctx.newSession("claude-a");
  const turn = ctx.engine.send(session.id, "go");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  expect(ctx.ranOn()).toEqual(["claude-a", "claude-b"]);
  expect(ctx.engine.usageWait(session.id)?.account).toBe("Claude A");
  ctx.engine.stop(session.id);
  await turn;
});

test("a session on an account that is out of the pool does not leave it: a login waits for its own reset, and one that is gone asks the user", async () => {
  const kept = { ...LOGINS[0]!, failover: false };
  const waiting = setup([kept, LOGINS[1]!], (_, call) => (call === 0 ? out(100) : ok()));
  const session = waiting.newSession("claude-a");
  await waiting.engine.send(session.id, "go");
  expect(waiting.ranOn()).toEqual(["claude-a", "claude-a"]);
  expect(waiting.store.listMessages(session.id).map(({ text }) => text).join("\n")).toContain("This account is kept out of the pool, so the session does not leave it by itself. This session continues by itself at");

  const gone = setup([kept, LOGINS[1]!], () => ({ outcome: { status: "logged_out", detail: "Not logged in" }, nativeSessionId: null, text: "" }));
  const other = gone.newSession("claude-a");
  const offered: string[][] = [];
  gone.engine.subscribe(other.id, (event) => event.kind === "needs_switch" && offered.push(event.options.map(({ id }) => id)));
  await gone.engine.send(other.id, "go");
  expect(gone.ranOn()).toEqual(["claude-a"]);
  expect(gone.store.requireSession(other.id).accountId).toBe("claude-a");
  expect(gone.engine.activity(other.id)).toBe("waiting_for_model_choice");
  expect(offered).toEqual([["claude-b"]]);
});

test("put in the pool, a gateway's account takes sessions over and passes them on when it refuses them", async () => {
  const refused: TurnResult = { outcome: { status: "error", detail: "No credit left at the gateway for this request (402).", gateway: "refused" }, nativeSessionId: "native", text: "" };
  const ctx = setup([LOGINS[0]!, gateway({ failover: true }), LOGINS[1]!], (request) => (request.account.id === "claude-a" ? out() : request.account.id === "router" ? refused : ok()));
  const session = ctx.newSession("claude-a", { access: "auto", model: "fable" });
  await ctx.engine.send(session.id, "go");
  expect(ctx.ranOn()).toEqual(["claude-a", "router", "claude-b"]);
  expect(ctx.lastNote(session.id)).toBe("Router: No credit left at the gateway for this request (402). Continuing on Claude B.");
  expect(ctx.engine.accounts().find(({ id }) => id === "router")).toMatchObject({ availability: "ok", limitedUntil: null });
  // Fable is not among the models the gateway's account maps, and it has no Auto. Nothing loosens again on the way back.
  expect(ctx.calls.map((call) => [call.model, call.access])).toEqual([["fable", "auto"], ["opus", "ask"], ["opus", "ask"]]);
});

test("with every login out, the user is offered the gateway's account, and moves the session there and back by hand", async () => {
  const ctx = setup([LOGINS[0]!, gateway()], (request) => (request.account.id === "claude-a" ? { outcome: { status: "logged_out", detail: "Not logged in" }, nativeSessionId: null, text: "" } : ok()));
  const session = ctx.newSession("claude-a", { model: "fable" });
  const offered: string[] = [];
  ctx.engine.subscribe(session.id, (event) => event.kind === "needs_switch" && offered.push(...event.options.map(({ id }) => id)));
  await ctx.engine.send(session.id, "go");
  expect(offered).toEqual(["router"]);
  await ctx.engine.switchTo(session.id, "claude", "router");
  expect(ctx.store.requireSession(session.id)).toMatchObject({ accountId: "router", model: "opus" });
  expect(ctx.lastNote(session.id)).toBe("Switched from Claude A to Router. It runs made-up/large there.");

  ctx.engine.changeSettings(session.id, { model: "made-up/other" });
  await ctx.engine.switchTo(session.id, "claude", "claude-a");
  expect(ctx.store.requireSession(session.id)).toMatchObject({ accountId: "claude-a", model: "fable" });
});

test("KerfL picks no account from outside the pool: not for a new session, a sub-session on another vendor, a reviewer or a move to a vendor", async () => {
  const ctx = setup([gateway(), codexGateway(), LOGINS[0]!]);
  expect(ctx.engine.newSession({ cwd: dir })?.accountId).toBe("claude-a");
  expect(ctx.engine.newSession({ cwd: dir, vendor: "claude" })?.accountId).toBe("claude-a");
  expect(ctx.engine.newSession({ cwd: dir, accountId: "router" })?.accountId).toBe("router");
  expect(ctx.engine.newSession({ cwd: dir, accountId: "nobody" })).toBeNull();

  const lead = ctx.newSession("claude-a");
  await expect(ctx.engine.startChild(lead.id, { title: "T", prompt: "go", vendor: "codex" })).rejects.toThrow("Codex Router is one that only the user puts a session on");
  await expect(ctx.engine.switchTo(lead.id, "codex")).rejects.toThrow("No usable codex account.");

  const reviewed = await ctx.engine.startChild(lead.id, { title: "T", prompt: "go", review: { vendor: "codex" } });
  await until(() => !ctx.engine.isRunning(reviewed.id));
  expect(ctx.store.requireSession(reviewed.id).review).toMatchObject({ state: "failed", failure: "there is no codex account here that KerfL may choose by itself" });
  expect(ctx.ranOn()).not.toContain("codex-router");
});

/** A Codex account on a gateway, set in a folder of its own. */
function codexGateway(more: Partial<Account> = {}): Account {
  const home = mkdtempSync(join(dir, "codex-"));
  writeFileSync(join(home, "config.toml"), CODEX_CONFIG);
  return { id: "codex-router", vendor: "codex", label: "Codex Router", configDir: home, ...more };
}

test("a session that names no account starts on a login, wherever a gateway stands in the list and whatever the pool holds", () => {
  const kept = LOGINS.map((account) => ({ ...account, failover: false }));
  for (const failover of [undefined, true]) {
    const gateways = [gateway({ failover }), codexGateway({ failover })];
    for (const logins of [LOGINS, kept]) {
      const { engine } = setup([...gateways, ...logins]);
      expect([undefined, "claude" as const, "codex" as const].map((vendor) => engine.newSession({ cwd: dir, vendor })?.accountId)).toEqual(["claude-a", "claude-a", "codex-a"]);
    }
    expect(setup([...gateways, kept[0]!, LOGINS[1]!]).engine.newSession({ cwd: dir })?.accountId).toBe("claude-b");
  }
});

test("with a vendor's accounts all on a gateway, a new session is refused until the user picks one", () => {
  for (const failover of [undefined, true]) {
    const { engine, store } = setup([gateway({ failover }), LOGINS[2]!]);
    expect(() => engine.newSession({ cwd: dir, vendor: "claude" })).toThrow("Every claude account here goes through a gateway, which is paid by use, so no session starts there by itself. Pick the account to start one.");
    expect(store.listSessions()).toEqual([]);
    expect(engine.newSession({ cwd: dir })?.accountId).toBe("codex-a");
    expect(engine.newSession({ cwd: dir, vendor: "claude", accountId: "router" })?.accountId).toBe("router");
  }
  const only = setup([gateway()]).engine;
  expect(() => only.newSession({ cwd: dir })).toThrow("Every account here goes through a gateway");
  expect(only.newSession({ cwd: dir, vendor: "codex" })).toBeNull();
});

test("the user's own session starts on the model picked for it, and without a pick on the one the account's card names", () => {
  const { engine } = setup([LOGINS[0]!, gateway(), gateway({ id: "plain", env: { ANTHROPIC_BASE_URL: ENV.ANTHROPIC_BASE_URL } }), LOGINS[2]!]);
  expect(engine.accounts().map(({ startsOn }) => startsOn)).toEqual(["fable", "opus", "fable", null]);
  const modelOf = (model?: string | null) => engine.newSession({ cwd: dir, accountId: "router", model })!.model;
  expect([modelOf(), modelOf("haiku"), modelOf("someone/other-model"), modelOf(null)]).toEqual(["opus", "haiku", "someone/other-model", null]);
});

test("a sub-session or a reviewer on another vendor goes to a login first, and to a gateway only when it is in the pool and no login can work", async () => {
  const accounts = [codexGateway({ failover: true }), LOGINS[0]!, LOGINS[2]!];
  const ctx = setup(accounts);
  const lead = ctx.newSession("claude-a");
  const start = async (from: ReturnType<typeof setup>, parentId: string) => {
    const child = await from.engine.startChild(parentId, { title: "T", prompt: "go", vendor: "codex" });
    const reviewed = await from.engine.startChild(parentId, { title: "T", prompt: "go", review: { vendor: "codex" } });
    await until(() => Boolean(from.store.requireSession(reviewed.id).review?.reviewerId));
    return [child.accountId, from.store.requireSession(from.store.requireSession(reviewed.id).review!.reviewerId!).accountId];
  };
  expect(await start(ctx, lead.id)).toEqual(["codex-a", "codex-a"]);

  const spent = setup(accounts, (request) => (request.account.id === "codex-a" ? out() : ok()));
  await spent.engine.send(spent.newSession("codex-a").id, "go");
  expect(await start(spent, spent.newSession("claude-a").id)).toEqual(["codex-router", "codex-router"]);
});

test("a move to a vendor that names no account goes to a login first, and to a gateway only when it is in the pool and no login can work", async () => {
  const accounts = [gateway({ failover: true }), LOGINS[0]!, codexGateway({ failover: true }), LOGINS[2]!];
  const spent = new Set<string>();
  const ctx = setup(accounts, (request) => (spent.has(request.account.id) ? out() : ok()));
  const move = async (from: string, vendor: "claude" | "codex") => (await ctx.engine.switchTo(ctx.newSession(from).id, vendor)).session.accountId;
  expect([await move("codex-a", "claude"), await move("claude-a", "codex")]).toEqual(["claude-a", "codex-a"]);

  spent.add("claude-a");
  await ctx.engine.send(ctx.newSession("claude-a").id, "go");
  expect(await move("codex-a", "claude")).toBe("router");
});

test("what starts from a session, or is asked beside it, stays on the account the user gave it", async () => {
  const kept = LOGINS.map((account) => ({ ...account, failover: false }));
  for (const [accountId, access] of [["claude-a", "auto"], ["router", "ask"]] as const) {
    const ctx = setup([gateway(), codexGateway(), ...kept]);
    const lead = ctx.newSession(accountId, { access });
    await ctx.engine.send(lead.id, "go");
    await ctx.engine.sideQuestion(lead.id, "why?");
    await ctx.engine.startChild(lead.id, { title: "T", prompt: "go", review: {} });
    ctx.engine.handOff(lead.id, "Rest", "go on");
    // The turn, the side question, the sub-session, its reviewer and the copy the task went to.
    await until(() => ctx.calls.length >= 5 && ctx.store.listSessions().every(({ id }) => !ctx.engine.isRunning(id)));
    expect(new Set(ctx.ranOn())).toEqual(new Set([accountId]));
    expect(new Set(ctx.store.listSessions().map((session) => session.accountId))).toEqual(new Set([accountId]));
    expect(new Set(ctx.jobs.map((job) => job.split(" on ")[1]))).toEqual(new Set([accountId]));
  }

  // Codex has no small jobs of its own, and here the pool holds nobody to do them.
  const ctx = setup([gateway(), ...kept]);
  const session = ctx.newSession("codex-a");
  await ctx.engine.send(session.id, "go");
  expect(ctx.jobs).toEqual([]);
  const finishLine = { condition: "done", command: null, maxRounds: 1, rounds: 0, state: "open", missing: null, run: "none" } as const;
  await expect(ctx.engine.startChild(session.id, { title: "T", prompt: "go", finishLine })).rejects.toThrow("No account here can judge done_when.");
});

test("small jobs stay with their session's account when it is out of the pool, and never go to another's that is", async () => {
  const run = async (accountId: string) => {
    const ctx = setup([gateway(), LOGINS[0]!, LOGINS[2]!]);
    const session = ctx.store.createSession({ title: "New session", cwd: dir, vendor: accountId === "codex-a" ? "codex" : "claude", accountId, model: null, access: "ask" });
    await ctx.engine.send(session.id, "go");
    await until(() => ctx.jobs.length === 2);
    return ctx.jobs;
  };
  expect(await run("router")).toEqual(["title on router", "suggestion on router"]);
  expect(await run("claude-a")).toEqual(["title on claude-a", "suggestion on claude-a"]);
  // Codex has no such jobs of its own, so they go to the pool.
  expect(await run("codex-a")).toEqual(["title on claude-a", "suggestion on claude-a"]);

  const lead = setup([gateway(), LOGINS[0]!]);
  const parent = lead.newSession("router");
  const child = await lead.engine.startChild(parent.id, { title: "T", prompt: "go", finishLine: { condition: "done", command: null, maxRounds: 1, rounds: 0, state: "open", missing: null, run: "none" } });
  await until(() => lead.store.requireSession(child.id).finishLine?.state !== "open");
  expect(lead.jobs.filter((job) => job.startsWith("verdict"))).toEqual(["verdict on router", "verdict on router"]);
});

test("a gateway's account is asked neither for its usage nor for its login, and what was known of a login under its id is dropped", async () => {
  const store = new Store(":memory:");
  store.setAccountState({ accountId: "router", limitedUntil: Date.now() + HOUR, loggedOut: true, usage: null });
  const asked: string[] = [];
  const claude: Driver = { vendor: "claude", runTurn: async () => ok(), checkUsage: async ({ id }) => ({ outcome: { status: "ok" }, usage: asked.push(`usage ${id}`) ? null : null }) };
  const identify = async ({ id }: Account) => ({ email: asked.push(`login ${id}`) ? null : null, plan: null, loggedIn: true });
  const engine = new Engine(store, { port: 0, accounts: [gateway({ label: undefined }), LOGINS[0]!] }, { claude }, { identify });
  await engine.checkUsage();
  expect(asked).toEqual(["login claude-a", "usage claude-a"]);
  expect(engine.accounts()[0]).toMatchObject({ label: HOST, gateway: HOST, availability: "ok", limitedUntil: null, inPool: false, hasAuto: false });
  expect(engine.accounts()[1]).toMatchObject({ gateway: null, inPool: true, hasAuto: true, models: {}, smallModel: null });
});

/* Names */

test("the names of models follow the account's env, for the menu, the start, the small jobs and a lead that asks", async () => {
  expect(realModels(gateway())).toEqual({ opus: "made-up/large", sonnet: "made-up/medium", haiku: "made-up/small", "": "made-up/large" });
  expect(realModels(gateway({ env: { ANTHROPIC_MODEL: "haiku", ANTHROPIC_DEFAULT_HAIKU_MODEL: "made-up/small" } }))).toEqual({ haiku: "made-up/small", "": "made-up/small" });
  expect(realModels(LOGINS[0]!)).toEqual({});
  // Fable is not mapped here, and would run as itself, on the gateway's bill.
  expect(startingModel("claude", false, gateway())?.model).toBe("opus");
  expect(startingModel("claude", false, gateway({ env: { ...ENV, ANTHROPIC_DEFAULT_FABLE_MODEL: "made-up/best" } }))?.model).toBe("fable");
  expect(startingModel("claude", false, gateway({ env: { ANTHROPIC_BASE_URL: ENV.ANTHROPIC_BASE_URL } }))?.model).toBe("fable");
  expect(smallModel(gateway())).toBe("haiku");
  expect(smallModel(gateway({ env: { ANTHROPIC_BASE_URL: ENV.ANTHROPIC_BASE_URL, ANTHROPIC_DEFAULT_OPUS_MODEL: "made-up/large" } }))).toBe("opus");
  expect(smallModel(LOGINS[0]!)).toBe("haiku");

  const ctx = setup([gateway()]);
  expect(ctx.engine.accounts()[0]!.smallModel).toBe("made-up/small");
  const lead = ctx.engine.newSession({ cwd: dir, accountId: "router" })!;
  expect(ctx.engine.realModel(lead)).toBe("made-up/large");
  const start = async (model?: string) => {
    const request = { jsonrpc: "2.0" as const, id: 1, method: "tools/call", params: { name: "start_session", arguments: { title: "T", prompt: "go", model } } };
    return ((await handleMcp(ctx.engine, ctx.store, lead.id, request)) as { result: { content: { text: string }[] } }).result.content[0]!.text;
  };
  expect(JSON.parse(await start("haiku")).model).toBe("made-up/small");
  expect(await start("fable")).toBe("Unknown model for claude: fable. Valid models for claude: opus, sonnet, haiku.");
  expect(ctx.engine.family(lead.id).map(({ model }) => model)).toEqual(["made-up/small"]);
});

test("a login that maps one name to a model of its own still has the others: for the start, a move, the small jobs and a lead that asks", async () => {
  const pinned: Account = { ...LOGINS[1]!, env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "made-up-haiku" } };
  const keyed: Account = { id: "key", vendor: "claude", env: { ANTHROPIC_API_KEY: "made-up", ANTHROPIC_DEFAULT_OPUS_MODEL: "made-up-opus" } };
  expect(realModels(pinned)).toEqual({ haiku: "made-up-haiku" });
  for (const account of [pinned, keyed]) {
    expect(startingModel("claude", false, account)?.model).toBe("fable");
    expect(startingModel("claude", true, account)?.model).toBe("opus");
    expect(smallModel(account)).toBe("haiku");
    expect(checkChoice("claude", { model: "sonnet" }, account)).toMatchObject({ model: "sonnet" });
  }

  const ctx = setup([LOGINS[0]!, pinned], (request) => (request.account.id === "claude-a" ? out() : ok()));
  await ctx.engine.send(ctx.newSession("claude-a", { model: "opus" }).id, "go");
  expect(ctx.calls.map(({ account, model }) => [account.id, model])).toEqual([["claude-a", "opus"], ["claude-b", "opus"]]);
});

/* Trouble */

const API_ERROR = (status: number | null, text: string) => ({ type: "result", subtype: "success", is_error: true, api_error_status: status, result: text, session_id: "native" });
const RETRY = (attempt: number, status: number, error: string) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 500, error_status: status, error, session_id: "native" });
const NO_MODEL = "There's an issue with the selected model (made-up/large). It may not exist or you may not have access to it.";
const NOT_A_MESSAGE = "API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request. Response: content-type json, body is JSON but not a Message, 110 bytes.";
const TEMPORARY = "This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (openrouter.ai).";

/** Runs one turn through the real engine and drivers on a stand-in CLI that prints `says`. */
async function throughCli(account: Account, says: object[], { exit = "1", access = "ask" as Access } = {}) {
  const log = join(dir, `${crypto.randomUUID()}.jsonl`);
  const env = { ...account.env, FAKE_LOG: log, FAKE_SAYS: JSON.stringify(says), FAKE_EXIT: exit };
  const store = new Store(":memory:");
  const accounts = [{ ...account, env }, ...LOGINS];
  const engine = new Engine(store, { port: 0, accounts }, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined }, codex: codexDriver });
  const session = store.createSession({ title: "Work", cwd: dir, vendor: account.vendor, accountId: account.id, model: account.vendor === "claude" ? "opus" : null, access });
  const notices: string[] = [];
  engine.subscribe(session.id, (event) => event.kind === "agent" && event.event.type === "notice" && notices.push(event.event.text));
  const startedAt = Date.now();
  await engine.send(session.id, "go");
  const runs = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string> }) : [];
  const errors = store.listMessages(session.id).filter(({ error }) => error);
  return { engine, store, session: store.requireSession(session.id), said: errors.at(-1)?.text ?? null, notices, runs, ms: Date.now() - startedAt };
}

test("Claude Code: each kind of no from a gateway is said plainly, stops the session where it is, and is no usage limit", async () => {
  const kinds: [object[], RegExp][] = [
    [[API_ERROR(402, "API Error: 402 Insufficient credits. Add more using https://openrouter.ai/settings/credits")], /^Router: No credit left at the gateway for this request \(402\)\. It says: "Insufficient credits\. Add more using \S+" Add credit there, then retry\. The session stays on this account\.$/],
    [[API_ERROR(429, "API Error: Request rejected (429) · Rate limit exceeded: free-models-per-day.")], /^Router: The gateway's rate limit is reached \(429\)\. It says: "Rate limit exceeded: free-models-per-day\." This is no plan limit, .* The session stays on this account\.$/],
    // Worded like a plan limit of Claude's.
    [[API_ERROR(429, "API Error: Request rejected (429) · Rate limit reached: new accounts are limited.")], /rate limit is reached \(429\).*no plan limit/],
    [[API_ERROR(404, NO_MODEL)], /^Router: The gateway cannot run made-up\/large \(404\)\. Either it has no model of that name, or none of the providers you allow there serves it with tool calls, .*supported_parameters=tools$/],
    [[API_ERROR(400, "API Error: 400 made-up/large is not a valid model ID")], /cannot run made-up\/large \(400\).*It says: "made-up\/large is not a valid model ID"/],
    [[API_ERROR(400, "API Error: 400 This endpoint's maximum context length is 1000 tokens.")], /^Router: The gateway refused the request \(400\)\. It says: "This endpoint's maximum context length is 1000 tokens\."$/],
    // Claude Code files this under a login that is gone.
    [[API_ERROR(403, "API Error: 403 Key limit exceeded (daily limit). Manage it using https://openrouter.ai/settings/keys")], /does not let this account's key do this \(403\)\. It says: "Key limit exceeded .*The session stays on this account\.$/],
    [[API_ERROR(401, "Failed to authenticate. API Error: 401 User not found.")], /does not accept this account's key \(401\)\. It says: "User not found\."/],
    [[API_ERROR(502, `API Error: 502 Provider connection error. ${TEMPORARY}`)], /^Router: The gateway, or the company that runs made-up\/large for it, failed \(502\)\. It says: "Provider connection error\." The request was tried several times\./],
    [[API_ERROR(null, NOT_A_MESSAGE)], /^Router: The gateway sent an answer that could not be read\. It may have failed/],
    [[API_ERROR(null, "Not logged in · Please run /login")], /^Router: Claude Code found no key for the gateway\. Give the account ANTHROPIC_AUTH_TOKEN/],
  ];
  const ends = await Promise.all(kinds.map(([says]) => throughCli(gateway(), says)));
  for (const [index, [, wanted]] of kinds.entries()) {
    const { engine, session, said, runs } = ends[index]!;
    expect(said).toMatch(wanted);
    expect(runs).toHaveLength(1);
    expect(session.accountId).toBe("router");
    expect(engine.activity(session.id)).toBe("failed");
    expect(engine.usageWait(session.id)).toBeNull();
    expect(engine.accounts()[0]).toMatchObject({ availability: "ok", limitedUntil: null });
  }
});

test("Claude Code: a key the gateway does not know ends the turn after a few seconds, not after the 3 minutes Claude Code tries", async () => {
  const { said, ms } = await throughCli(gateway(), [1, 2, 3].map((attempt) => RETRY(attempt, 401, "authentication_failed")), { exit: "stay" });
  expect(said).toBe("Router: The gateway does not accept this account's key (401). Check the key that config.json gives or names for it. The session stays on this account.");
  expect(ms).toBeLessThan(5000);
});

test("Claude Code: while it asks a busy gateway again, the user is told once, and it gives up after half an hour", async () => {
  const says = [...[4, 5, 6].map((attempt) => RETRY(attempt, 429, "rate_limit")), API_ERROR(429, "API Error: Request rejected (429) · slow down")];
  const { notices, runs } = await throughCli(gateway(), says);
  expect(notices).toEqual(["The gateway's rate limit is reached (429). This turn keeps trying for up to 30 minutes."]);
  expect(runs[0]!.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS).toBe(String(30 * 60 * 1000));
  const down = await throughCli(gateway(), [RETRY(5, 503, "overloaded"), API_ERROR(503, `API Error: 503 No available model provider. ${TEMPORARY}`)]);
  expect(down.notices).toEqual(["The gateway, or the company behind it, is failing (503). This turn keeps trying for up to 30 minutes."]);
});

test("Claude Code: the same words on a login still mean what they did there", async () => {
  const login: Account = { ...LOGINS[0]!, id: "login", label: "Login", env: {} };
  const { engine, session, runs } = await throughCli(login, [API_ERROR(429, "Claude usage limit reached.")]);
  expect(engine.accounts()[0]!.availability).toBe("limited");
  expect(runs[0]!.env).not.toHaveProperty("CLAUDE_ENV_FILE");
  expect(runs[0]!.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS).toBe(String(6 * HOUR));
  expect(session.accountId).toBe("claude-a");
});

/* Access */

test("Auto falls back to Ask first wherever a session could get it on a gateway's account, with a note that says why", async () => {
  expect([gateway(), gateway({ failover: true }), ...LOGINS].map(hasAuto)).toEqual([false, false, true, true, true]);
  const ctx = setup([LOGINS[0]!, gateway()]);
  const why = "Auto is not available on Router: it needs a Claude model to judge each step, and behind a gateway that is not certain. This session asks first instead.";

  const fresh = ctx.engine.newSession({ cwd: dir, accountId: "router" })!;
  expect([fresh.access, ctx.lastNote(fresh.id)]).toEqual(["ask", why]);
  expect(ctx.engine.changeSettings(fresh.id, { access: "auto" }).access).toBe("ask");
  for (const access of ["read", "plan", "ask", "edit", "full"] as const) expect(ctx.engine.changeSettings(fresh.id, { access }).access).toBe(access);

  const moved = ctx.newSession("claude-a", { access: "auto" });
  expect((await ctx.engine.switchTo(moved.id, "claude", "router")).session.access).toBe("ask");
  expect((await ctx.engine.switchTo(moved.id, "claude", "claude-a")).session.access).toBe("ask");

  // As when config.json was changed under a session that had it.
  const old = ctx.newSession("router", { access: "auto" });
  await ctx.engine.send(old.id, "go");
  expect(ctx.calls.at(-1)!.access).toBe("ask");
  const kept = ctx.engine.newSession({ cwd: dir, accountId: "claude-a" })!;
  expect([kept.access, ctx.lastNote(kept.id)]).toEqual(["auto", undefined]);
});

test("an approved plan goes on to Ask first on a gateway's account, where it goes on to Auto on a login", async () => {
  const after = async (accountId: string) => {
    let done = () => {};
    const ctx = setup([LOGINS[0]!, gateway()]);
    const session = ctx.newSession(accountId, { access: "plan" });
    const engine = new Engine(ctx.store, { port: 0, accounts: [LOGINS[0]!, gateway()] }, {
      claude: { vendor: "claude", runTurn: () => new Promise((resolve) => (done = () => resolve(ok()))) },
    });
    const turn = engine.send(session.id, "plan it");
    const asked = engine.requestApproval(session.id, "ExitPlanMode", { plan: "1. Do it" });
    engine.resolveApproval(session.id, engine.pendingApprovals(session.id)[0]!.id, "allow");
    expect((await asked).behavior).toBe("allow");
    done();
    await turn;
    return ctx.store.requireSession(session.id).access;
  };
  expect(await after("router")).toBe("ask");
  expect(await after("claude-a")).toBe("auto");
});

test("a reviewer on a gateway's account only reads, since nobody is there to answer what it would ask", async () => {
  const ctx = setup([gateway()], () => ok('{"findings": []}'));
  const lead = ctx.newSession("router", { access: "full" });
  const child = await ctx.engine.startChild(lead.id, { title: "T", prompt: "go", review: { vendor: null } });
  await until(() => ctx.calls.some((call) => call.reviewedFolders));
  expect(ctx.calls.find((call) => call.reviewedFolders)!.access).toBe("read");
  await until(() => !ctx.engine.isRunning(child.id));
});

test("Claude Code is told to leave auto mode off on a gateway's account, so that plan mode does not use its judge either", async () => {
  const turn = async (access: Access) => (await throughCli(gateway(), [{ type: "result", subtype: "success", is_error: false, result: "" }], { exit: "0", access })).runs[0]!;
  const settings = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]!);
  for (const [access, mode] of [["auto", "manual"], ["plan", "plan"], ["edit", "acceptEdits"]] as const) {
    const { args } = await turn(access);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe(mode);
    expect(settings(args)).toMatchObject({ disableAutoMode: "disable" });
    expect(settings(args)).not.toHaveProperty("autoMode");
  }

  const engine = new Engine(new Store(":memory:"), { port: 0, accounts: [gateway(), LOGINS[0]!] }, { claude: claudeDriver });
  const terminal = (accountId: string) => engine.openTerminal(engine.newSession({ cwd: dir, accountId, access: "plan" })!.id);
  expect(settings(terminal("router").cmd)).toEqual({ disableAutoMode: "disable" });
  expect(terminal("claude-a").cmd).not.toContain("--settings");
});

test("the gateway's key is left out of the environment of the agent's own commands", async () => {
  const { runs } = await throughCli(gateway(), [{ type: "result", subtype: "success", is_error: false, result: "" }], { exit: "0" });
  const { env } = runs[0]!;
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe("made-up");
  // Claude Code runs this file before each command of its agent.
  const left = Bun.spawnSync(["/bin/sh", "-c", `. "${env.CLAUDE_ENV_FILE}"; env`], { env }).stdout.toString();
  expect(left).toContain("ANTHROPIC_BASE_URL=");
  expect(left).not.toContain("ANTHROPIC_AUTH_TOKEN");
});

/* Codex */

const CODEX_CONFIG = `model_provider = "openrouter"
model = "made-up/large"

[model_providers.openrouter]
name = "OpenRouter"
base_url = "https://${HOST}/api/v1"

[model_providers.openrouter.auth]
command = "sh"
args = ["-c", "echo $OPENROUTER_API_KEY"]
`;

test("Codex: a folder of its own with a gateway in its config.toml is passed on unchanged, and its trouble is said as plainly", async () => {
  const home = join(dir, "codex-router");
  mkdirSync(home);
  writeFileSync(join(home, "config.toml"), CODEX_CONFIG);
  const account: Account = { id: "codex-router", vendor: "codex", label: "Codex Router", configDir: home, env: { OPENROUTER_API_KEY: "made-up" } };
  const failed = (message: string) => [{ type: "thread.started", thread_id: "thread-1" }, { type: "turn.failed", error: { message } }];
  const at = `, url: https://${HOST}/api/v1/responses`;

  const fine = await throughCli(account, [{ type: "thread.started", thread_id: "thread-1" }, { type: "turn.completed" }], { exit: "0", access: "auto" });
  expect(fine.said).toBeNull();
  expect(fine.session.access).toBe("auto");
  expect(fine.runs[0]!.env).toMatchObject({ CODEX_HOME: home, OPENROUTER_API_KEY: "made-up" });
  expect(fine.runs[0]!.args.join(" ")).not.toMatch(/model_provider|(^| )-m /);
  expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(CODEX_CONFIG);
  expect(fine.engine.accounts()[0]).toMatchObject({ gateway: HOST, inPool: false, models: { "": "made-up/large" }, smallModel: null });

  const kinds: [string, RegExp][] = [
    [`unexpected status 402 Payment Required: Insufficient credits. Add more using https://openrouter.ai/settings/credits${at}`, /^Codex Router: No credit left .*\(402\)\. It says: "Insufficient credits\. Add more using https:\/\/openrouter\.ai\/settings\/credits" Add credit there, then retry\. The session stays/],
    ["exceeded retry limit, last status: 429 Too Many Requests", /rate limit is reached \(429\)\. This is no plan limit/],
    [`unexpected status 404 Not Found: No endpoints found for made-up/large.${at}`, /cannot run made-up\/large \(404\)/],
    [`unexpected status 401 Unauthorized: User not found.${at}`, /does not accept this account's key \(401\)\. It says: "User not found\."/],
  ];
  const ends = await Promise.all(kinds.map(([message]) => throughCli(account, failed(message))));
  for (const [index, [, wanted]] of kinds.entries()) {
    expect(ends[index]!.said).toMatch(wanted);
    expect(ends[index]!.session.accountId).toBe("codex-router");
    expect(ends[index]!.engine.accounts()[0]!.availability).toBe("ok");
  }
});
