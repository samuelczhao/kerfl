import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { Engine } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import type { Attachment, Driver, TurnRequest, TurnResult } from "../src/server/types.ts";
import { stopEngines, untilStopped } from "./stop-engines.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B" },
  ],
};

const folder = mkdtempSync(join(tmpdir(), "kerfl-restart-"));
const engines: Engine[] = [];
afterAll(async () => {
  await stopEngines(engines);
  rmSync(folder, { recursive: true, force: true });
});
let databases = 0;
const newDatabase = () => join(folder, `kerfl-${++databases}.sqlite`);

/** A driver whose turns go on until they are stopped, as a turn that was running when KerfL stopped. `during` runs inside each. */
function stuck(during: (request: TurnRequest) => void = () => {}): Driver {
  return {
    vendor: "claude",
    runTurn: (request) => {
      during(request);
      return untilStopped(request);
    },
  };
}

function answering(calls: TurnRequest[], script: (request: TurnRequest) => TurnResult = () => reply("Done.")): Driver {
  return {
    vendor: "claude",
    runTurn: async (request) => {
      calls.push(request);
      return script(request);
    },
  };
}

const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });

/** An engine that is stopped before the databases are removed. */
function newEngine(store: Store, driver: Driver): Engine {
  const engine = new Engine(store, config, { claude: driver });
  engines.push(engine);
  return engine;
}

/** Starts KerfL again over the same database, as a restart does. */
function restart(path: string, driver: Driver): { store: Store; engine: Engine } {
  const store = new Store(path);
  return { store, engine: newEngine(store, driver) };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

async function settle(store: Store, engine: Engine): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    await Bun.sleep(1);
    quiet = store.listSessions().some((session) => engine.isRunning(session.id)) ? 0 : quiet + 1;
  }
}

function newSession(store: Store, title = "Lead", parentId: string | null = null) {
  return store.createSession({ title, cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit", parentId });
}

test("queued messages with their files and messages from other sessions survive a restart, and go out after the cut-off turn carries on", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const lead = newSession(before);
  const child = newSession(before, "Audit", lead.id);
  const first = newEngine(before, stuck());
  void first.send(lead.id, "run the night");
  await until(() => first.isRunning(lead.id));
  const screenshot: Attachment = { name: "build.png", mediaType: "image/png", path: "/tmp/attachments/build.png" };
  await first.send(lead.id, "also check the docs", [screenshot]);
  await first.send(lead.id, "and the tests");
  first.sendBetween(child.id, lead.id, "audit finished");

  const calls: TurnRequest[] = [];
  const after = restart(path, answering(calls));
  expect(after.engine.queuedMessages(lead.id).map(({ text }) => text)).toEqual(["also check the docs", "and the tests"]);
  after.engine.recoverAfterRestart();
  await settle(after.store, after.engine);

  expect(calls).toHaveLength(3);
  expect(calls[0]!.prompt).toContain("cut off before it finished");
  expect(calls[0]!.prompt).toContain("User: run the night");
  expect(calls[1]!.prompt).toBe("also check the docs\n\nand the tests");
  expect(calls[1]!.attachments).toEqual([screenshot]);
  expect(calls[2]!.prompt).toContain('[Message from the sub-session "Audit"]\naudit finished');
  expect(after.store.listMessages(lead.id).map((message) => message.role)).toEqual(["user", "system", "assistant", "user", "assistant", "note", "assistant"]);
  expect(after.store.listMessages(lead.id)[1]!.text).toBe("KerfL restarted while this turn was running, so the turn carries on from where it stopped.");

  const again = restart(path, answering(calls));
  expect(again.engine.queuedMessages(lead.id).map(({ text }) => text)).toEqual([]);
  expect(again.store.waitingLists("inbox").keys()).toEqual([]);
  expect(again.store.listOpenTurns()).toEqual([]);
});

test("a message no agent had read when KerfL stopped is given whole after the restart, and counts as read from then on", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const { id } = newSession(before);
  const holding = (request: TurnRequest) =>
    request.onSteerable?.((_text, _attachments, waiting) => {
      request.onUnread?.([waiting]);
      return true;
    });
  const first = newEngine(before, stuck(holding));
  void first.send(id, "run the night");
  await until(() => first.isRunning(id));
  await Bun.sleep(5);
  const long = `START ${"x".repeat(9000)} END`;
  await first.send(id, long);
  expect(first.unreadSeqs(id)).toEqual([2]);
  for (let part = 0; part < 10; part++) before.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "claude-a", text: "y".repeat(3900) });

  const calls: TurnRequest[] = [];
  const after = restart(path, answering(calls));
  after.engine.recoverAfterRestart();
  await settle(after.store, after.engine);
  expect(calls[0]!.prompt).toContain(`User: ${long}`);
  expect(calls[0]!.prompt).toContain("earlier messages left out");
  expect(after.store.listMessages(id).some(({ unread }) => unread)).toBe(false);
});

test("messages queued by a KerfL that kept their files apart are still sent with them, and files left behind by a removed one are not", () => {
  const path = newDatabase();
  const before = new Store(path);
  const [asked, removed] = [newSession(before), newSession(before)];
  const file = { name: "build.png", mediaType: "image/png", path: "/tmp/attachments/build.png" };
  const db = new Database(path);
  const wait = (id: string, kind: string, items: unknown[]) => db.query("INSERT INTO waiting (session_id, kind, items) VALUES (?, ?, ?)").run(id, kind, JSON.stringify(items));
  wait(asked.id, "queued", ["check the docs", "and this picture"]);
  wait(asked.id, "queued_files", [file]);
  wait(removed.id, "queued_files", [file]);

  for (let starts = 0; starts < 2; starts++) {
    const { engine } = restart(path, answering([]));
    expect(engine.queuedMessages(asked.id)).toEqual([{ text: "check the docs", attachments: [] }, { text: "and this picture", attachments: [file] }] as ReturnType<typeof engine.queuedMessages>);
    expect(engine.queuedMessages(removed.id)).toEqual([]);
  }
  expect(db.query("SELECT kind FROM waiting").all()).toEqual([{ kind: "queued" }]);
});

test("messages that waited for an idle session's turn to end go out at start-up", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const lead = newSession(before);
  before.waitingLists<string>("inbox").set(lead.id, ['[Sub-session "Audit" finished a turn. Its report:]\nAll green.']);

  const calls: TurnRequest[] = [];
  const after = restart(path, answering(calls));
  after.engine.recoverAfterRestart();
  await settle(after.store, after.engine);

  expect(calls).toHaveLength(1);
  expect(calls[0]!.prompt).toContain("All green.");
  expect(after.store.listMessages(lead.id).map((message) => message.role)).toEqual(["note", "assistant"]);
});

test("account limits and logins survive a restart, and a limit whose reset time has passed is dropped", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const session = newSession(before);
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 24 * 3600;
  const first = new Engine(before, config, {
    claude: answering([], (request) =>
      request.account.id === "claude-a"
        ? { outcome: { status: "limit", resetsAt, detail: "limit" }, nativeSessionId: "native", text: "" }
        : { outcome: { status: "logged_out", detail: "Not logged in" }, nativeSessionId: "native", text: "" },
    ),
  });
  await first.send(session.id, "hello");

  const calls: TurnRequest[] = [];
  const after = restart(path, answering(calls));
  expect(after.engine.accounts().map((account) => [account.id, account.availability, account.limitedUntil])).toEqual([
    ["claude-a", "limited", resetsAt * 1000],
    ["claude-b", "logged_out", null],
  ]);
  const fresh = newSession(after.store, "Fresh");
  await after.engine.send(fresh.id, "hello");
  expect(calls).toHaveLength(0);
  expect(after.engine.isWaitingForModelChoice(fresh.id)).toBe(true);

  after.store.setAccountState({ accountId: "claude-a", limitedUntil: Date.now() - 1000, loggedOut: false, usage: null });
  const later = restart(path, answering(calls));
  expect(later.engine.accounts()[0]).toMatchObject({ id: "claude-a", availability: "ok", limitedUntil: null });
  expect(later.store.listAccountStates().find((state) => state.accountId === "claude-a")?.limitedUntil).toBeNull();
});

test("a turn waiting on the user's answer when KerfL restarted is flagged for them, not carried on, and Retry carries it on", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const session = newSession(before);
  let first: Engine;
  first = newEngine(before, stuck((request) => void first.requestApproval(session.id, "Bash", { command: "make deploy" }, request.signal)));
  void first.send(session.id, "ship it");
  await until(() => first.pendingApprovals(session.id).length === 1);

  const calls: TurnRequest[] = [];
  const after = restart(path, answering(calls));
  after.engine.recoverAfterRestart();
  await settle(after.store, after.engine);

  expect(calls).toHaveLength(0);
  expect(after.engine.activity(session.id)).toBe("failed");
  const flaggedAt = after.engine.failedAt(session.id);
  expect(flaggedAt).not.toBeNull();
  expect(after.store.listMessages(session.id).at(-1)).toMatchObject({
    role: "system",
    error: true,
    text: "KerfL restarted while this turn was waiting for your answer, so the turn stopped. Retry or send a message to carry on.",
  });

  const again = restart(path, answering(calls));
  again.engine.recoverAfterRestart();
  expect(again.engine.failedAt(session.id)).toBe(flaggedAt);
  expect(again.store.listMessages(session.id)).toHaveLength(after.store.listMessages(session.id).length);

  await again.engine.retry(session.id);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.prompt).toContain("cut off before it finished");
  expect(again.engine.activity(session.id)).toBe("idle");
  expect(again.store.listOpenTurns()).toEqual([]);
});

test("a turn that a second restart cuts off after it carried on from the first is left for the user", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const session = newSession(before);
  const first = newEngine(before, stuck());
  void first.send(session.id, "run the night");
  await until(() => first.isRunning(session.id));

  const second = restart(path, stuck());
  second.engine.recoverAfterRestart();
  expect(second.engine.isRunning(session.id)).toBe(true);

  const calls: TurnRequest[] = [];
  const third = restart(path, answering(calls));
  third.engine.recoverAfterRestart();

  expect(calls).toHaveLength(0);
  expect(third.engine.activity(session.id)).toBe("failed");
  expect(third.store.listMessages(session.id).at(-1)?.text).toBe(
    "KerfL restarted while this turn was running, after it had already carried on from an earlier restart, so the turn stopped. Retry or send a message to carry on.",
  );
});

test("a sub-session's turn carried on after a restart still reports to its parent", async () => {
  const path = newDatabase();
  const before = new Store(path);
  const lead = newSession(before);
  const first = newEngine(before, stuck());
  const child = await first.startChild(lead.id, { title: "Audit", prompt: "audit the tests" });
  await until(() => first.isRunning(child.id));

  const calls: TurnRequest[] = [];
  const after = restart(path, answering(calls, (request) => reply(request.prompt.includes("cut off") ? "Audit done." : "Noted.")));
  after.engine.recoverAfterRestart();
  await settle(after.store, after.engine);

  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toContain(`Sub-session "Audit" (${child.id}) finished a turn`);
  expect(calls[1]!.prompt).toContain("Audit done.");
});
