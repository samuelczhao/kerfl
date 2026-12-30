import { expect, test } from "bun:test";
import { STOPPED, type ApprovalRequest } from "../src/server/engine.ts";
import { EARLIER_MS, LONGEST_STEP_MS, morningReport, type ReportEngine } from "../src/server/morning-report.ts";
import { Store } from "../src/server/store.ts";
import type { FinishLine, MessageRole, Review, SessionItemBody } from "../src/server/types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date(2026, 2, 4, 8, 0).getTime();
/** The user left at ten in the evening, and it is eight in the morning. */
const LEFT = NOW - 10 * HOUR;

/** What the engine knows of a session that is not in the store. */
interface Live {
  runningSince?: number;
  quietFor?: number;
  doing?: string;
  usageWait?: { until: number; account: string };
  approvals?: ApprovalRequest[];
  modelChoice?: boolean;
  terminal?: boolean;
}

/** A store with made-up sessions, and an engine that knows only what a test tells it. */
function night() {
  const store = new Store(":memory:");
  const live = new Map<string, Live>();
  const now = (id: string) => live.get(id) ?? {};
  const engine: ReportEngine = {
    activity: (id) => {
      const { usageWait, runningSince, approvals, modelChoice } = now(id);
      if (usageWait) return "waiting_for_usage";
      if (runningSince) return approvals ? "waiting_for_approval" : "working";
      return modelChoice ? "waiting_for_model_choice" : "idle";
    },
    failedAt: () => null,
    usageWait: (id) => now(id).usageWait ?? null,
    runningSince: (id) => now(id).runningSince ?? null,
    quietFor: (id) => now(id).quietFor ?? null,
    doing: (id) => now(id).doing ?? null,
    pendingApprovals: (id) => now(id).approvals ?? [],
    hasTerminal: (id) => now(id).terminal ?? false,
    wakeUps: (id) => store.listWakeUps().filter((wakeUp) => wakeUp.sessionId === id),
  };
  const session = (title: string, parentId: string | null = null, extra: { finishLine?: FinishLine; review?: Review; reviewOf?: string; branch?: string } = {}) => {
    const { id } = store.createSession({ title, cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "auto", parentId, ...extra });
    store["db"].run("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?", [LEFT - HOUR, LEFT - HOUR, id]);
    return id;
  };
  const say = (id: string, role: MessageRole, text: string, createdAt: number, more: { accountId?: string; error?: boolean } = {}) =>
    store.appendMessage(id, { role, vendor: null, accountId: role === "assistant" ? "a" : null, text, createdAt, ...more });
  const step = (id: string, name: string, summary: string, createdAt: number) =>
    store.appendToolCall(id, { callId: null, parentCallId: null, name, summary, result: "", ok: true, createdAt });
  const add = (id: string, body: SessionItemBody, createdAt: number) => {
    const item = store.addItem(id, body);
    store["db"].run("UPDATE session_items SET created_at = ? WHERE id = ?", [createdAt, item.id]);
    return item;
  };
  /** A session that was asked something before the user left and answered during the night. */
  const answered = (title: string, reply: string, at = LEFT + HOUR, parentId: string | null = null) => {
    const id = session(title, parentId);
    say(id, parentId ? "note" : "user", "Do it.", LEFT - MINUTE);
    say(id, "assistant", reply, at);
    return id;
  };
  const report = (since = LEFT) => morningReport(store, engine, since, NOW);
  return { store, live, session, say, step, add, answered, report };
}

const wrapUp = (recap: string, ask: string | null = null, actions: string[] = []): SessionItemBody => ({ kind: "next_step", recap, ask, actions });
const proposal = (title: string): SessionItemBody => ({ kind: "proposal", title, prompt: "Do it.", worktree: false, status: "open", childId: null });
const card = (sessionId: string, more: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: "card",
  sessionId,
  tool: "Bash",
  summary: "make deploy",
  detail: "make deploy",
  canAlwaysAllow: false,
  createdAt: NOW - 2 * HOUR,
  ...more,
});
const line = (state: FinishLine["state"], missing: string | null = null): FinishLine => ({ condition: "The tests pass.", command: null, maxRounds: 5, rounds: 5, state, missing, run: "none" });
const review = (state: Review["state"], findings: Review["findings"] = []): Review => ({ vendor: null, state, rounds: 2, findings, reviewerId: null, failure: null, base: null, seen: null, fromSeq: 0 });
const groups = (report: ReturnType<typeof morningReport>) => report.entries.map((entry) => `${entry.group}: ${entry.lead.title}`);

test("sessions are grouped by what the user has to do, most urgent first", () => {
  const { live, session, say, answered, report } = night();
  answered("Done", "All of it is in.");
  const working = session("At it");
  say(working, "user", "Go.", LEFT - MINUTE);
  live.set(working, { runningSince: LEFT - MINUTE, doing: "running Bash: bun test" });
  const failed = session("Broken");
  say(failed, "system", "Claude A failed: no such model.", LEFT + HOUR, { error: true });
  const asking = session("Asking");
  live.set(asking, { runningSince: LEFT, approvals: [card(asking)] });

  expect(groups(report())).toEqual(["needs_you: Asking", "stuck: Broken", "finished: Done", "working: At it"]);
  expect(report().entries.map((entry) => entry.lead.state)).toEqual([
    "Waits for your yes to go on.",
    "Its last turn failed. Claude A failed: no such model.",
    "Finished.",
    "Working: running Bash: bun test.",
  ]);
  expect(report().entries[1]!.lead.canRetry).toBe(true);
});

test("a session with nothing new since the start is left out, and an earlier start brings it in", () => {
  const { answered, report } = night();
  answered("Yesterday", "Done.", LEFT - 5 * HOUR);
  expect(report()).toMatchObject({ entries: [], earlier: [] });
  expect(groups(report(LEFT - 6 * HOUR))).toEqual(["finished: Yesterday"]);
});

test("a question, a plan and a step to allow each say what they want of the user", () => {
  const { live, session, report } = night();
  const state = (more: Partial<ApprovalRequest>) => {
    live.set(id, { runningSince: LEFT, approvals: [card(id, more)] });
    return report().entries[0]!.lead.state;
  };
  const id = session("Asking");
  expect(state({ questions: [] })).toBe("Has a question for you.");
  expect(state({ plan: "1. Look." })).toBe("Has a plan for you to approve.");
  expect(state({})).toBe("Waits for your yes to go on.");
  live.set(id, { modelChoice: true });
  expect(report().entries[0]).toMatchObject({ group: "needs_you", lead: { state: "Out of usage. Pick another model for it to carry on." } });
});

test("the question of a wrap-up waits on the user with its buttons until they send a message", () => {
  const { say, add, answered, report } = night();
  const id = answered("Release", "Ready.");
  add(id, wrapUp("The build passes. Not tried on Windows.", "Release it?", ["Release", "Wait"]), LEFT + HOUR);
  expect(report().entries[0]).toMatchObject({
    group: "needs_you",
    lead: { state: "Has a question for you.", ask: { text: "Release it?", actions: ["Release", "Wait"] }, recap: "The build passes. Not tried on Windows.", lastWords: null },
  });

  say(id, "user", "Wait", NOW - MINUTE);
  expect(report().entries[0]).toMatchObject({ group: "finished", lead: { ask: null, recap: null } });
});

test("what a session said after its recap shows beside the recap", () => {
  const { say, add, answered, report } = night();
  const id = answered("Lead", "Ready.");
  add(id, wrapUp("Three of four parts are in."), LEFT + HOUR);
  expect(report().entries[0]!.lead.lastWords).toBeNull();
  say(id, "note", "[Sub-session “Part four” finished.]", LEFT + 2 * HOUR);
  say(id, "assistant", "First thoughts.\n\nPart four is in too.", LEFT + 2 * HOUR + MINUTE);
  expect(report().entries[0]!.lead).toMatchObject({ recap: "Three of four parts are in.", lastWords: "First thoughts.\n\nPart four is in too." });
});

test("a second reply after a recap shows beside it, also when no message came before that reply", () => {
  const { session, say, add, report } = night();
  const id = session("Lead");
  say(id, "user", "Do it.", LEFT - MINUTE);
  add(id, wrapUp("The build is running."), LEFT + HOUR);
  say(id, "assistant", "I started the build.", LEFT + HOUR);
  expect(report().entries[0]!.lead).toMatchObject({ recap: "The build is running.", lastWords: null });
  // As when a background task ends, which the agent hears of without a message.
  say(id, "assistant", "The build failed.", LEFT + 2 * HOUR);
  expect(report().entries[0]!.lead).toMatchObject({ recap: "The build is running.", lastWords: "The build failed." });
});

test("a recap without a question does not hide the question its turn ended on", () => {
  const { session, say, add, report } = night();
  const id = session("Lead");
  say(id, "user", "Do it.", LEFT - MINUTE);
  add(id, wrapUp("The fix is in; tests pass."), LEFT + HOUR);
  say(id, "assistant", "Shall I merge it into main?", LEFT + HOUR);
  expect(report().entries[0]).toMatchObject({
    group: "needs_you",
    lead: { state: "Its last reply ends with a question.", ask: { text: null, actions: [] }, recap: "The fix is in; tests pass.", lastWords: "Shall I merge it into main?" },
  });
});

test("without a recap the end of the last reply stands in, cut at a paragraph", () => {
  const { answered, report } = night();
  answered("Long", `${"Detail. ".repeat(100)}\n\nIt works now.\n\nThe docs are not done.`);
  expect(report().entries[0]!.lead.lastWords).toBe("It works now.\n\nThe docs are not done.");
});

test("a lead whose last reply ends with a question needs the user, and a sub-session's question is its lead's", () => {
  const { add, answered, report } = night();
  const lead = answered("Lead", "Both parts are in. Shall I merge them?");
  const sub = answered("Part", "Which one do you want?", LEFT + MINUTE, lead);
  add(sub, wrapUp("Half done.", "Which one?", ["A"]), LEFT + MINUTE);
  const [entry] = report().entries;
  expect(entry).toMatchObject({ group: "needs_you", lead: { state: "Its last reply ends with a question.", ask: { text: null } }, subs: [{ group: "finished", ask: null }] });
});

test("a proposed task needs the user until it is answered or a week old", () => {
  const { store, add, answered, report } = night();
  const id = answered("Finder", "Found something.");
  const item = add(id, proposal("Fix the typo"), LEFT + HOUR);
  expect(report().entries[0]).toMatchObject({ group: "needs_you", lead: { state: "Proposed a task for you to start or dismiss.", proposals: [{ id: item.id }] } });
  add(id, proposal("Update the docs"), LEFT + HOUR);
  expect(report().entries[0]!.lead.state).toBe("Proposed 2 tasks for you to start or dismiss.");
  store["db"].run("UPDATE session_items SET created_at = ?", [NOW - 8 * 24 * HOUR]);
  expect(report().entries[0]).toMatchObject({ group: "finished", lead: { proposals: [] } });
});

test("a session out of usage is stuck and says when it carries on", () => {
  const { live, session, report } = night();
  const id = session("Waiting");
  live.set(id, { runningSince: LEFT, usageWait: { until: NOW + 90 * MINUTE, account: "Claude B" } });
  expect(report().entries[0]).toMatchObject({ group: "stuck", lead: { state: "Out of usage. Continues by itself at 09:30 on Claude B." } });
});

test("a turn that has gone quiet is stuck, with what it was in the middle of", () => {
  const { live, session, report } = night();
  const id = session("Silent");
  live.set(id, { runningSince: LEFT, quietFor: 3 * HOUR, doing: "running Bash: ./wait.sh" });
  expect(report().entries[0]).toMatchObject({ group: "stuck", lead: { state: "Has shown nothing for 3 hours, while running Bash: ./wait.sh. It may be stuck." } });
});

test("a sub-session short of its finish line makes its idle lead's entry stuck, and says what is missing", () => {
  const { live, session, say, answered, report } = night();
  const lead = answered("Lead", "Noted.");
  const sub = session("Part", lead, { finishLine: line("gave_up", "Two tests fail.") });
  say(sub, "assistant", "I could not fix them.", LEFT + HOUR);
  expect(report().entries[0]).toMatchObject({
    group: "stuck",
    lead: { group: "finished" },
    subs: [{ group: "stuck", state: "Stopped short of its finish line.", checks: [{ ok: false, text: "Finish line: NOT met. KerfL stopped after 5 rounds. Still failing: Two tests fail." }] }],
  });

  live.set(lead, { runningSince: NOW - MINUTE });
  expect(report().entries[0]!.group).toBe("working");
});

test("a sub-session that says it is blocked is stuck on what it named", () => {
  const { answered, report } = night();
  const lead = answered("Lead", "Noted.");
  answered("Part", "I got this far.\n\nBLOCKED: I need the password of the test server.", LEFT + HOUR, lead);
  expect(report().entries[0]).toMatchObject({ group: "stuck", subs: [{ state: "Blocked: I need the password of the test server." }] });
});

test("a sub-session's card counts for its lead's entry also while the lead works", () => {
  const { live, session, answered, report } = night();
  const lead = answered("Lead", "Started it.");
  const sub = session("Deploy", lead);
  live.set(lead, { runningSince: NOW - MINUTE });
  live.set(sub, { runningSince: LEFT, approvals: [card(sub)] });
  expect(report().entries[0]).toMatchObject({ group: "needs_you", lead: { group: "working" }, subs: [{ title: "Deploy", approvals: [{ id: "card" }] }] });
});

test("an entry with a sub-session at work is not finished, and one it archived counts for nothing", () => {
  const { store, live, session, say, answered, report } = night();
  const lead = answered("Lead", "Two are running.");
  const gone = session("Failed one", lead);
  say(gone, "system", "Claude A failed.", LEFT + HOUR, { error: true });
  const busy = session("Busy one", lead);
  live.set(busy, { runningSince: LEFT + HOUR });
  store.setArchived([gone], LEFT + 2 * HOUR);
  const [entry] = report().entries;
  expect(entry!.group).toBe("working");
  expect(entry!.subs.map((sub) => [sub.title, sub.archived])).toEqual([["Failed one", true], ["Busy one", false]]);
});

test("a session the user stopped is stuck, not finished, until something is said in it", () => {
  const { live, session, say, report } = night();
  const id = session("Cut off");
  say(id, "user", "Build it.", LEFT + MINUTE);
  say(id, "assistant", "Should this", LEFT + 2 * MINUTE);
  say(id, "assistant", "be a button?", LEFT + 3 * MINUTE);
  say(id, "system", STOPPED, LEFT + 4 * MINUTE);
  expect(report().entries[0]).toMatchObject({ group: "stuck", lead: { state: "You stopped it before it was done.", stopped: true, at: LEFT + 4 * MINUTE, ask: null } });

  live.set(id, { terminal: true });
  expect(report().entries[0]).toMatchObject({ group: "working", lead: { stopped: false } });
  live.delete(id);

  say(id, "user", "Go on.", LEFT + HOUR);
  say(id, "assistant", "It is built.", LEFT + 2 * HOUR);
  expect(report().entries[0]).toMatchObject({ group: "finished", lead: { state: "Finished.", stopped: false } });
});

test("a sub-session that was stopped says so and by whom, and leaves its lead's entry where it is", () => {
  const { store, session, say, step, answered, report } = night();
  const lead = answered("Lead", "One part was enough.", LEFT + 3 * HOUR);
  const byLead = session("Other part", lead);
  const byUser = session("Third part", lead);
  for (const id of [byLead, byUser]) say(id, "note", "Build it.", LEFT + MINUTE);
  step(lead, "mcp__kerfl__stop_session", byLead, LEFT + HOUR);
  say(byLead, "system", STOPPED, LEFT + HOUR + 2000);
  say(byUser, "system", STOPPED, LEFT + HOUR + 3000);
  const states = () => Object.fromEntries(report().entries[0]!.subs.map((sub) => [sub.title, sub.state]));
  expect(report().entries[0]).toMatchObject({ group: "finished", subs: [{ group: "finished", stopped: true }, { group: "finished", stopped: true }] });
  expect(states()).toEqual({ "Other part": "Its lead stopped it before it was done.", "Third part": "Stopped before it was done." });

  store.setArchived([byLead], LEFT + 2 * HOUR);
  expect(states()["Other part"]).toBe("Its lead stopped it before it was done. Archived since.");
});

test("a session stopped before the start does not count as waiting", () => {
  const { session, say, report } = night();
  const id = session("Left alone");
  say(id, "user", "Build it.", LEFT - 2 * HOUR);
  say(id, "system", STOPPED, LEFT - HOUR);
  expect(report()).toMatchObject({ entries: [], earlier: [] });
});

test("sub-sessions of sub-sessions roll up under the lead, and a reviewer's session is left out", () => {
  const { session, answered, report } = night();
  const lead = answered("Lead", "Done.");
  const sub = answered("Part", "Done.", LEFT + HOUR, lead);
  answered("Part of the part", "Done.", LEFT + 2 * HOUR, sub);
  const reviewer = session("Review", sub, { reviewOf: sub });
  expect(reviewer).toBeString();
  const [entry] = report().entries;
  expect(report().entries).toHaveLength(1);
  expect(entry!.subs.map((each) => each.title).sort()).toEqual(["Part", "Part of the part"]);
});

test("what is not done or not checked is named with a finished session", () => {
  const { store, session, say, answered, report } = night();
  const lead = answered("Lead", "Done.");
  const finding = { severity: "important" as const, where: "a.ts:1", problem: "It leaks." };
  const sub = session("Part", lead, { finishLine: line("met"), review: review("findings", [finding]) });
  say(sub, "assistant", "Done.", LEFT + HOUR);
  store.setTodos(sub, [
    { text: "Build", status: "done" },
    { text: "Write the docs", status: "pending" },
  ]);
  expect(report().entries[0]!.subs[0]!.checks).toEqual([
    { ok: true, text: "Finish line: met after 5 rounds." },
    { ok: false, text: "Reviewed: 1 finding still open after 2 rounds." },
    { ok: false, text: "1 of 2 steps not done: Write the docs." },
  ]);
});

test("what a list has for the user to do puts its session under Needs you, with each item", () => {
  const { store, answered, report } = night();
  answered("Finished", "Done.");
  const lead = answered("Recipes", "The list sorts now.");
  store.setTodos(lead, [
    { text: "Sort the list", status: "done" },
    { text: "Pick a colour", status: "needs_user", detail: "Green or blue? I recommend green.", links: [{ label: "The preview", url: "https://a.example/" }] },
    { text: "Send the cover photo", status: "needs_user" },
    { text: "Order the samples", status: "waiting", waitsFor: "the printer's price" },
    { text: "Tidy up", status: "later" },
  ], LEFT + HOUR);
  expect(groups(report())).toEqual(["needs_you: Recipes", "finished: Finished"]);
  const [entry] = report().entries;
  expect(entry!.lead).toMatchObject({ state: "Has 2 things for you to do.", at: LEFT + HOUR });
  expect(entry!.lead.forUser.map((item) => item.text)).toEqual(["Pick a colour", "Send the cover photo"]);
  expect(entry!.lead.forUser[0]).toMatchObject({ detail: "Green or blue? I recommend green.", links: [{ label: "The preview", url: "https://a.example/" }] });
  // What is for later is not left undone, and what is for the user is not said twice.
  expect(entry!.lead.checks).toEqual([{ ok: false, text: "Waiting: Order the samples, for the printer's price." }]);
});

test("what a sub-session has for the user counts for its lead's entry, unless the sub-session was archived", () => {
  const { store, answered, report } = night();
  const lead = answered("Lead", "Done.");
  const sub = answered("Part", "Done.", LEFT + HOUR, lead);
  store.setTodos(sub, [{ text: "Pick a colour", status: "needs_user" }], LEFT);
  expect(groups(report())).toEqual(["needs_you: Lead"]);
  expect(report().entries[0]!.subs[0]).toMatchObject({ title: "Part", state: "Has something for you to do." });
  store.setArchived([sub], NOW);
  expect(groups(report())).toEqual(["finished: Lead"]);
});

test("what was for the user to do before the start is still named after a week, for the whole family", () => {
  const { store, answered, report } = night();
  const at = NOW - EARLIER_MS - 24 * HOUR;
  const lead = answered("Long ago", "Ready.", at);
  const sub = answered("Its part", "Ready.", at, lead);
  store["db"].run("UPDATE messages SET created_at = ?", [at]);
  store["db"].run("UPDATE sessions SET created_at = ?, updated_at = ?", [at, at]);
  expect(report()).toMatchObject({ entries: [], earlier: [] });
  store.setTodos(lead, [{ text: "Pick a colour", status: "needs_user" }], at);
  store.setTodos(sub, [{ text: "Send the photo", status: "needs_user", detail: "The one of the soup." }], at);
  const { entries, earlier } = report();
  expect(entries).toEqual([]);
  expect(earlier).toMatchObject([{ id: lead, title: "Long ago", state: "Has something for you to do.", at }]);
  expect(earlier[0]!.forUser).toMatchObject([{ text: "Pick a colour", sessionId: lead }, { text: "Send the photo", detail: "The one of the soup.", sessionId: sub }]);
});

test("a working session says which step of its list it is on, and an idle one with a wake-up when it goes on", () => {
  const { store, live, session, answered, report } = night();
  const id = session("At it");
  live.set(id, { runningSince: LEFT, doing: "running Bash: bun test" });
  store.setTodos(id, [{ text: "Run the tests", status: "in_progress" }]);
  expect(report().entries[0]!.lead.state).toBe("Working on “Run the tests”, running Bash: bun test.");
  const later = answered("Later", "I look again soon.");
  store.addWakeUp(later, NOW + HOUR, "Check the build.");
  expect(report().entries.find((entry) => entry.lead.id === later)).toMatchObject({ group: "working", lead: { state: "Wakes itself at 09:00: Check the build." } });
  const labelled = answered("Labelled", "I look again soon.");
  store.addWakeUp(labelled, NOW + HOUR, "Set by me, not by the user. Open the release page.", "Check Tuesday's release");
  expect(report().entries.find((entry) => entry.lead.id === labelled)!.lead.state).toBe("Wakes itself at 09:00: Check Tuesday's release");
});

test("the time worked leaves out idle hours and long waits, and counts sub-sessions at the same time once", () => {
  const { live, session, say, step, report } = night();
  const lead = session("Lead");
  say(lead, "user", "Go.", LEFT + HOUR);
  step(lead, "Bash", "ls", LEFT + HOUR + 10 * MINUTE);
  say(lead, "assistant", "Started.", LEFT + HOUR + 20 * MINUTE);
  const sub = session("Part", lead);
  say(sub, "note", "Brief.", LEFT + HOUR + 10 * MINUTE);
  say(sub, "assistant", "Half.", LEFT + HOUR + 40 * MINUTE);
  say(sub, "assistant", "The rest, after a wait for usage.", LEFT + HOUR + 41 * MINUTE + LONGEST_STEP_MS);
  const [entry] = report().entries;
  expect(entry!.lead.workedMs).toBe(20 * MINUTE);
  expect(entry!.subs[0]!.workedMs).toBe(30 * MINUTE);
  expect(entry!.workedMs).toBe(40 * MINUTE);

  live.set(lead, { runningSince: NOW - 5 * MINUTE });
  say(lead, "note", "More.", NOW - 5 * MINUTE);
  expect(report().entries[0]!.lead.workedMs).toBe(25 * MINUTE);
});

test("the files edited and the accounts used are those since the start, and the entry counts a file once", () => {
  const { answered, say, step, report } = night();
  const id = answered("Builder", "One.");
  step(id, "Edit", "/tmp/old.ts", LEFT - HOUR);
  step(id, "Edit", "/tmp/a.ts", LEFT + MINUTE);
  step(id, "Write", "/tmp/a.ts", LEFT + 2 * MINUTE);
  step(id, "Edit", "/tmp/b.ts", LEFT + 3 * MINUTE);
  step(id, "Bash", "ls", LEFT + 4 * MINUTE);
  say(id, "assistant", "Two.", LEFT + 2 * HOUR, { accountId: "b" });
  say(id, "assistant", "Three.", LEFT + 3 * HOUR, { accountId: "b" });
  const sub = answered("Helper", "Done.", LEFT + HOUR, id);
  step(sub, "Edit", "/tmp/b.ts", LEFT + 5 * MINUTE);
  step(sub, "Edit", "/tmp/c.ts", LEFT + 6 * MINUTE);
  expect(report().entries[0]).toMatchObject({ filesEdited: 3, lead: { filesEdited: 2, accounts: ["a", "b"] }, subs: [{ filesEdited: 2, accounts: ["a"] }] });
});

test("what has waited since before the start is named apart, for a week", () => {
  const { store, add, answered, report } = night();
  const id = answered("Old question", "Ready.", LEFT - 2 * HOUR);
  add(id, wrapUp("It is ready.", "Send it?", ["Send"]), LEFT - 2 * HOUR);
  expect(report()).toMatchObject({ entries: [], earlier: [{ id, title: "Old question", state: "Has a question for you." }] });
  store["db"].run("UPDATE session_items SET created_at = ?", [NOW - EARLIER_MS - HOUR]);
  expect(report().earlier).toEqual([]);
});

test("archived leads stay out, and the user's own last message is reported", () => {
  const { store, say, answered, report } = night();
  const id = answered("Put away", "Done.");
  expect(report().lastSentAt).toBeNull();
  say(id, "user", "Thanks.", LEFT + 3 * HOUR);
  expect(report().lastSentAt).toBe(LEFT + 3 * HOUR);
  store.setArchived([id], NOW);
  expect(report().entries).toEqual([]);
});

test("cards that held a session up are named once they are over, the newest first, and those answered soon are not", () => {
  const { store, answered, report } = night();
  const id = answered("Release", "Shipped.");
  const add = (summary: string, askedAt: number, endedAt: number | null, ending: string | null) => {
    store.addCard({ id: summary, sessionId: id, tool: "Bash", summary, toolUseId: null, askedAt });
    store["db"].run("UPDATE cards SET ended_at = ?, ending = ? WHERE id = ?", [endedAt, ending, summary]);
  };
  add("the evening before", LEFT - 3 * HOUR, LEFT - HOUR, "allowed");
  add("asked before, answered since", LEFT - HOUR, LEFT + HOUR, "allowed");
  add("soon", LEFT + HOUR, LEFT + HOUR + MINUTE, "allowed");
  add("cut off", LEFT + 2 * HOUR, LEFT + 2 * HOUR + MINUTE, "cut_off");
  add("still waits", LEFT + 3 * HOUR, null, null);

  expect(report().cards.map((card) => card.summary)).toEqual(["cut off", "asked before, answered since"]);
  expect(report().cards[0]).toMatchObject({ sessionId: id, title: "Release", tool: "Bash", ending: "cut_off" });
});
