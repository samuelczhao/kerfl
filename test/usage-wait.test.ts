import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine, type AdoptingDriver, type EngineOptions } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import type { Attachment, Driver, TurnOutcome, TurnRequest, TurnResult } from "../src/server/types.ts";
import { stopEngines } from "./stop-engines.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B", configDir: "/tmp/claude-b" },
    { id: "codex-a", vendor: "codex", label: "Codex A", configDir: "/nowhere/codex-a" },
  ],
};

const folder = mkdtempSync(join(tmpdir(), "kerfl-usage-"));
const realPath = process.env.PATH;
const engines: Engine[] = [];
afterAll(async () => {
  await stopEngines(engines);
  process.env.PATH = realPath;
  rmSync(folder, { recursive: true, force: true });
});
let databases = 0;
const newDatabase = () => join(folder, `kerfl-${++databases}.sqlite`);

const QUICK: NonNullable<EngineOptions["usageWait"]> = { marginMs: 5, stepMs: 1000, retryMs: [20], budgetMs: 24 * 60 * 60 * 1000 };
const HOUR = 60 * 60 * 1000;

const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });
/** Turned away for usage, which is back in `ms`, after saying `text`. */
const out = (ms: number, text = ""): TurnResult => ({ outcome: { status: "limit", resetsAt: (Date.now() + ms) / 1000, detail: "limit" }, nativeSessionId: "native", text });

interface Script {
  claude: (request: TurnRequest, call: number) => TurnResult | Promise<TurnResult>;
  /** What a usage check on an account finds; it has usage unless this says otherwise. */
  check?: (accountId: string, call: number) => TurnOutcome | Promise<TurnOutcome>;
}

function setup(script: Script, usageWait = QUICK, path = ":memory:") {
  const store = new Store(path);
  const calls: TurnRequest[] = [];
  const codexCalls: TurnRequest[] = [];
  const checks: string[] = [];
  const adoptions: string[] = [];
  const claude: AdoptingDriver = {
    vendor: "claude",
    runTurn: async (request) => script.claude(request, calls.push(request) - 1),
    checkUsage: async (account) => {
      const call = checks.push(account.id) - 1;
      return { outcome: (await script.check?.(account.id, call)) ?? { status: "ok" }, usage: null };
    },
    adoptSession: async (_native, from, to) => adoptions.push(`${from.id}->${to.id}`) > 0,
  };
  const codex: Driver = {
    vendor: "codex",
    runTurn: async (request) => {
      codexCalls.push(request);
      return { ...reply("Done on Codex."), nativeSessionId: "codex-native" };
    },
  };
  const engine = new Engine(store, config, { claude, codex }, { usageWait });
  engines.push(engine);
  const newSession = (title = "Night run", parentId: string | null = null) =>
    store.createSession({ title, cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit", parentId });
  const texts = (id: string) =>
    store.listMessages(id).map((message) => `${message.role}: ${message.text.replace(/until \d.*?[AP]M\./g, "until later.").replace(/at (\w{3} )?\d\d:\d\d on/g, "at TIME on")}`);
  return { store, engine, calls, codexCalls, checks, adoptions, newSession, texts };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

const WAITS = "No other claude account has usage left either. This session continues by itself at TIME on";

test("with every account out, the session waits for the soonest reset and carries on there by itself, after one usage check", async () => {
  const ctx = setup({
    claude: (request, call) => (call > 1 ? reply("Finished.") : request.account.id === "claude-a" ? out(HOUR, "Read the logs.") : out(150)),
    check: () => ({ status: "ok" }),
  });
  const session = ctx.newSession();
  const child = ctx.newSession("Audit", session.id);

  const turn = ctx.engine.send(session.id, "fix the build overnight");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  expect(ctx.engine.usageWait(session.id)?.account).toBe("Claude B");
  expect(ctx.engine.workload()).toEqual({ working: 0, waitingOnUser: 0, next: { at: ctx.engine.usageWait(session.id)!.until, what: "usage" } });
  expect(ctx.engine.usageWait(session.id)!.until - Date.now()).toBeLessThan(200);
  expect(ctx.checks).toEqual([]);
  await ctx.engine.send(session.id, "and the docs");
  ctx.engine.sendBetween(child.id, session.id, "the audit is clean");
  await turn;
  await until(() => ctx.calls.length === 5 && !ctx.engine.isRunning(session.id));

  expect(ctx.checks).toEqual(["claude-b"]);
  expect(ctx.calls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b", "claude-b", "claude-b", "claude-b"]);
  expect(ctx.calls[2]!.prompt).toContain("cut off before it finished");
  expect(ctx.calls[2]!.prompt).not.toContain("fix the build");
  expect(ctx.calls[3]!.prompt).toBe("and the docs");
  expect(ctx.calls[4]!.prompt).toContain("the audit is clean");
  expect(ctx.texts(session.id).slice(0, 6)).toEqual([
    "user: fix the build overnight",
    "assistant: Read the logs.",
    "system: Claude A is out of usage until later. Continuing on Claude B.",
    `system: Claude B is out of usage until later. ${WAITS} Claude B.`,
    "system: Claude B has usage again, so this session carries on.",
    "assistant: Finished.",
  ]);
  expect(ctx.engine.activity(session.id)).toBe("idle");
  expect(ctx.engine.usageWait(session.id)).toBeNull();
});

test("the session moves back to the account that resets first, on the same conversation, and sends an untouched request again as it was", async () => {
  const ctx = setup({ claude: (request, call) => (call > 1 ? reply("Done.") : request.account.id === "claude-a" ? out(100) : out(HOUR)) });
  const session = ctx.newSession();

  await ctx.engine.send(session.id, "hello");

  expect(ctx.calls.map((call) => `${call.account.id}: ${call.prompt}`)).toEqual(["claude-a: hello", "claude-b: hello", "claude-a: hello"]);
  expect(ctx.adoptions).toEqual(["claude-a->claude-b", "claude-b->claude-a"]);
  expect(ctx.calls[2]!.nativeSessionId).toBe("native");
  expect(ctx.texts(session.id).at(-2)).toBe("system: Claude A has usage again. Continuing on Claude A.");
});

test("a page opened during the wait is not given what the agent said before it a second time", async () => {
  const ctx = setup({
    claude: (request, call) => {
      if (call > 1) return reply("Finished.");
      if (request.account.id === "claude-b") return out(150);
      request.onEvent({ type: "text", text: "Read the logs." });
      return out(HOUR, "Read the logs.");
    },
  });
  const session = ctx.newSession();

  const turn = ctx.engine.send(session.id, "fix the build overnight");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  expect(ctx.engine.liveEvents(session.id)).toEqual([]);
  expect(ctx.texts(session.id)).toContain("assistant: Read the logs.");
  await turn;
});

test("what waited is handed to the agent that carries on inside its turn, when it can take more", async () => {
  const given: string[] = [];
  const ctx = setup({
    claude: async (request, call) => {
      if (call < 2) return { ...out(80, call === 0 ? "Partway." : ""), lostTasks: call === 0 ? 1 : 0 };
      request.onSteerable?.((text) => given.push(text) > 0);
      request.onSteerable?.(null);
      return reply("Done.");
    },
  });
  const session = ctx.newSession();
  const child = ctx.newSession("Audit", session.id);

  const turn = ctx.engine.send(session.id, "run the night");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  await ctx.engine.send(session.id, "typed while it waited");
  ctx.engine.sendBetween(child.id, session.id, "the audit is clean");
  await turn;

  expect(ctx.calls).toHaveLength(3);
  expect(ctx.calls[2]!.prompt).toContain("1 background task running, which stopped with it");
  expect(given[0]).toBe("typed while it waited");
  expect(given[1]).toContain("the audit is clean");
  expect(ctx.engine.queuedMessages(session.id).map(({ text }) => text)).toEqual([]);
});

test("an account still out at its reset is not given the turn: the session waits for the new time", async () => {
  const ctx = setup({
    claude: (_, call) => (call > 1 ? reply("Done.") : out(60)),
    check: (_, call) => (call === 0 ? out(120).outcome : call === 1 ? { status: "limit", resetsAt: 1, detail: "no reset given" } : { status: "ok" }),
  });
  const session = ctx.newSession();

  await ctx.engine.send(session.id, "hello");

  expect(ctx.calls).toHaveLength(3);
  expect(ctx.checks.length).toBe(3);
  expect(ctx.texts(session.id).filter((text) => text.startsWith("system: Still out of usage. This session continues by itself at TIME on")).length).toBeGreaterThanOrEqual(1);
  expect(ctx.engine.activity(session.id)).toBe("idle");
});

test("after waiting as long as it may, the session gives up and asks for another model", async () => {
  const ctx = setup({ claude: () => out(40), check: () => out(40).outcome }, { ...QUICK, budgetMs: 200 });
  const session = ctx.newSession();

  await ctx.engine.send(session.id, "hello");

  expect(ctx.calls).toHaveLength(2);
  expect(ctx.checks.length).toBeGreaterThan(1);
  expect(ctx.texts(session.id).at(-1)).toMatch(/^system: Claude [AB] is out of usage until later\. No other claude account is available\. Pick another model to continue\.$/);
  expect(ctx.engine.activity(session.id)).toBe("waiting_for_model_choice");
});

test("with every account logged out, or no reset within a day, the user is asked at once as before", async () => {
  const loggedOut = setup({ claude: () => ({ outcome: { status: "logged_out", detail: "Not logged in" }, nativeSessionId: null, text: "" }) });
  const first = loggedOut.newSession();
  await loggedOut.engine.send(first.id, "hello");
  expect(loggedOut.engine.activity(first.id)).toBe("waiting_for_model_choice");
  expect(loggedOut.checks).toEqual([]);

  const farOff = setup({ claude: () => out(30 * HOUR) }, QUICK);
  const second = farOff.newSession();
  await farOff.engine.send(second.id, "hello");
  expect(farOff.engine.activity(second.id)).toBe("waiting_for_model_choice");
});

test("Stop ends the wait, and what was queued stays put until the next message", async () => {
  let limited = true;
  const ctx = setup({ claude: () => (limited ? out(HOUR) : reply("Done.")) });
  const session = ctx.newSession();
  const turn = ctx.engine.send(session.id, "hello");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  await ctx.engine.send(session.id, "one more thing");
  expect(ctx.engine.sendQueuedNow(session.id, 0)).toBe("none");
  expect(ctx.engine.activity(session.id)).toBe("waiting_for_usage");

  ctx.engine.stop(session.id);
  await turn;

  expect(ctx.engine.activity(session.id)).toBe("idle");
  expect(ctx.texts(session.id).at(-1)).toBe("system: Stopped.");
  expect(ctx.engine.queuedMessages(session.id).map(({ text }) => text)).toEqual(["one more thing"]);
  expect(ctx.store.listOpenTurns()).toEqual([]);

  limited = false;
  await ctx.engine.switchTo(session.id, "codex");
  ctx.engine.sendQueuedNow(session.id, 0);
  await until(() => ctx.codexCalls.length === 1 && !ctx.engine.isRunning(session.id));
  expect(ctx.codexCalls[0]!.prompt).toContain("one more thing");
});

test("picking another vendor by hand ends the wait and the turn carries on there, sub-sessions on the same account too", async () => {
  const ctx = setup({
    claude: async (request, call) => {
      if (call > 0) return out(HOUR);
      const turnedAway = { ...out(HOUR, "Partway."), unread: 1 };
      request.onSteerable?.(() => true);
      await ctx.engine.send(session.id, "never read");
      return turnedAway;
    },
  });
  const session = ctx.newSession();
  const turn = ctx.engine.send(session.id, "run the night");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  const child = ctx.newSession("Audit", session.id);
  ctx.store.updateSession(child.id, { accountId: ctx.store.requireSession(session.id).accountId });
  const childTurn = ctx.engine.send(child.id, "audit it");
  await until(() => ctx.engine.activity(child.id) === "waiting_for_usage");

  const { moved } = await ctx.engine.switchTo(session.id, "codex");
  await Promise.all([turn, childTurn]);

  expect(moved.map((member) => member.id)).toEqual([child.id]);
  expect(ctx.codexCalls).toHaveLength(2);
  const lead = ctx.codexCalls.find((call) => call.prompt.includes("cut off before it finished"))!;
  expect(lead.prompt).toContain("User: run the night");
  expect(lead.prompt).toContain("User: never read");
  expect(ctx.codexCalls.find((call) => call !== lead)!.prompt).toContain("audit it");
  expect(ctx.store.requireSession(session.id).vendor).toBe("codex");
  expect(ctx.engine.activity(session.id)).toBe("idle");
});

test("an account that has usage again before its reset ends the wait early", async () => {
  const ctx = setup({ claude: (_, call) => (call < 2 ? out(HOUR) : reply("Done.")), check: (id) => (id === "claude-a" ? { status: "ok" } : out(HOUR).outcome) }, { ...QUICK, stepMs: 5 });
  const session = ctx.newSession();
  const turn = ctx.engine.send(session.id, "hello");
  await until(() => ctx.engine.activity(session.id) === "waiting_for_usage");
  await Bun.sleep(30);
  expect(ctx.checks).toEqual([]);

  await ctx.engine.checkUsage();
  await turn;

  expect(ctx.calls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b", "claude-a"]);
  expect(ctx.texts(session.id).at(-1)).toBe("assistant: Done.");
});

test("a wait survives a restart, twice, and then carries on with the same request, files and place in the work", async () => {
  const path = newDatabase();
  const screenshot: Attachment = { name: "build.png", mediaType: "image/png", path: "/tmp/build.png" };
  const stopped = { claude: () => out(400), check: () => new Promise<TurnOutcome>(() => {}) };
  const before = setup(stopped, QUICK, path);
  const session = before.newSession();
  void before.engine.send(session.id, "fix this", [screenshot]);
  await until(() => before.engine.activity(session.id) === "waiting_for_usage");
  const planned = before.engine.usageWait(session.id);

  const second = setup(stopped, QUICK, path);
  second.engine.recoverAfterRestart();
  expect(second.engine.usageWait(session.id)).toEqual(planned);

  const third = setup({ claude: () => reply("Fixed.") }, QUICK, path);
  third.engine.recoverAfterRestart();
  expect(third.engine.activity(session.id)).toBe("waiting_for_usage");
  expect(third.calls).toHaveLength(0);
  await until(() => !third.engine.isRunning(session.id));

  expect(third.calls.map((call) => [call.prompt, call.attachments])).toEqual([["fix this", [screenshot]]]);
  expect(third.checks).toHaveLength(1);
  const notes = third.texts(session.id).filter((text) => text.includes("continues by itself"));
  expect(notes).toHaveLength(1);
  expect(third.texts(session.id).at(-1)).toBe("assistant: Fixed.");
  expect(third.store.listOpenTurns()).toEqual([]);
});

test("a reset that passed while KerfL was not running is checked and used at start-up", async () => {
  const path = newDatabase();
  // The long step keeps the engine that was stopped from ever looking at its database again.
  const before = setup({ claude: () => out(HOUR, "Partway.") }, { ...QUICK, stepMs: HOUR }, path);
  const session = before.newSession();
  void before.engine.send(session.id, "run the night");
  await until(() => before.engine.activity(session.id) === "waiting_for_usage");
  const saved = before.store.listOpenTurns()[0]!.usageWait!;
  expect(saved).toMatchObject({ producedOutput: true, replies: ["Partway.", "Partway."] });

  const store = new Store(path);
  for (const accountId of ["claude-a", "claude-b"]) store.setAccountState({ accountId, limitedUntil: Date.now() - 1000, loggedOut: false, usage: null });
  const after = setup({ claude: () => reply("Done.") }, QUICK, path);
  after.engine.recoverAfterRestart();
  await until(() => !after.engine.isRunning(session.id));

  expect(after.checks).toHaveLength(1);
  expect(after.calls[0]!.prompt).toContain("cut off before it finished");
});

test("a family waits together: one usage check for all, and each sub-session reports once, when it is done", async () => {
  let limited = true;
  const ctx = setup({
    claude: (request) => (limited ? out(150) : reply(request.prompt.includes("Brief") ? "Audit done." : "Noted.")),
    check: async () => {
      await Bun.sleep(40);
      limited = false;
      return { status: "ok" };
    },
  });
  const lead = ctx.newSession("Lead");
  const children = await Promise.all(["One", "Two"].map((title) => ctx.engine.startChild(lead.id, { title, prompt: "audit" })));
  await until(() => children.every((child) => ctx.engine.activity(child.id) === "waiting_for_usage"));
  const tried = ctx.calls.length;
  expect(ctx.store.listMessages(lead.id).filter((message) => message.role === "note")).toEqual([]);

  await until(() => ctx.texts(lead.id).filter((text) => text.includes("Audit done.")).length === 2 && !ctx.engine.isRunning(lead.id));

  expect(tried).toBeLessThanOrEqual(4);
  expect(ctx.checks).toHaveLength(1);
  const reports = ctx.store.listMessages(lead.id).filter((message) => message.role === "note");
  expect(reports.map((message) => message.text).join("\n").match(/finished a turn/g)).toHaveLength(2);
});

/**
 * A stand-in `claude` that is out of usage on both accounts until the time in FAKE_RESET, with the lines Claude Code
 * prints for a rejection. A usage check is the run without `--input-format`.
 */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
const resetsAt = Number(readFileSync(process.env.FAKE_RESET, "utf8"));
const isCheck = !process.argv.includes("--input-format");
const isOut = Date.now() / 1000 < resetsAt;
let read = "";
for await (const chunk of process.stdin) {
  read += chunk;
  if (!isCheck && read.includes("\\n")) break;
}
const said = isCheck ? "" : JSON.parse(read.split("\\n")[0]).message.content;
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ account: process.env.FAKE_ACCOUNT, isCheck, isOut, said }) + "\\n");
if (isOut) {
  const text = "You've hit your session limit";
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } });
  out({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] }, error: "rate_limit" });
  out({ type: "result", subtype: "success", is_error: true, result: text });
} else {
  out({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Carried on." }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "Carried on." });
}
process.exit(0);
`;

test("the real driver: a session both accounts turned away carries on at the reset", async () => {
  writeFileSync(join(folder, "claude"), FAKE_CLAUDE);
  chmodSync(join(folder, "claude"), 0o755);
  process.env.PATH = `${folder}:${realPath}`;
  const log = join(folder, "log.jsonl");
  const reset = join(folder, "reset");
  writeFileSync(reset, String(Math.ceil(Date.now() / 1000) + 2));
  const account = (id: string) => ({ id, vendor: "claude" as const, label: id, configDir: join(folder, id), env: { FAKE_LOG: log, FAKE_ACCOUNT: id, FAKE_RESET: reset } });
  const store = new Store(":memory:");
  const engine = new Engine(
    store,
    { port: 0, accounts: [account("a"), account("b")] },
    { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined, adoptSession: async () => true } as AdoptingDriver },
    { usageWait: { ...QUICK, marginMs: 100 } },
  );
  const session = store.createSession({ title: "Lead", cwd: folder, vendor: "claude", accountId: "a", model: null, access: "auto" });

  await engine.send(session.id, "watch the release");

  const runs = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { account: string; isCheck: boolean; isOut: boolean; said: string });
  expect(runs.map((run) => `${run.account} ${run.isCheck ? "check" : run.said}${run.isOut ? " (out)" : ""}`)).toEqual([
    "a watch the release (out)",
    "b watch the release (out)",
    "b check",
    "b watch the release",
  ]);
  expect(store.listMessages(session.id).at(-1)?.text).toBe("Carried on.");
}, 15000);
