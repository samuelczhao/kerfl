import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldUp, LONG_WAIT_MS, type CardRecord } from "../src/server/cards.ts";
import { readApprovalWaitMinutes, type Config } from "../src/server/config.ts";
import { Engine, type EngineOptions, KERFL_ASK_CHARS } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import type { Access, Driver, TurnRequest, TurnResult } from "../src/server/types.ts";
import { stopEngines } from "./stop-engines.ts";

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude", label: "Claude A" }] };

const folder = mkdtempSync(join(tmpdir(), "kerfl-cards-"));
const engines: Engine[] = [];
afterAll(async () => {
  await stopEngines(engines);
  rmSync(folder, { recursive: true, force: true });
});
let databases = 0;
const newDatabase = () => join(folder, `kerfl-${++databases}.sqlite`);

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

/** A session at work whose agent does nothing by itself, so that a test can ask for it. `finish` ends its turn. */
async function atWork(path = ":memory:", access: Access = "ask", options: EngineOptions = {}) {
  const store = new Store(path);
  const { promise, resolve } = Promise.withResolvers<TurnResult>();
  let request: TurnRequest | null = null;
  const stopped: TurnResult = { outcome: { status: "stopped" }, nativeSessionId: "native", text: "" };
  const claude: Driver = {
    vendor: "claude",
    runTurn: (asked) => {
      request = asked;
      asked.signal.addEventListener("abort", () => resolve(stopped));
      return promise;
    },
  };
  const engine = new Engine(store, config, { claude }, options);
  engines.push(engine);
  const session = store.createSession({ title: "Release", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access });
  void engine.send(session.id, "ship it");
  await until(() => request !== null);
  const finish = () => resolve({ outcome: { status: "ok" }, nativeSessionId: "native", text: "Done." });
  const waiting = () => engine.pendingApprovals(session.id)[0]!.id;
  return { store, engine, id: session.id, finish, waiting, cards: () => store.cardsSince(0) };
}

test("a card is on record from the moment it is asked, with the agent's own id of the call and how it ended", async () => {
  const { store, engine, id, waiting, cards } = await atWork();
  const before = Date.now();
  const params = { name: "approve", arguments: { tool_name: "Bash", input: { command: "make deploy" }, tool_use_id: "toolu_1" } };
  const answer = handleMcp(engine, store, id, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  await until(() => cards().length === 1);
  const open = { id: waiting(), sessionId: id, title: "Release", tool: "Bash", summary: "make deploy", toolUseId: "toolu_1" };
  expect(cards()[0]).toMatchObject({ ...open, endedAt: null, ending: null });
  expect(cards()[0]!.askedAt).toBeGreaterThanOrEqual(before);

  engine.resolveApproval(id, waiting(), "allow");
  await answer;
  expect(cards()).toEqual([{ ...open, askedAt: expect.any(Number), endedAt: expect.any(Number), ending: "allowed" }]);
  expect(cards()[0]!.endedAt).toBeGreaterThanOrEqual(cards()[0]!.askedAt);
});

test("each answer of the user is told apart, for steps, questions and requests to use apps alike", async () => {
  const { engine, id, waiting, cards } = await atWork();
  void engine.requestApproval(id, "Edit", { file_path: "a.ts" });
  engine.resolveApproval(id, waiting(), "allow_always");
  void engine.requestApproval(id, "Bash", { command: "ls" });
  engine.resolveApproval(id, waiting(), "allow_always");
  void engine.requestApproval(id, "Bash", { command: "rm -r build" });
  engine.resolveApproval(id, waiting(), "deny");
  void engine.requestApproval(id, "AskUserQuestion", { questions: [{ question: "Which colour?", options: [] }] });
  engine.resolveApproval(id, waiting(), "allow", { answers: { "Which colour?": "Green" } });
  void engine.requestApproval(id, "Computer use", {}, undefined, { ask: { detail: "Notes: full control", allowLabel: "Allow", alwaysLabel: "Always" } });
  engine.resolveApproval(id, waiting(), "allow_always");

  expect(cards().map(({ tool, summary, ending }) => [tool, summary, ending])).toEqual([
    ["Edit", "a.ts", "always_allowed"],
    // A shell cannot be allowed for good, so that click allows this one command.
    ["Bash", "ls", "allowed"],
    ["Bash", "rm -r build", "refused"],
    ["AskUserQuestion", "Which colour?", "allowed"],
    ["Computer use", "Notes: full control", "always_allowed"],
  ]);
});

test("the longest question about apps is shown whole", async () => {
  const { engine, id } = await atWork();
  const detail = `${"x".repeat(KERFL_ASK_CHARS - 5)} end`;
  void engine.requestApproval(id, "Computer use", {}, undefined, { ask: { detail, allowLabel: "Allow" } });
  expect(engine.pendingApprovals(id)[0]!.detail).toBe(detail);
});

test("a request to use apps that cannot be allowed for good offers no such choice, and that answer allows it this once", async () => {
  const { engine, id, waiting, cards } = await atWork();
  const answer = engine.requestApproval(id, "Computer use", {}, undefined, { ask: { detail: "Tool: full control", allowLabel: "Allow" } });
  expect(engine.pendingApprovals(id)[0]).toMatchObject({ canAlwaysAllow: false, allowLabel: "Allow" });
  engine.resolveApproval(id, waiting(), "allow_always");
  expect(await answer).toEqual({ behavior: "allow" });
  expect(cards()[0]!.ending).toBe("allowed");
});

test("what never reached the user leaves no card", async () => {
  const { store, engine, id, waiting, cards } = await atWork();
  void engine.requestApproval(id, "Edit", { file_path: "a.ts" });
  engine.resolveApproval(id, waiting(), "allow_always");
  await engine.requestApproval(id, "Edit", { file_path: "b.ts" });
  store.updateSession(id, { access: "full" });
  await engine.requestApproval(id, "Bash", { command: "ls" });
  store.updateSession(id, { access: "read" });
  await engine.requestApproval(id, "Bash", { command: "ls" });
  expect(cards().map((card) => card.summary)).toEqual(["a.ts"]);
});

test("a card nobody answered says whether the session was stopped or the agent no longer waited", async () => {
  const stopped = await atWork();
  void stopped.engine.requestApproval(stopped.id, "Bash", { command: "make" });
  stopped.engine.stop(stopped.id);
  await until(() => !stopped.engine.isRunning(stopped.id));
  expect(stopped.cards()[0]!.ending).toBe("stopped");

  // Claude Code goes away as its turn is stopped, which closes its request before the turn is over.
  const closed = await atWork();
  const connection = new AbortController();
  void closed.engine.requestApproval(closed.id, "Bash", { command: "make" }, connection.signal);
  closed.engine.stop(closed.id);
  connection.abort();
  expect(closed.cards()[0]!.ending).toBe("stopped");

  const dropped = await atWork();
  const request = new AbortController();
  void dropped.engine.requestApproval(dropped.id, "Bash", { command: "make" }, request.signal);
  request.abort();
  void dropped.engine.requestApproval(dropped.id, "Bash", { command: "make test" });
  dropped.finish();
  await until(() => !dropped.engine.isRunning(dropped.id));
  expect(dropped.cards().map((card) => card.ending)).toEqual(["withdrawn", "withdrawn"]);
});

test("a card that waited when KerfL stopped is cut off once it is back, and one that was answered stays as it was", async () => {
  const path = newDatabase();
  const { engine, id, waiting } = await atWork(path);
  void engine.requestApproval(id, "Bash", { command: "ls" });
  engine.resolveApproval(id, waiting(), "allow");
  void engine.requestApproval(id, "Bash", { command: "make deploy" });

  const store = new Store(path);
  expect(store.cardsSince(0).map((card) => card.ending)).toEqual(["allowed", null]);
  new Engine(store, config, {}).recoverAfterRestart();
  expect(store.cardsSince(0).map((card) => card.ending)).toEqual(["allowed", "cut_off"]);
  expect(store.cardsSince(0)[1]!.endedAt).not.toBeNull();
});

test("a tool that was always allowed is still allowed after a restart, in that session only and no other tool with it", async () => {
  const path = newDatabase();
  const before = await atWork(path);
  void before.engine.requestApproval(before.id, "Edit", { file_path: "a.ts" });
  before.engine.resolveApproval(before.id, before.waiting(), "allow_always");
  void before.engine.requestApproval(before.id, "Bash", { command: "ls" });
  before.engine.resolveApproval(before.id, before.waiting(), "allow_always");
  expect(before.store.alwaysAllowedTools(before.id)).toEqual(["Edit"]);

  const after = await atWork(path);
  after.store.updateSession(before.id, { access: "ask" });
  void after.engine.send(before.id, "go on");
  await until(() => after.engine.isRunning(before.id));
  expect(await after.engine.requestApproval(before.id, "Edit", { file_path: "b.ts" })).toEqual({ behavior: "allow" });
  for (const tool of ["Write", "Bash", "ExitPlanMode"]) void after.engine.requestApproval(before.id, tool, {});
  expect(after.engine.pendingApprovals(before.id).map((request) => request.tool)).toEqual(["Write", "Bash", "ExitPlanMode"]);
  void after.engine.requestApproval(after.id, "Edit", { file_path: "c.ts" });
  expect(after.engine.pendingApprovals(after.id)).toHaveLength(1);
  expect(after.store.alwaysAllowedTools(after.engine.fork(before.id).id)).toEqual([]);

  after.store.updateSession(before.id, { access: "read" });
  expect(await after.engine.requestApproval(before.id, "Edit", { file_path: "d.ts" })).toMatchObject({ behavior: "deny" });
});

test("an Always allow that is taken back has the tool ask again, and open pages hear of both", async () => {
  const { store, engine, id, waiting } = await atWork();
  const told: string[][] = [];
  engine.subscribe(id, (event) => event.kind === "always_allowed" && told.push(event.tools));
  for (const tool of ["Edit", "Write"]) {
    void engine.requestApproval(id, tool, { file_path: "a.ts" });
    engine.resolveApproval(id, waiting(), "allow_always");
  }
  engine.askAgainFor(id, "Edit");
  expect(told).toEqual([["Edit"], ["Edit", "Write"], ["Write"]]);
  expect(store.alwaysAllowedTools(id)).toEqual(["Write"]);

  void engine.requestApproval(id, "Edit", { file_path: "a.ts" });
  expect(engine.pendingApprovals(id).map((request) => request.tool)).toEqual(["Edit"]);
  expect(await engine.requestApproval(id, "Write", { file_path: "a.ts" })).toEqual({ behavior: "allow" });
});

test("reading from a time on gives the cards that waited at some time since, and deleting a session takes its cards along", async () => {
  const { store, engine, id, waiting, finish, cards } = await atWork();
  for (const command of ["one", "two"]) {
    void engine.requestApproval(id, "Bash", { command });
    engine.resolveApproval(id, waiting(), "allow");
  }
  void engine.requestApproval(id, "Bash", { command: "three" });
  store["db"].run("UPDATE cards SET asked_at = 1000, ended_at = 2000 WHERE summary = 'one'");
  store["db"].run("UPDATE cards SET asked_at = 1000, ended_at = 9000 WHERE summary = 'two'");
  store["db"].run("UPDATE cards SET asked_at = 1500 WHERE summary = 'three'");
  expect(store.cardsSince(5000).map((card) => card.summary)).toEqual(["two", "three"]);

  finish();
  await until(() => !engine.isRunning(id));
  await engine.deleteSession(id);
  expect(cards()).toEqual([]);
});

/** Lets `minutes` go by from now, with KerfL looking after its sessions every half minute, as it does while the Mac is awake. */
function pass(engine: Engine, minutes: number): void {
  const start = Date.now();
  for (let step = 1; step <= minutes * 2; step++) engine.lookAfterSessions(start + step * 30_000);
}

test("without a limit a card waits for as long as it takes", async () => {
  const { engine, id, cards } = await atWork();
  void engine.requestApproval(id, "Bash", { command: "make" });
  pass(engine, 3 * 24 * 60);
  expect(cards()[0]!.ending).toBeNull();
  expect(engine.pendingApprovals(id)).toHaveLength(1);
});

test("with a limit, a step nobody answered in time is refused, and the agent told to go on with the rest", async () => {
  const { engine, id, cards } = await atWork(":memory:", "ask", { approvalWaitMinutes: 30 });
  const answer = engine.requestApproval(id, "Bash", { command: "make" });
  pass(engine, 29);
  expect(cards()[0]!.ending).toBeNull();
  engine.lookAfterSessions(Date.now() + 29.5 * 60_000);
  engine.lookAfterSessions(Date.now() + 30.1 * 60_000);
  expect(await answer).toEqual({
    behavior: "deny",
    message:
      "Not allowed for now: nobody answered in 30 minutes. Don't try to get this done another way. " +
      "Carry on with the rest and say in your report what you skipped.",
  });
  expect(cards()[0]!.ending).toBe("ran_out");
  expect(engine.pendingApprovals(id)).toEqual([]);
  expect(engine.isRunning(id)).toBe(true);
});

test("questions, plans and requests to use apps have no limit", async () => {
  const { engine, id, cards } = await atWork(":memory:", "ask", { approvalWaitMinutes: 1 });
  void engine.requestApproval(id, "AskUserQuestion", { questions: [{ question: "Which colour?", options: [] }] });
  void engine.requestApproval(id, "ExitPlanMode", { plan: "Build it." });
  void engine.requestApproval(id, "Computer use", {}, undefined, { ask: { detail: "Notes: full control", allowLabel: "Allow", alwaysLabel: "Always" } });
  void engine.requestApproval(id, "Edit", { file_path: "a.ts" });
  pass(engine, 600);
  expect(cards().map((card) => [card.tool, card.ending])).toEqual([["AskUserQuestion", null], ["ExitPlanMode", null], ["Computer use", null], ["Edit", "ran_out"]]);
});

test("time the Mac slept does not count towards the limit, so a card is still there in the morning", async () => {
  const { engine, id, waiting, cards } = await atWork(":memory:", "ask", { approvalWaitMinutes: 30 });
  const answer = engine.requestApproval(id, "Bash", { command: "make" });
  engine.lookAfterSessions(Date.now() + 9 * 60 * 60_000);
  expect(cards()[0]!.ending).toBeNull();
  engine.resolveApproval(id, waiting(), "allow");
  expect(await answer).toMatchObject({ behavior: "allow" });
});

test("config.json sets how long a card waits, which is without a limit unless it says a whole number of minutes", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  expect([undefined, null, 1, 45].map(readApprovalWaitMinutes)).toEqual([null, null, 1, 45]);
  expect(log).not.toHaveBeenCalled();
  expect([0, -3, 2.5, "20", true].map(readApprovalWaitMinutes)).toEqual([null, null, null, null, null]);
  expect(log).toHaveBeenCalledTimes(5);
  expect(log.mock.calls[0]![0]).toContain("approvalWaitMinutes has to be a whole number from 1");
  log.mockRestore();
});

test("a card held a session up when it waited long or nobody answered it, and not while it still waits", () => {
  const card = (ending: CardRecord["ending"], waited: number): CardRecord => ({
    ...{ id: "card", sessionId: "s", title: "Release", tool: "Bash", summary: "make", toolUseId: null },
    ...{ askedAt: 1000, endedAt: ending && 1000 + waited, ending },
  });
  expect(heldUp(card("allowed", LONG_WAIT_MS - 1))).toBe(false);
  expect(heldUp(card("allowed", LONG_WAIT_MS))).toBe(true);
  expect(heldUp(card("refused", 5))).toBe(false);
  for (const ending of ["ran_out", "cut_off", "stopped", "withdrawn"] as const) expect(heldUp(card(ending, 5))).toBe(true);
  expect(heldUp(card(null, 0))).toBe(false);
});
