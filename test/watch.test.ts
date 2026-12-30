import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine, FOR_USER_HOLD_MS, MAX_WAKE_UPS, QUIET_IN_STEP_NOTICE_MS, QUIET_NOTICE_MS } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { LEAD_GUIDANCE, SUB_GUIDANCE } from "../src/server/roles.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, TurnRequest, TurnResult } from "../src/server/types.ts";
import { stopEngines, untilStopped } from "./stop-engines.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B" },
  ],
};

const folder = mkdtempSync(join(tmpdir(), "kerfl-watch-"));
const realPath = process.env.PATH;
const engines: Engine[] = [];
afterAll(async () => {
  await stopEngines(engines);
  process.env.PATH = realPath;
  rmSync(folder, { recursive: true, force: true });
});
let databases = 0;
const newDatabase = () => join(folder, `kerfl-${++databases}.sqlite`);

const MINUTE = 60_000;
const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });
const failure = (detail: string): TurnResult => ({ outcome: { status: "error", detail }, nativeSessionId: "native", text: "" });

/** An engine with a lead and one sub-session, whose agents answer by `script`. */
function setup(script: (request: TurnRequest) => TurnResult | Promise<TurnResult>, path = ":memory:") {
  const store = new Store(path);
  const calls: TurnRequest[] = [];
  const claude: Driver = { vendor: "claude", runTurn: async (request) => (calls.push(request), script(request)) };
  const engine = new Engine(store, config, { claude });
  engines.push(engine);
  const newSession = (title: string, parentId: string | null = null) =>
    store.createSession({ title, cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: "opus", effort: "high", access: "ask", parentId });
  /** What reached a session from other sessions and from KerfL, oldest first. */
  const notes = (id: string) => store.listMessages(id).filter((message) => message.role === "note").map((message) => message.text);
  let now = Date.now();
  /** Lets `minutes` pass, with KerfL looking after its sessions every half minute. */
  const pass = (minutes: number) => {
    for (const end = now + minutes * MINUTE; now < end; ) engine.lookAfterSessions((now += MINUTE / 2));
  };
  const jump = (minutes: number) => engine.lookAfterSessions((now += minutes * MINUTE));
  const tool = async (id: string, name: string, args: object = {}) => {
    const answer = (await handleMcp(engine, store, id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    return { text: answer.result.content[0]!.text, isError: Boolean(answer.result.isError) };
  };
  return { store, engine, calls, newSession, notes, pass, jump, tool };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

/** A lead and a sub-session whose turn stays open; `request` is that turn's, for a test to act as its agent. */
async function working(during: (request: TurnRequest) => void = () => {}) {
  let request: TurnRequest | null = null;
  const ctx = setup((asked) => {
    if (asked.prompt.includes("[From KerfL")) return reply("Noted.");
    request = asked;
    during(asked);
    return untilStopped(asked);
  });
  const lead = ctx.newSession("Lead");
  const sub = ctx.newSession("Audit", lead.id);
  void ctx.engine.send(sub.id, "audit the tests");
  await until(() => request !== null);
  return { ...ctx, lead, sub, request: request! };
}

test("a lead's report of a failed turn says why it failed", async () => {
  const ctx = setup((request) => (request.prompt.includes("Brief") ? failure("The model is not available.") : reply("Noted.")));
  const lead = ctx.newSession("Lead");
  const child = await ctx.engine.startChild(lead.id, { title: "Audit", prompt: "audit the tests" });
  await until(() => ctx.notes(lead.id).length > 0);

  expect(ctx.notes(lead.id)).toEqual([`[Sub-session "Audit" (${child.id}) failed its turn (Claude A failed: The model is not available.). Its report:]\n(no reply text)`]);
});

test("a failed turn the user started in a sub-session, which is not reported, reaches the lead as a notice", async () => {
  const ctx = setup((request) => (request.prompt === "audit it" ? failure("The model is not available.") : reply("Noted.")));
  const lead = ctx.newSession("Lead");
  const sub = ctx.newSession("Audit", lead.id);

  await ctx.engine.send(sub.id, "audit it");
  await until(() => ctx.calls.length === 2 && !ctx.engine.isRunning(lead.id));

  expect(ctx.notes(lead.id)).toEqual([`[From KerfL: your sub-session "Audit" (${sub.id}) failed a turn the user started in it: Claude A failed: The model is not available.]`]);
  expect(ctx.calls[1]!.prompt).toContain("not from the user");
});

test("a sub-session a restart left for the user is told to its lead once, and the lead's own turn still carries on", async () => {
  const path = newDatabase();
  const before = setup((request) => {
    if (request.prompt === "ship it") void before.engine.requestApproval(sub.id, "Bash", { command: "make deploy" }, request.signal);
    return untilStopped(request);
  }, path);
  const lead = before.newSession("Lead");
  const sub = before.newSession("Deploy", lead.id);
  void before.engine.send(lead.id, "run the night");
  void before.engine.send(sub.id, "ship it");
  await until(() => before.engine.pendingApprovals(sub.id).length === 1);
  expect(before.engine.hasMessagesWaiting(lead.id)).toBe(true);

  const after = setup(() => reply("Done."), path);
  after.engine.recoverAfterRestart();
  await until(() => after.notes(lead.id).length > 0 && !after.engine.isRunning(lead.id));

  expect(after.calls[0]!.prompt).toContain("cut off before it finished");
  expect(after.notes(lead.id)).toEqual([
    `[From KerfL: your sub-session "Deploy" (${sub.id}) stopped before it finished: KerfL restarted while this turn was waiting for the user's answer. A message to it carries it on.]`,
  ]);

  const again = setup(() => reply("Done."), path);
  again.engine.recoverAfterRestart();
  await Bun.sleep(5);
  expect(again.notes(lead.id)).toHaveLength(1);
});

test("a lead hears at once of each card its sub-session waits on, that this is not being stuck, and to leave it running", async () => {
  const ctx = await working();
  void ctx.engine.requestApproval(ctx.sub.id, "Bash", { command: "git push" }, ctx.request.signal);
  expect(ctx.notes(ctx.lead.id)).toEqual([
    `[From KerfL: your sub-session "Audit" (${ctx.sub.id}) is waiting for the user to approve Bash: git push. ` +
      "It is not stuck: only the user can answer that, in KerfL, and its turn goes on once they do. Leave it running.]",
  ]);
  await until(() => !ctx.engine.isRunning(ctx.lead.id));
  ctx.pass(90);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(1);

  ctx.engine.resolveApproval(ctx.sub.id, ctx.engine.pendingApprovals(ctx.sub.id)[0]!.id, "allow");
  void ctx.engine.requestApproval(ctx.sub.id, "AskUserQuestion", { questions: [{ question: "Which branch?", options: [] }] }, ctx.request.signal);
  expect(ctx.notes(ctx.lead.id)[1]).toContain("is waiting for the user to answer its question: Which branch?");
});

const FOR_USER = { text: "Pick a cover", status: "needs_user", detail: "Green or blue? I recommend green.", links: [{ label: "The preview", url: "https://a.example/" }], answers: ["Green", "Blue"] };
const FOR_USER_LINES = "- Pick a cover\n  detail: Green or blue? I recommend green.\n  link: The preview: https://a.example/\n  answers: “Green”, “Blue”";

test("what a sub-session has for the user goes to its lead with the report of that turn, with all it carries, and once", async () => {
  const ctx = setup(async (asked) => {
    if (asked.prompt.includes("Its report:")) return reply("Noted.");
    await ctx.tool(ctx.store.listChildren(lead.id)[0]!.id, "update_todos", { items: [FOR_USER, { text: "Print it", status: "pending" }] });
    return reply("The covers are ready.");
  });
  const lead = ctx.newSession("Lead");
  const child = await ctx.engine.startChild(lead.id, { title: "Covers", prompt: "draw the covers" });
  await until(() => ctx.notes(lead.id).length > 0 && !ctx.engine.isRunning(lead.id));
  const [report] = ctx.notes(lead.id);
  expect(report).toStartWith(`[Sub-session "Covers" (${child.id}) finished a turn. Its report:]\nThe covers are ready.\n\n[From KerfL: this sub-session has put this on its to-do list for the user:\n${FOR_USER_LINES}\nAnswer it with send_message if`);
  expect(report).toContain("put it on your own list as needs_user with the same detail, links, files and answers");
  expect((await ctx.tool(lead.id, "list_sessions")).text).toContain("Green or blue? I recommend green.");

  ctx.engine.sendBetween(lead.id, child.id, "Go on.");
  await until(() => ctx.notes(lead.id).length > 1 && !ctx.engine.isRunning(lead.id));
  ctx.pass(5);
  expect(ctx.notes(lead.id)).toHaveLength(2);
  expect(ctx.notes(lead.id)[1]).not.toContain("to-do list");
});

test("a sub-session that works on tells its lead within a minute or so what it has for the user, and not again when it sends its list again", async () => {
  const ctx = await working();
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER] });
  ctx.pass(FOR_USER_HOLD_MS / MINUTE - 0.5);
  expect(ctx.notes(ctx.lead.id)).toEqual([]);
  ctx.pass(1);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(1);
  expect(ctx.notes(ctx.lead.id)[0]).toStartWith(`[From KerfL: your sub-session "Audit" (${ctx.sub.id}) has put this on its to-do list for the user:\n${FOR_USER_LINES}\n`);
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER, { text: "Print it", status: "in_progress" }] });
  ctx.pass(5);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(1);
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER, { ...FOR_USER, text: "Pick the paper" }] });
  ctx.pass(2);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(2);
  expect(ctx.notes(ctx.lead.id)[1]).toContain("- Pick the paper");
  expect(ctx.notes(ctx.lead.id)[1]).not.toContain("- Pick a cover");
});

const CHANGES = {
  detail: { change: { detail: "Green or blue? I now recommend blue." }, line: "  detail: Green or blue? I now recommend blue." },
  links: { change: { links: [{ label: "The new preview", url: "https://b.example/" }] }, line: "  link: The new preview: https://b.example/" },
  files: { change: { files: [join(folder, "second.md")] }, line: "/second.md" },
  answers: { change: { answers: ["Blue", "Neither"] }, line: "  answers: “Blue”, “Neither”" },
};

test.each(Object.entries(CHANGES))("a lead is told once more, in full and as a change, when an item it knows gets other %s", async (_, { change, line }) => {
  const ctx = await working();
  for (const name of ["first.md", "second.md"]) writeFileSync(join(folder, name), "# Covers");
  const item = { ...FOR_USER, files: [join(folder, "first.md")] };
  const send = (...items: object[]) => ctx.tool(ctx.sub.id, "update_todos", { items });
  await send(item);
  ctx.pass(2);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(1);

  await send({ ...item, ...change }, { text: "Print it", status: "in_progress" });
  ctx.pass(2);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(2);
  const told = ctx.notes(ctx.lead.id)[1]!;
  expect(told).toStartWith(`[From KerfL: your sub-session "Audit" (${ctx.sub.id}) has changed an item on its to-do list for the user that you were already told of. In full, as it is now:\n- Pick a cover\n  detail: `);
  expect(told).toContain(line);
  for (const part of ["  detail: ", "  link: ", "  file: ", "  answers: "]) expect(told.split(part)).toHaveLength(2);
  expect(told).toContain("do not add a second item");
  expect(told).not.toContain("has put this on");

  await send({ ...item, ...change }, { text: "Print it", status: "done" });
  ctx.pass(5);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(2);
});

test("a new item and a changed one reach the lead in one message, each as what it is", async () => {
  const ctx = await working();
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER] });
  ctx.pass(2);
  await ctx.tool(ctx.sub.id, "update_todos", { items: [{ ...FOR_USER, detail: "Blue it is?" }, { text: "Pick the paper", status: "needs_user", detail: "Matt or glossy?" }] });
  ctx.pass(2);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(2);
  const [added, changed] = ctx.notes(ctx.lead.id)[1]!.split("It also has changed an item");
  expect(added).toContain("has put this on its to-do list for the user:\n- Pick the paper\n  detail: Matt or glossy?");
  expect(added).not.toContain("- Pick a cover");
  expect(changed).toContain("- Pick a cover\n  detail: Blue it is?");
  expect(changed).not.toContain("- Pick the paper");
});

test("a change that a sub-session takes back before its lead heard of it is not passed on", async () => {
  const ctx = await working();
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER] });
  ctx.pass(2);
  await ctx.tool(ctx.sub.id, "update_todos", { items: [{ ...FOR_USER, detail: "Blue it is?" }] });
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER] });
  ctx.pass(5);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(1);
});

test("what a sub-session took off its list before its lead heard of it is not passed on", async () => {
  const ctx = await working();
  await ctx.tool(ctx.sub.id, "update_todos", { items: [FOR_USER] });
  await ctx.tool(ctx.sub.id, "update_todos", { items: [{ text: "Pick a cover", status: "done" }] });
  ctx.pass(5);
  expect(ctx.notes(ctx.lead.id)).toEqual([]);
});

test("a turn the user started in a sub-session, which is not reported, still tells the lead at its end what it has for the user", async () => {
  const ctx = setup(async (asked) => {
    if (asked.prompt.includes("[From KerfL")) return reply("Noted.");
    await ctx.tool(sub.id, "update_todos", { items: [FOR_USER] });
    expect(ctx.notes(lead.id)).toEqual([]);
    return reply("The covers are ready.");
  });
  const lead = ctx.newSession("Lead");
  const sub = ctx.newSession("Covers", lead.id);
  await ctx.engine.send(sub.id, "draw the covers");
  expect(ctx.notes(lead.id)).toHaveLength(1);
  expect(ctx.notes(lead.id)[0]).toStartWith(`[From KerfL: your sub-session "Covers" (${sub.id}) has put this on its to-do list for the user:\n${FOR_USER_LINES}\n`);
});

test("a lead at work hears only of the cards that still wait once it can take messages", async () => {
  let finish = () => {};
  const ctx = setup((asked) => {
    if (asked.prompt.includes("[From KerfL")) return reply("Noted.");
    return asked.prompt === "plan it" ? new Promise((resolve) => (finish = () => resolve(reply("Planned.")))) : untilStopped(asked);
  });
  const lead = ctx.newSession("Lead");
  const sub = ctx.newSession("Audit", lead.id);
  void ctx.engine.send(lead.id, "plan it");
  void ctx.engine.send(sub.id, "audit the tests");
  await until(() => ctx.calls.length === 2);
  for (const command of ["ls", "git push", "ls"]) void ctx.engine.requestApproval(sub.id, "Bash", { command });
  const [first, push] = ctx.engine.pendingApprovals(sub.id);
  for (const answered of [first!, push!]) ctx.engine.resolveApproval(sub.id, answered.id, "allow");
  expect(ctx.notes(lead.id)).toEqual([]);

  finish();
  await until(() => ctx.notes(lead.id).length > 0);
  expect(ctx.notes(lead.id)[0]!.match(/approve Bash: [^.]*/g)).toEqual(["approve Bash: ls"]);
});

test("a lead hears once when a working sub-session shows nothing for 30 minutes, and again only after it showed something", async () => {
  const ctx = await working();
  ctx.pass(QUIET_NOTICE_MS / MINUTE - 1);
  ctx.request.onActivity!();
  ctx.pass(QUIET_NOTICE_MS / MINUTE - 1);
  expect(ctx.notes(ctx.lead.id)).toEqual([]);

  ctx.pass(60);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(1);
  expect(ctx.notes(ctx.lead.id)[0]).toStartWith(`[From KerfL: your sub-session "Audit" (${ctx.sub.id}) is working but has shown nothing for 30 minutes. It may be stuck.`);

  await until(() => !ctx.engine.isRunning(ctx.lead.id));
  ctx.request.onEvent({ type: "thinking" });
  ctx.pass(QUIET_NOTICE_MS / MINUTE);
  expect(ctx.notes(ctx.lead.id)).toHaveLength(2);
});

test("while a command or a background task runs, quiet is reported only after an hour, with what is running", async () => {
  const ctx = await working((request) => request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "bun test" }));
  ctx.pass(QUIET_IN_STEP_NOTICE_MS / MINUTE - 1);
  expect(ctx.notes(ctx.lead.id)).toEqual([]);
  ctx.pass(1);
  expect(ctx.notes(ctx.lead.id)[0]).toContain("has shown nothing for 1 hour, while running Bash: bun test (for 1 hour).");

  const waiting = await working((request) => request.onEvent({ type: "background", tasks: 2, idle: true }));
  waiting.pass(QUIET_IN_STEP_NOTICE_MS / MINUTE);
  expect(waiting.notes(waiting.lead.id)[0]).toContain("while waiting on 2 background tasks");
});

test("time the Mac slept, and time spent waiting on the user, do not count as quiet", async () => {
  const ctx = await working();
  ctx.jump(8 * 60);
  ctx.pass(QUIET_NOTICE_MS / MINUTE - 2);
  expect(ctx.notes(ctx.lead.id)).toEqual([]);

  const asking = await working();
  asking.pass(25);
  void asking.engine.requestApproval(asking.sub.id, "Bash", { command: "ls" }, asking.request.signal);
  asking.pass(9);
  asking.engine.resolveApproval(asking.sub.id, asking.engine.pendingApprovals(asking.sub.id)[0]!.id, "allow");
  asking.pass(29);
  expect(asking.notes(asking.lead.id).filter((note) => note.includes("shown nothing"))).toEqual([]);
});

test("a main session has no lead to tell", async () => {
  const ctx = setup(untilStopped);
  const session = ctx.newSession("Main");
  void ctx.engine.send(session.id, "work");
  await until(() => ctx.calls.length === 1);
  ctx.pass(120);
  void ctx.engine.requestApproval(session.id, "Bash", { command: "git push" });
  expect(ctx.store.listMessages(session.id)).toHaveLength(1);
});

test("list_sessions says what each sub-session is doing, on what, and how full its context is", async () => {
  const ctx = await working((request) => request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "bun test" }));
  ctx.store.setContext(ctx.sub.id, 82_000, 200_000);
  const idle = ctx.newSession("Docs", ctx.lead.id);
  await ctx.tool(idle.id, "wake_me", { minutes: 30, note: "check CI" });
  const listed = async () => JSON.parse((await ctx.tool(ctx.lead.id, "list_sessions")).text) as Record<string, string>[];

  const [sub, docs] = await listed();
  expect(sub).toMatchObject({
    id: ctx.sub.id,
    state: "working; running Bash: bun test (for 1 minute)",
    vendor: "claude",
    model: "opus",
    effort: "high",
    account: "Claude A",
    context: "41% full (82k of 200k tokens)",
  });
  expect(sub!.lastActivity).toBe("1 minute ago");
  expect(docs!.state).toMatch(/^idle; wakes itself at .*\d\d:\d\d$/);
  expect(docs!.context).toBeNull();

  void ctx.engine.requestApproval(ctx.sub.id, "Bash", { command: "git push" }, ctx.request.signal);
  expect((await listed())[0]!.state).toBe("waiting for the user to approve Bash: git push, for 1 minute");

  const failing = setup((request) => (request.prompt === "go" ? failure("Out of memory.") : { outcome: { status: "limit", resetsAt: Date.now() / 1000 + 3600, detail: "limit" }, nativeSessionId: null, text: "" }));
  const lead = failing.newSession("Lead");
  const failed = failing.newSession("Failed", lead.id);
  const out = failing.newSession("Out", lead.id);
  await failing.engine.send(failed.id, "go");
  void failing.engine.send(out.id, "work");
  await until(() => failing.engine.activity(out.id) === "waiting_for_usage");
  const states = failing.engine.family(lead.id).map((member) => member.state);
  expect(states[0]).toBe("its last turn failed 1 minute ago: Claude A failed: Out of memory.");
  expect(states[1]).toMatch(/^out of usage; continues by itself at .*\d\d:\d\d on Claude [AB]$/);
});

test("wake_me sends a session its own note at the time it asked for, marked as not from the user", async () => {
  const ctx = setup(() => reply("Checked."));
  const session = ctx.newSession("Lead");
  const set = await ctx.tool(session.id, "wake_me", { minutes: 40, note: "Check the release build: gh run view 14." });
  expect(set.text).toMatch(/^Set\. Your note arrives at .*\d\d:\d\d\./);

  ctx.pass(39);
  expect(ctx.calls).toHaveLength(0);
  ctx.pass(2);
  await until(() => ctx.calls.length === 1 && !ctx.engine.isRunning(session.id));
  ctx.pass(60);

  expect(ctx.notes(session.id)).toEqual(["[Your own wake-up, which you set 40 minutes ago with wake_me. Your note:]\nCheck the release build: gh run view 14."]);
  expect(ctx.calls[0]!.prompt).toContain("not from the user");
  expect(ctx.calls).toHaveLength(1);
});

test("a wake-up survives a restart, and one that came due meanwhile is sent at the next look", async () => {
  const path = newDatabase();
  const before = setup(() => reply("ok"), path);
  const session = before.newSession("Lead");
  before.engine.wakeMe(session.id, 5, "check CI");

  const after = setup(() => reply("Checked."), path);
  after.engine.recoverAfterRestart();
  expect(after.engine.workload().next).toMatchObject({ what: "wake-up" });
  after.jump(120);
  await until(() => after.calls.length === 1);
  expect(after.notes(session.id)[0]).toContain("set 2 hours ago with wake_me. Your note:]\ncheck CI");
  expect(after.engine.workload().next).toBeNull();
});

test("a wake-up keeps the few words its session gave on what it is for, on one line and not too long, and does without them", async () => {
  const ctx = setup(() => reply("ok"));
  const session = ctx.newSession("Lead");
  const labels = [" Check Tuesday's\n release ", "x".repeat(80), "  ", undefined, 7];
  for (const label of labels) expect((await ctx.tool(session.id, "wake_me", { minutes: 5, note: "Open the release page.", label })).isError).toBe(false);
  expect(ctx.engine.wakeUps(session.id).map((wakeUp) => wakeUp.label)).toEqual(["Check Tuesday's release", `${"x".repeat(59)}…`, null, null, null]);
});

test("a wake-up set before they had a label is still there, without one", () => {
  const path = newDatabase();
  const old = new Database(path, { create: true });
  old.run("CREATE TABLE wake_ups (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at INTEGER NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL)");
  old.run("INSERT INTO wake_ups (session_id, at, note, created_at) VALUES ('lead', 2, 'check CI', 1)");
  old.close();
  const store = new Store(path);
  store.addWakeUp("lead", 3, "check it again", "Check CI");
  expect(store.listWakeUps()).toMatchObject([{ note: "check CI", label: null }, { note: "check it again", label: "Check CI" }]);
});

test("agents are told to give a wake-up a label, and to use the same words for it and the item that waits", async () => {
  const ctx = setup(() => reply("ok"));
  const { result } = (await handleMcp(ctx.engine, ctx.store, ctx.newSession("Lead").id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string; inputSchema: any }[] } };
  const schema = (name: string) => result.tools.find((tool) => tool.name === name)!.inputSchema;
  expect(schema("wake_me").properties.label.description).toContain("Always give one");
  expect(schema("wake_me").properties.label.description).toContain("use that item's words");
  expect(schema("wake_me").required).toEqual(["minutes", "note"]);
  expect(schema("update_todos").properties.items.items.properties.waits_for.description).toContain("give the step and the wake-up's label the same words");
  for (const guidance of [LEAD_GUIDANCE, SUB_GUIDANCE]) {
    expect(guidance).toContain("with a label that tells the user what it is for");
    expect(guidance).toContain("word the item and the label alike");
  }
});

test("wake-ups are limited in number and time, and Stop, cancelling, archiving and deleting end them", async () => {
  const ctx = setup(() => reply("ok"));
  const session = ctx.newSession("Lead");
  for (const minutes of [0, 24 * 60 + 1, Number.NaN]) expect((await ctx.tool(session.id, "wake_me", { minutes, note: "x" })).isError).toBe(true);
  expect((await ctx.tool(session.id, "wake_me", { minutes: 5, note: "  " })).isError).toBe(true);
  for (let index = 0; index < MAX_WAKE_UPS; index++) ctx.engine.wakeMe(session.id, 5 + index, `note ${index}`);
  expect((await ctx.tool(session.id, "wake_me", { minutes: 5, note: "one more" })).text).toContain(`already have ${MAX_WAKE_UPS} wake-ups`);

  ctx.engine.cancelWakeUp(session.id, ctx.engine.wakeUps(session.id)[0]!.id);
  expect(ctx.engine.wakeUps(session.id).map((wakeUp) => wakeUp.note)).toEqual(["note 1", "note 2", "note 3", "note 4"]);
  ctx.engine.stop(session.id);
  expect(ctx.engine.workload().next).toBeNull();

  const archived = ctx.newSession("Archived");
  const deleted = ctx.newSession("Deleted");
  for (const { id } of [archived, deleted]) ctx.engine.wakeMe(id, 5, "check");
  ctx.store.setArchived([archived.id], Date.now());
  await ctx.engine.deleteSession(deleted.id);
  ctx.pass(30);
  expect(ctx.calls).toEqual([]);
  expect(ctx.engine.workload().next).toBeNull();
});

test("a lead and a sub-session are told to set a wake-up, and a lead that KerfL reports trouble", () => {
  for (const guidance of [LEAD_GUIDANCE, SUB_GUIDANCE]) expect(guidance).toContain("set a wake-up with wake_me");
  expect(LEAD_GUIDANCE).toContain("so do not poll them");
});

test("the lines Claude Code prints by the clock, while a command runs or the API is overloaded, are not taken for activity", async () => {
  const lines = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 75" } }] } },
    { type: "tool_progress", tool_use_id: "t1-heartbeat-0", tool_name: "Bash", elapsed_time_seconds: 30, heartbeat: true },
    { type: "tool_progress", tool_use_id: "t1-heartbeat-1", tool_name: "Bash", elapsed_time_seconds: 60, heartbeat: true },
    { type: "system", subtype: "api_retry", attempt: 7, max_retries: 10, retry_delay_ms: 30000, error_status: 529, error: "overloaded" },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hm" } } },
    { type: "result", subtype: "success", is_error: false, result: "ok" },
  ];
  writeFileSync(join(folder, "claude"), `#!/bin/sh\ncat <<'END'\n${lines.map((line) => JSON.stringify(line)).join("\n")}\nEND\n`);
  chmodSync(join(folder, "claude"), 0o755);
  process.env.PATH = `${folder}:${realPath}`;
  let seen = 0;
  await claudeDriver.runTurn({
    prompt: "wait", cwd: folder, account: config.accounts[0]!, nativeSessionId: null, forkNative: false, planOnly: false, model: null, effort: null,
    access: "auto", toolServerUrl: null, signal: AbortSignal.timeout(10_000), onEvent: () => {}, onActivity: () => seen++,
  });
  expect(seen).toBe(3);
});

test("a lead gone quiet is known to be so, and shows again once its agent does something", async () => {
  let request: TurnRequest | null = null;
  const ctx = setup((asked) => ((request = asked), untilStopped(asked)));
  const lead = ctx.newSession("Lead");
  void ctx.engine.send(lead.id, "run the night");
  await until(() => request !== null);

  ctx.pass(QUIET_NOTICE_MS / MINUTE - 1);
  expect(ctx.engine.quietFor(lead.id)).toBeNull();
  ctx.pass(2);
  expect(ctx.engine.quietFor(lead.id)).toBeGreaterThanOrEqual(QUIET_NOTICE_MS);
  expect(ctx.notes(lead.id)).toEqual([]);

  request!.onEvent({ type: "tool", id: "1", name: "Bash", summary: "bun test" });
  expect(ctx.engine.quietFor(lead.id)).toBeNull();
  expect(ctx.engine.doing(lead.id)).toStartWith("running Bash: bun test");
  ctx.pass(QUIET_IN_STEP_NOTICE_MS / MINUTE - 1);
  expect(ctx.engine.quietFor(lead.id)).toBeNull();
});
