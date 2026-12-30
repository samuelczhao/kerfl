import { heldUp, type CardRecord } from "./cards.ts";
import { clock, duration } from "./clock.ts";
import { EDIT_TOOLS, PROPOSAL_LIFETIME_MS, STOPPED, type ApprovalRequest, type Engine } from "./engine.ts";
import { finishLineStatus, saysBlocked } from "./finish-line.ts";
import { permissionViews, type PermissionView } from "./permissions.ts";
import { keepEnd } from "./reports.ts";
import { reviewStatus } from "./review.ts";
import { signInViews, type SignInView } from "./sign-ins.ts";
import { truncate } from "./spawn.ts";
import type { Store } from "./store.ts";
import { waitWords } from "./todos.ts";
import type { Message, Session, SessionItem, TodoItem, TodoStatus } from "./types.ts";

/** What the report sorts sessions by: what the user has to do about them, in the order it shows them. */
export const REPORT_GROUPS = ["needs_you", "stuck", "finished", "working"] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

/** Which group a session counts for when more than one fits, first to last: work that still goes on is not finished. */
const PRECEDENCE: ReportGroup[] = ["needs_you", "stuck", "working", "finished"];

/** How far back something from before the report's start may lie to be named as still waiting. */
export const EARLIER_MS = 7 * 24 * 60 * 60 * 1000;
/** A longer gap between two signs of work is taken for a wait, on usage or on the user, and not counted as work. */
export const LONGEST_STEP_MS = 60 * 60 * 1000;
/** How far before a sub-session's stop its lead's call for it may lie, since an agent takes a moment to end. */
const STOP_TAKES_MS = 60 * 1000;
const LAST_WORDS_CHARS = 500;
const REASON_CHARS = 300;
const NAMED = 3;

type Proposal = Extract<SessionItem, { kind: "proposal" }>;
type NextStep = Extract<SessionItem, { kind: "next_step" }>;

/** What one session did since the report's start, and where it stands. */
export interface ReportSession {
  id: string;
  title: string;
  group: ReportGroup;
  /** Where it stands, in a sentence or two. */
  state: string;
  /** When it came to stand there, in ms. */
  at: number;
  /** What its agent said is now true and what is not done or checked, when it last wrapped up. */
  recap: string | null;
  /** The end of its last reply, when the recap does not cover it: it came later, asks something, or there is no recap. */
  lastWords: string | null;
  /** What waits on the user and can be answered from the report. */
  approvals: ApprovalRequest[];
  /** The question a lead ended on, with the answers it offers; `text` is null when the question is in its last words. */
  ask: { text: string | null; actions: string[] } | null;
  proposals: Proposal[];
  /** What its to-do list has for the user to do. */
  forUser: TodoItem[];
  /** Whether its last turn failed and can be tried again. */
  canRetry: boolean;
  /** Whether its last turn was stopped, by the user or by its lead, and nothing was said since. */
  stopped: boolean;
  /** Where its finish line, its review and its to-do list stand; `ok` is false for what is not done or not checked. */
  checks: { text: string; ok: boolean }[];
  /** When its running turn started, in ms, or null while it is idle. */
  runningSince: number | null;
  /** About how long it worked since the report's start, in ms. */
  workedMs: number;
  /** How many files its agent edited with its own tools since then. */
  filesEdited: number;
  /** The accounts its replies since then came from, in order; more than one when it switched. */
  accounts: string[];
  /** Whether its folder is a worktree of its own, so that what git says about it is about this session. */
  ownFolder: boolean;
  archived: boolean;
}

/** A lead session with the sub-sessions that did something, whose state counts for its group. */
export interface ReportEntry {
  group: ReportGroup;
  lead: ReportSession;
  /** The most urgent first. */
  subs: ReportSession[];
  /** About how long anyone in the family worked, in ms; two at the same time count once. */
  workedMs: number;
  /** How many files the family edited, all told. */
  filesEdited: number;
}

/** A session with nothing new that waited on the user, or was stuck, before the report's start, with what its whole family's lists have for them. */
export interface EarlierSession extends Pick<ReportSession, "id" | "title" | "state" | "at"> {
  /** Each with the session whose list it is on. */
  forUser: (TodoItem & { sessionId: string })[];
}

export interface MorningReport {
  /** The time the report covers, in ms. */
  since: number;
  until: number;
  /** When the user last sent a message to any session after `since`, in ms, or null when they did not. */
  lastSentAt: number | null;
  /** The command-line sign-ins that have run out, whenever that was, for the user to renew. */
  signIns: SignInView[];
  /** The macOS permissions that computer use is missing, whenever that was noticed, for the user to repair. */
  permissions: PermissionView[];
  /** In the order of `REPORT_GROUPS`, and within a group the one to look at first on top. */
  entries: ReportEntry[];
  /** Sessions with nothing new that have waited on the user, or been stuck, since before the report's start. */
  earlier: EarlierSession[];
  /** Cards that held a session up and are over since the report's start, the newest first. One that still waits is in its entry. */
  cards: CardRecord[];
}

/** Whether a reply's last sentence is a question, as far as its question mark tells. */
export function endsWithQuestion(reply: string): boolean {
  return /\?[\s*_)"”]*$/.test(reply);
}

/** What the report asks the engine about a session as it is now. */
export type ReportEngine = Pick<Engine, "activity" | "failedAt" | "usageWait" | "runningSince" | "quietFor" | "doing" | "pendingApprovals" | "hasTerminal" | "wakeUps">;

/** One thing that is the case for a session. `live` when it holds now, whenever it began. */
interface Standing {
  group: ReportGroup;
  /** Which comes first in its group. */
  rank: number;
  text: string;
  at: number;
  live: boolean;
}

type Span = [start: number, end: number];

interface Look {
  session: Session;
  report: ReportSession;
  top: Standing;
  spans: Span[];
  files: Set<string>;
  /** Whether anything happened since the report's start, or something still goes on. */
  active: boolean;
}

/** The last paragraphs of a reply, as many as fit, since that is where agents say how it ended. */
function closingWords(text: string): string {
  const paragraphs = text.replace(/^```.*$/gm, "").trim().split(/\n\s*\n/);
  let words = paragraphs.pop() ?? "";
  while (paragraphs.length > 0 && words.length + paragraphs.at(-1)!.length + 2 <= LAST_WORDS_CHARS) words = `${paragraphs.pop()}\n\n${words}`;
  return keepEnd(words, LAST_WORDS_CHARS);
}

function blockedOn(reply: string): string {
  const [, need = ""] = /BLOCKED[*_]*:[ \t]*(.*)/i.exec(reply) ?? [];
  return need ? `Blocked: ${truncate(need, REASON_CHARS)}` : "Blocked.";
}

/**
 * The stretches in which a session worked, from the times of its messages and steps. The time before a message to it
 * does not count, since it was idle then, and neither does a gap too long for one step.
 */
function workSpans(messages: Message[], steps: { createdAt: number }[], since: number, workingUntil: number | null): Span[] {
  const signs = [
    ...messages.filter(({ role }) => role !== "system").map(({ role, createdAt }) => ({ at: createdAt, starts: role !== "assistant" })),
    ...steps.map(({ createdAt }) => ({ at: createdAt, starts: false })),
    ...(workingUntil === null ? [] : [{ at: workingUntil, starts: false }]),
  ].sort((a, b) => a.at - b.at);
  let from = since;
  return signs.flatMap(({ at, starts }): Span[] => {
    const span: Span = [from, at];
    from = at;
    return starts || span[1] - span[0] > LONGEST_STEP_MS ? [] : [span];
  });
}

/** How much time the spans cover together. */
function covered(spans: Span[]): number {
  let total = 0;
  let end = 0;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return total;
}

/** The first few of some items in a line, with a mark when there are more. */
function named(items: string[]): string {
  return `${items.slice(0, NAMED).join("; ")}${items.length > NAMED ? "; …" : "."}`;
}

/** What an idle session's list has open, in lines. What was put off for later is not open, and what is for the user stands apart. */
function openSteps(todos: TodoItem[]): string[] {
  const texts = (...statuses: TodoStatus[]) => todos.filter((item) => statuses.includes(item.status)).map((item) => item.text);
  const left = texts("pending", "in_progress");
  const waiting = todos.filter((item) => item.status === "waiting").map((item) => `${item.text}, ${waitWords(item)}`);
  return [
    ...(left.length > 0 ? [`${left.length} of ${left.length + texts("done").length} steps not done: ${named(left)}`] : []),
    ...(waiting.length > 0 ? [`Waiting: ${named(waiting)}`] : []),
  ];
}

/**
 * The stop that is the last thing in a session's conversation after message `seq`, with who did it in words; null when
 * there is none. A lead's call to stop its sub-session is among the lead's steps. Some agents' steps do not say which
 * session a call was for, and then nobody is named.
 */
function lastStop(store: Store, { id, parentId }: Session, seq: number): { at: number; text: string } | null {
  const stop = store.messagesAfter(id, seq).findLast(({ role, text }) => role === "system" && text === STOPPED);
  if (!stop) return null;
  const at = stop.createdAt;
  const calls = parentId ? store.stepsSince(parentId, at - STOP_TAKES_MS) : [];
  const byLead = calls.some((call) => call.createdAt <= at && call.name.endsWith("stop_session") && call.summary.includes(id));
  const text = byLead ? "Its lead stopped it before it was done." : parentId ? "Stopped before it was done." : "You stopped it before it was done.";
  return { at, text };
}

/** Reads what a session did since `since` and where it stands at `now`. */
function lookAt(store: Store, engine: ReportEngine, session: Session, isLead: boolean, since: number, now: number): Look {
  const { id } = session;
  const items = store.listItems(id);
  const messages = store.messagesSince(id, since);
  const steps = store.stepsSince(id, since);
  const todos = store.getTodos(id);
  const forUser = todos.filter((item) => item.status === "needs_user");
  const last = store.lastMessage(id);
  const reply = store.lastMessage(id, "assistant");
  const askedByUser = store.lastMessage(id, "user")?.seq ?? 0;
  const asked = Math.max(askedByUser, store.lastMessage(id, "note")?.seq ?? 0);

  const approvals = engine.pendingApprovals(id);
  const runningSince = engine.runningSince(id);
  const usageWait = engine.usageWait(id);
  const quietFor = runningSince === null || approvals.length > 0 || usageWait ? null : engine.quietFor(id);
  const working = runningSince !== null && approvals.length === 0 && !usageWait && quietFor === null;
  const idle = runningSince === null && !usageWait;

  // A box from before the user's last message is answered, as under the conversation itself.
  const step = items.findLast((item): item is NextStep => item.kind === "next_step" && item.afterSeq >= askedByUser);
  // An agent wraps up right before it closes its turn, so the first message after a recap is still what the recap is about.
  const sinceStep = step ? store.messagesAfter(id, step.afterSeq).filter(({ role }) => role !== "system") : [];
  const replyIsNewer = !step || sinceStep.slice(1).some(({ role }) => role === "assistant");
  const proposals = items.filter((item): item is Proposal => item.kind === "proposal" && item.status === "open" && now - item.createdAt < PROPOSAL_LIFETIME_MS);
  const failed = idle && (Boolean(last?.error) || engine.activity(id) === "failed");
  const cutOff = idle && !failed ? lastStop(store, session, Math.max(asked, reply?.seq ?? 0)) : null;
  // In a terminal it may have gone on since; the conversation has that only once the terminal is closed.
  const stop = engine.hasTerminal(id) ? null : cutOff;
  // A sub-session's questions go to its lead with its report, so only a lead's are for the user.
  let ask: ReportSession["ask"] = null;
  if (isLead && idle && step?.ask) ask = { text: step.ask, actions: step.actions };
  else if (isLead && idle && !failed && !cutOff && reply && reply.seq > asked && endsWithQuestion(reply.text)) ask = { text: null, actions: [] };
  const lastAt = Math.max(session.createdAt, last?.createdAt ?? 0);

  const standings: Standing[] = [];
  const stands = (group: ReportGroup, rank: number, text: string, at: number, live = false) => standings.push({ group, rank, text, at, live });
  const [approval] = approvals;
  if (approval) {
    const text = approval.questions ? "Has a question for you." : approval.plan !== undefined ? "Has a plan for you to approve." : "Waits for your yes to go on.";
    stands("needs_you", 0, text, approval.createdAt, true);
  }
  if (engine.activity(id) === "waiting_for_model_choice") stands("needs_you", 1, "Out of usage. Pick another model for it to carry on.", lastAt, true);
  if (ask?.text) stands("needs_you", 2, "Has a question for you.", step!.createdAt);
  else if (ask) stands("needs_you", 3, "Its last reply ends with a question.", reply!.createdAt);
  if (forUser.length > 0) stands("needs_you", 4, `Has ${forUser.length === 1 ? "something" : `${forUser.length} things`} for you to do.`, Math.min(...forUser.map((item) => item.since)));
  if (proposals.length > 0) {
    const what = proposals.length === 1 ? "a task" : `${proposals.length} tasks`;
    stands("needs_you", 5, `Proposed ${what} for you to start or dismiss.`, proposals.at(-1)!.createdAt);
  }

  if (failed) stands("stuck", 0, `Its last turn failed.${last?.error ? ` ${truncate(last.text, REASON_CHARS)}` : ""}`, engine.failedAt(id) ?? lastAt);
  else if (stop && isLead) stands("stuck", 4, stop.text, stop.at);
  // Whoever stopped a sub-session knows, so it does not make the lead's entry stuck.
  else if (stop) stands("finished", 0, stop.text, stop.at);
  else if (idle && session.finishLine?.state === "gave_up") stands("stuck", 1, "Stopped short of its finish line.", lastAt);
  else if (idle && !isLead && reply && reply.seq > asked && saysBlocked(reply.text)) stands("stuck", 1, blockedOn(reply.text), reply.createdAt);
  if (quietFor !== null) {
    const doing = engine.doing(id);
    stands("stuck", 2, `Has shown nothing for ${duration(quietFor)}${doing ? `, while ${doing}` : ""}. It may be stuck.`, now - quietFor, true);
  }
  if (usageWait) stands("stuck", 3, `Out of usage. Continues by itself at ${clock(usageWait.until, now)} on ${usageWait.account}.`, lastAt, true);

  if (working) {
    const current = todos.find((item) => item.status === "in_progress")?.text;
    const doing = session.review?.state === "reviewing" ? "a reviewer is looking at its work" : engine.doing(id);
    stands("working", 0, `Working${current ? ` on “${truncate(current, REASON_CHARS)}”` : ""}${doing ? `${current ? ", " : ": "}${doing}` : ""}.`, runningSince, true);
  } else if (idle && !failed) {
    const [wakeUp] = engine.wakeUps(id);
    if (engine.hasTerminal(id)) stands("working", 1, "Open in the terminal. What is said there comes into the chat once the terminal is closed.", lastAt, true);
    if (wakeUp) stands("working", 2, `Wakes itself at ${clock(wakeUp.at, now)}: ${truncate(wakeUp.label ?? wakeUp.note, REASON_CHARS)}`, wakeUp.createdAt, true);
  }
  if (standings.length === 0) stands("finished", 0, "Finished.", lastAt);
  standings.sort((a, b) => PRECEDENCE.indexOf(a.group) - PRECEDENCE.indexOf(b.group) || a.rank - b.rank);
  const top = standings[0]!;

  const checks: ReportSession["checks"] = [];
  const line = session.finishLine;
  if (line && (idle || line.state !== "open")) checks.push({ text: finishLineStatus(line), ok: line.state === "met" });
  if (session.review && idle) checks.push({ text: reviewStatus(session.review), ok: session.review.state === "passed" });
  if (idle) checks.push(...openSteps(todos).map((text) => ({ text, ok: false })));

  const spans = workSpans(messages, steps, since, working ? now : null);
  const files = new Set(steps.filter((taken) => EDIT_TOOLS.has(taken.name)).map((taken) => taken.summary));
  const ranOn = messages.flatMap((message) => (message.role === "assistant" && message.accountId ? [message.accountId] : []));
  const report: ReportSession = {
    id,
    title: session.title,
    group: top.group,
    state: [...standings.map((standing) => standing.text), ...(session.archivedAt ? ["Archived since."] : [])].join(" "),
    at: top.at,
    recap: step?.recap ?? null,
    lastWords: reply && (replyIsNewer || ask?.text === null) ? closingWords(reply.text) || null : null,
    approvals,
    ask,
    proposals,
    forUser,
    canRetry: failed,
    stopped: stop !== null,
    checks,
    runningSince,
    workedMs: covered(spans),
    filesEdited: files.size,
    accounts: ranOn.filter((account, index) => account !== ranOn[index - 1]),
    ownFolder: session.branch !== null,
    archived: session.archivedAt !== null,
  };
  const active = messages.length + steps.length > 0 || items.some((item) => item.createdAt >= since) || standings.some((standing) => standing.live);
  return { session, report, top, spans, files, active };
}

/**
 * What a sub-session's state means for its lead's entry, or null when it means nothing. What only the user can answer,
 * and work that goes on or cannot go on, always counts. A sub-session that ended badly counts only once its lead is
 * idle: a lead at work was told of it and deals with it. One that was archived is dealt with.
 */
function countsAs(sub: Look, leadIsIdle: boolean): Standing | null {
  if (sub.session.archivedAt || sub.top.group === "finished") return null;
  return sub.top.group === "stuck" && !sub.top.live && !leadIsIdle ? null : sub.top;
}

/**
 * Builds the page on what every session did from `since` to `now`, both in ms: an entry per lead session, grouped by
 * what the user has to do. It uses only what KerfL has recorded, so it costs no request to a model. Reviewers'
 * sessions are left out, because their outcome shows with the work they reviewed, and so are archived leads.
 */
export function morningReport(store: Store, engine: ReportEngine, since: number, now = Date.now()): MorningReport {
  const sessions = store.listSessions().filter((session) => !session.reviewOf);
  const known = new Set(sessions.map((session) => session.id));
  const childrenOf = Map.groupBy(sessions, (session) => (session.parentId && known.has(session.parentId) ? session.parentId : null));
  const under = (id: string): Session[] => (childrenOf.get(id) ?? []).flatMap((child) => [child, ...under(child.id)]);
  const oldest = Math.min(since, now - EARLIER_MS);
  const forUser = store.todosForUser();
  const mayMatter = (session: Session) => session.updatedAt >= oldest || forUser.has(session.id) || engine.activity(session.id) !== "idle" || engine.hasTerminal(session.id) || engine.wakeUps(session.id).length > 0;

  const found: { entry: ReportEntry; top: Standing }[] = [];
  const earlier: MorningReport["earlier"] = [];
  for (const session of childrenOf.get(null) ?? []) {
    const below = under(session.id);
    if (session.archivedAt || ![session, ...below].some(mayMatter)) continue;
    const lead = lookAt(store, engine, session, true, since, now);
    const subs = below.filter(mayMatter).map((sub) => lookAt(store, engine, sub, false, since, now));
    const counted = [lead, ...subs].flatMap((look) => {
      const standing = look === lead ? lead.top : countsAs(look, lead.report.runningSince === null);
      return standing ? [{ look, standing }] : [];
    });
    counted.sort((a, b) => PRECEDENCE.indexOf(a.standing.group) - PRECEDENCE.indexOf(b.standing.group) || a.standing.rank - b.standing.rank);
    const { standing: top, look: first } = counted[0]!;

    if (![lead, ...subs].some((look) => look.active)) {
      // Whoever stopped a session and left it at that for a whole absence does not wait for it.
      const waits = top.group === "needs_you" || (top.group === "stuck" && !first.report.stopped);
      const todo = [lead, ...subs].flatMap((look) => (look.session.archivedAt ? [] : look.report.forUser.map((item) => ({ ...item, sessionId: look.session.id }))));
      // What an agent wrote down for the user to do stays until the agent takes it off, however long that is.
      if (waits && (now - top.at < EARLIER_MS || todo.length > 0)) earlier.push({ id: first.session.id, title: session.title, state: first.report.state, at: top.at, forUser: todo });
      continue;
    }
    const shown = subs.filter((sub) => sub.active || countsAs(sub, true)?.group === "needs_you" || countsAs(sub, true)?.group === "stuck");
    shown.sort((a, b) => PRECEDENCE.indexOf(a.top.group) - PRECEDENCE.indexOf(b.top.group) || a.top.rank - b.top.rank || b.top.at - a.top.at);
    const family = [lead, ...shown];
    const workedMs = covered(family.flatMap((look) => look.spans));
    const filesEdited = new Set(family.flatMap((look) => [...look.files])).size;
    found.push({ entry: { group: top.group, lead: lead.report, subs: shown.map((sub) => sub.report), workedMs, filesEdited }, top });
  }
  found.sort((a, b) => REPORT_GROUPS.indexOf(a.entry.group) - REPORT_GROUPS.indexOf(b.entry.group) || a.top.rank - b.top.rank || b.top.at - a.top.at);

  const sent = sessions.filter((session) => session.updatedAt >= since).map((session) => store.lastMessage(session.id, "user")?.createdAt ?? 0);
  const lastSentAt = Math.max(0, ...sent);
  return {
    since,
    until: now,
    lastSentAt: lastSentAt >= since ? lastSentAt : null,
    signIns: signInViews(store),
    permissions: permissionViews(store),
    entries: found.map(({ entry }) => entry),
    earlier: earlier.sort((a, b) => b.at - a.at),
    cards: store.cardsSince(since).filter(heldUp).reverse(),
  };
}
