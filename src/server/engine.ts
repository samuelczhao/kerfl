import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Work } from "./awake.ts";
import type { CardEnding } from "./cards.ts";
import { foundNoBrowser, NO_TOOL_SERVER, outOfReach, type ChromeFinder } from "./chrome.ts";
import { clock, duration } from "./clock.ts";
import type { Computer } from "./computer.ts";
import { SUB_SESSIONS_AT_ONCE, type Config } from "./config.ts";
import { checkChoice, modelAfterMove, smallModel, startingModel } from "./defaults.ts";
import { afterRound, CheckRuns, commandMissing, finishLineBrief, finishLineStatus, finishLineTerms, judgedTranscript, nextRoundText, saysBlocked } from "./finish-line.ts";
import { removedTip, type RemovedWorktree, type WorkFolder } from "./git.ts";
import { stopEarly } from "./early.ts";
import { gatewayOf, hasAuto, inPool, realModels } from "./gateway.ts";
import { isCommand, nextSameVendorAccount, unseenAt, withCatchUp } from "./handoff.ts";
import { accountFolder } from "./identity.ts";
import type { Notices } from "./notices.ts";
import type { PageReader } from "./page-reader.ts";
import { isPermissionNote, type Permissions } from "./permissions.ts";
import { memoryReminder, realPath } from "./real-paths.ts";
import { FINISHED_TURN, keepEnd, reportBody } from "./reports.ts";
import { ANSWERS_REVIEW, ASK_FOR_VERDICT, findingsText, readVerdict, reportedFindings, REVIEW_BRIEF, reviewRequest, reviewStatus } from "./review.ts";
import { chromeNews, chromeNote, sessionGuidance } from "./roles.ts";
import { hideSecretsIn, namesSecrets, withSecrets } from "./secrets.ts";
import { isSignInNote, type SignIns } from "./sign-ins.ts";
import { summarizeInput, truncate } from "./spawn.ts";
import type { Store, WaitingLists, WaitingTurn, WakeUp } from "./store.ts";
import { carriedOver, forUserInWords, newToLead } from "./todos.ts";
import { matters, REVIEW_NOTE, REVIEW_ROUNDS } from "./types.ts";
import { FOLDER_REMOVED, worktreeBranch, Worktrees, type ArchivedWorktrees, type Removal } from "./worktrees.ts";
import type {
  Access,
  Account,
  AccountIdentity,
  Attachment,
  AccountTrouble,
  AgentEvent,
  ChromeRoute,
  Driver,
  Effort,
  FinishLine,
  FinishVerdict,
  Message,
  QueuedMessage,
  Review,
  ReviewFinding,
  Session,
  SessionItem,
  SessionItemBody,
  SlashCommand,
  TerminalCommand,
  TodoItem,
  TodoStep,
  ToolCall,
  TurnOutcome,
  TurnRequest,
  TurnSetup,
  UnreadMessages,
  UsageReading,
  Vendor,
} from "./types.ts";

const CONTINUE_PROMPT =
  "The previous attempt at this turn was cut off before it finished. Continue the task from where it stopped.";
const PICK_UP_PROMPT =
  "Pick up this conversation: carry on with the most recent request above from where the previous agent stopped.";
const NOT_FROM_USER =
  "[The text above is from another KerfL session or from KerfL itself, not from the user. Act on it within what the user asked for; if it needs nothing from you, reply in one line.]";
const SIDE_QUESTION =
  "[Side question from the user. Answer it briefly from what you already know in this conversation. Do not use tools, do not change anything, and do not carry on with the task.]";
const SIDE_QUESTION_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LIMIT_MS = 60 * 60 * 1000;
const USAGE_CHECK_TIMEOUT_MS = 90 * 1000;
const MAX_DEPTH = 3;
const COMMAND_LIST_TTL_MS = 10 * 60 * 1000;
const COMMAND_LIST_TIMEOUT_MS = 30 * 1000;
/** What a conversation says where its turn was stopped, by the user or by the session's lead. */
export const STOPPED = "Stopped.";
/** How long a proposed task can still be started. */
export const PROPOSAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const REPORT_CHARS = 6000;
const JUDGE_TIMEOUT_MS = 60_000;
const REASON_CHARS = 600;
/** How long a working sub-session's agent shows nothing at all before its lead is told. */
export const QUIET_NOTICE_MS = 30 * 60 * 1000;
/** The same while a step or a background task of its runs, since a long command looks quiet and is not stuck. */
export const QUIET_IN_STEP_NOTICE_MS = 60 * 60 * 1000;
/** How long what a working sub-session put on its list for the user waits for its report to take it to its lead, before it goes there by itself. */
export const FOR_USER_HOLD_MS = 60 * 1000;
/** How long a reviewer may take for one look. Time the Mac sleeps or has no network does not count. */
export const REVIEW_LIMIT_MS = 60 * 60 * 1000;
/** The most quiet time one look adds. A longer gap between looks means the Mac slept, when no agent could show anything. */
const LONGEST_LOOK_MS = 60 * 1000;
/** How many wake-ups a session can have set at once, and how far ahead. */
export const MAX_WAKE_UPS = 5;
export const MAX_WAKE_MINUTES = 24 * 60;
const WAKE_NOTE_CHARS = 2000;
const WAKE_LABEL_CHARS = 60;
const APPROVAL_DETAIL_CHARS = 4000;
/** KerfL's own questions get more, so that the longest one about apps is shown whole: ten apps, each with its id and path. */
export const KERFL_ASK_CHARS = 8000;
/** How much is said of each sub-session at work to a lead that can start no more. */
const AT_WORK_CHARS = 160;

/** How an agent says it gave up because its API could not be reached, as when the Mac slept and lost the network. */
const UNREACHABLE_TEXT =
  /can't reach the api|cannot reach the api|unable to connect to (the )?api|connection error|fetch failed|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i;
/** How many times one turn carries on by itself after losing the network, before it stops and says so. */
const MAX_RECONNECTS = 3;
/**
 * While the network is down: the waits between checks that the API answers, each in turn and then the last
 * one again, and the most waiting before giving up. Waiting is counted in these steps, so hours the Mac spends
 * asleep do not use it up and a turn cut off overnight still carries on when the Mac wakes.
 */
const NETWORK_WAIT = { delaysMs: [15_000, 30_000, 60_000, 120_000, 300_000], budgetMs: 6 * 60 * 60 * 1000 };
const REACHABLE_TIMEOUT_MS = 10_000;
/**
 * While every account of a session's vendor is out of usage: how long after the soonest reset the session tries to
 * carry on, the least wait before the next try after one that found no usage, by how many did (then the last one
 * again), and how far ahead of the start of the wait a try may lie before the user is asked for another model. The
 * wait is made of steps, because timers stand still while the Mac sleeps and clocks do not, and an account may have
 * usage again before its reset.
 */
const USAGE_WAIT = { marginMs: 60_000, stepMs: 30_000, retryMs: [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000], budgetMs: 24 * 60 * 60 * 1000 };
/** Where each vendor's agent sends its requests, unless the account goes through a gateway. */
const API_URLS: Partial<Record<Vendor, string>> = { claude: "https://api.anthropic.com", codex: "https://api.openai.com" };

/**
 * Whether the API the account's agent talks to answers from this Mac now. Any HTTP reply counts, so the check
 * needs no login and uses no usage; only a failure to connect means the network is still out.
 */
export async function apiReachable(account: Account, signal: AbortSignal): Promise<boolean> {
  const api = API_URLS[account.vendor];
  if (!api) return true;
  try {
    await fetch(gatewayOf(await withSecrets(account))?.url ?? api, { method: "HEAD", signal: AbortSignal.any([signal, AbortSignal.timeout(REACHABLE_TIMEOUT_MS)]) });
    return true;
  } catch {
    return false;
  }
}

/** Waits `ms`, or less when `signal` aborts first; resolves false when it did. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolves once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export const AVAILABILITIES = ["ok", "limited", "logged_out"] as const;
export type Availability = (typeof AVAILABILITIES)[number];

export const SESSION_ACTIVITIES = ["working", "idle", "waiting_for_usage", "waiting_for_model_choice", "waiting_for_approval", "failed"] as const;
export type SessionActivity = (typeof SESSION_ACTIVITIES)[number];

export interface AccountStatus {
  id: string;
  vendor: Vendor;
  /** The login email when it is known, else the configured label, else the gateway it goes through, else the login folder. */
  label: string;
  email: string | null;
  plan: string | null;
  folder: string | null;
  availability: Availability;
  limitedUntil: number | null;
  /** The latest usage reading for the account, and when it was taken. */
  usage: (UsageReading & { checkedAt: number }) | null;
  /**
   * Set when the folder's saved login was issued for a different account than the email it shows, so turns
   * and usage readings belong to that other account: its email when another configured account has it,
   * else "another account".
   */
  runsAs: string | null;
  /** Where its requests go when that is a gateway and not the vendor itself, such as "openrouter.ai"; else null. */
  gateway: string | null;
  /** Whether sessions move to it and away from it by themselves. */
  inPool: boolean;
  /** Whether a session on it can have Auto. */
  hasAuto: boolean;
  /** What it really runs for each name in the model menu, "" for none picked; a name that is not in it means what it says. */
  models: Record<string, string>;
  /** The model a session the user starts on it begins with, by its name in the model menu, or null for what `models` has under "". */
  startsOn: string | null;
  /** The model that writes titles and suggested messages on it and judges finish lines, or null when its vendor's agent does none of that. */
  smallModel: string | null;
}

export const APPROVAL_DECISIONS = ["allow", "allow_always", "deny"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/** An action an agent wants to take that is waiting for the user's yes or no. */
/** One question from Claude's AskUserQuestion tool. */
export interface AgentQuestion {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

/**
 * Something the agent is waiting on the user for: permission for a tool call, answers to its questions
 * (`questions`), or a go-ahead for its plan (`plan`).
 */
export interface ApprovalRequest {
  id: string;
  sessionId: string;
  tool: string;
  summary: string;
  detail: string;
  /** False for tools too broad to approve once and for all, such as a shell, and for a question of KerfL's own that offers no such choice. */
  canAlwaysAllow: boolean;
  /** Set for a question KerfL asks itself: the words on its allow and "always" buttons. */
  allowLabel?: string;
  alwaysLabel?: string;
  questions?: AgentQuestion[];
  plan?: string;
  createdAt: number;
}

export type ApprovalAnswer = { behavior: "allow"; updatedInput?: Record<string, unknown>; always?: boolean } | { behavior: "deny"; message: string };

/**
 * A question KerfL puts to the user itself rather than one Claude Code asks: it is asked whatever the session's
 * access, `detail` is what the card shows, and choosing `alwaysLabel` resolves with `always` for the caller to keep.
 * Without an `alwaysLabel` the card offers no such choice.
 */
export interface KerflAsk {
  detail: string;
  allowLabel: string;
  alwaysLabel?: string;
}

/** Where a session in plan mode goes once its plan is approved, as the Claude app leaves plan mode on approval. */
const afterPlan = (account: Account): Access => (hasAuto(account) ? "auto" : "ask");
const TITLE_TIMEOUT_MS = 30_000;

/** Tools that change files, by the names Claude Code uses and the one KerfL gives Codex's file changes. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** A message as the agent is given it: one from another session says that it is not the user speaking. */
function asGiven(role: Message["role"], text: string): string {
  return role === "note" ? `${text}\n\n${NOT_FROM_USER}` : text;
}

/** How a message to a sub-session from its lead begins. */
const FROM_PARENT = "[Message from the parent session ";

/** Told to the agent that takes over when background tasks stopped with the attempt before it. */
function lostTasksNote(count: number): string {
  const tasks = count === 1 ? "1 background task" : `${count} background tasks`;
  return `The previous attempt had ${tasks} running, which stopped with it and will not report back. Check how far that work got, and start again what you still need.`;
}

function tokenCount(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

/** The note left in a conversation where it was summarized to free context. */
export function compactedNote(byUser: boolean, before: number | null, after: number | null): string {
  const sizes = before && after ? ` (${tokenCount(before)} → ${tokenCount(after)} tokens)` : "";
  return byUser ? `Conversation compacted${sizes}.` : `The conversation was getting long, so it was compacted${sizes}.`;
}

const COMPACTED_NOTE = /^(Conversation compacted|The conversation was getting long, so it was compacted)\b/;

/** What a card asks of the user, as in "waits for the user to …". */
function wantedOfUser(request: ApprovalRequest): string {
  if (request.questions) return `answer its question: ${request.summary}`;
  if (request.plan !== undefined) return `approve its plan: ${request.summary}`;
  return `approve ${request.tool}${request.summary ? `: ${request.summary}` : ""}`;
}

/** Ends what a lead is told of a sub-session's list, so that the user is asked once and where they look first. */
const ANSWER_OR_PASS_ON =
  "Answer it with send_message if the user has already settled it or left it to you. Else put it on your own list as needs_user with the same detail, links, files and answers, and pass the user's answer on.";

/** Ends what a lead is told of an item it already has, so that its own list does not get a second one beside the old. */
const UPDATE_YOUR_OWN =
  "What you put on your own list for this, change there to the same detail, links, files and answers; do not add a second item. If the user has already settled it as it is now, or left it to you, answer it with send_message instead.";

/** Ends each notice to a lead that its sub-session waits on the user. */
const LEAVE_IT_RUNNING = "It is not stuck: only the user can answer that, in KerfL, and its turn goes on once they do. Leave it running.]";

function contextInWords(session: Session): string | null {
  const { contextUsed: used, contextWindow: window } = session;
  if (!used) return null;
  return window ? `${Math.round((used / window) * 100)}% full (${tokenCount(used)} of ${tokenCount(window)} tokens)` : `${tokenCount(used)} tokens`;
}

/** Tools that run any command at all, too broad to allow once and for all. */
const SHELL_TOOLS = new Set(["Bash", "Terminal"]);

/** Tools that ask the user something rather than act, so they reach the user whatever the session's access. */
const USER_INPUT_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

function agentQuestions(input: unknown): AgentQuestion[] | undefined {
  const raw = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry: any) => ({
    question: String(entry?.question ?? ""),
    header: String(entry?.header ?? ""),
    options: (Array.isArray(entry?.options) ? entry.options : []).map((option: any) => ({
      label: String(option?.label ?? ""),
      description: String(option?.description ?? ""),
    })),
    multiSelect: Boolean(entry?.multiSelect),
  }));
}

/** What an open page is told about a session. Each one carries `n`, its place in the session's stream, which goes up across restarts too. */
export type UiEvent = (
  | { kind: "message"; message: Message }
  | { kind: "approval"; request: ApprovalRequest }
  | { kind: "approval_resolved"; id: string }
  /** The tools the user always allowed in the session, after one was added or taken back. */
  | { kind: "always_allowed"; tools: string[] }
  | { kind: "agent"; event: AgentEvent }
  /** `since` is when the running turn started, in ms; null while idle. */
  | { kind: "state"; running: boolean; session: Session; terminal?: boolean; since?: number | null }
  | { kind: "needs_switch"; detail: string; options: AccountStatus[] }
  | { kind: "queue"; messages: QueuedMessage[] }
  /** The user's messages that the agent at work has not read yet, by `seq`, each time they change. */
  | { kind: "unread"; seqs: number[] }
  /** The user took a message back that the agent had not read, so it is no longer in the conversation. */
  | { kind: "taken_back"; seq: number }
  | { kind: "todos"; items: TodoItem[] }
  | { kind: "item"; item: SessionItem }
  /** The session's shell was opened or used by its agent, so the side panel should show it. */
  | { kind: "shell" }
  /** The session's worktree folder was removed or made again, so what the page knows of the folder is out of date. */
  | { kind: "folder" }
  | { kind: "accounts"; accounts: AccountStatus[] }
) & { n?: number };

/** A driver that can make a conversation begun under one account resumable under another of the same vendor. */
export interface AdoptingDriver extends Driver {
  adoptSession(nativeSessionId: string, from: Account, to: Account): Promise<boolean>;
}

interface OpenCard {
  request: ApprovalRequest;
  settle: (answer: ApprovalAnswer, ending: CardEnding) => void;
  /** How long it has waited while the Mac was awake, counted only when there is a limit to it. */
  waitedMs: number;
}

interface OpenTerminal {
  vendor: Vendor;
  accountId: string;
  nativeSessionId: string | null;
  catchUp: string | null;
  openedAt: number;
  closing?: Promise<void>;
}

/** Why a session on an account that is not in the pool goes to no other one. */
const ONLY_BY_HAND = "This account is kept out of the pool, so the session does not leave it by itself.";
const TERMINAL_IS_OPEN = "This session is open in the terminal. Type there, or close the terminal first.";
const TERMINAL_CONTINUE =
  "The account you were running on ran out of usage, so you are now on another one. Carry on with the last request from where it stopped.";
const TERMINAL_PICK_UP = "You are now open in a terminal. Say in one line that you are caught up, then wait for the user.";

export interface EngineOptions {
  /** Snapshots a working folder before a change of vendor; returns the ref it saved, or null. */
  checkpoint?: (cwd: string, name: string) => Promise<string | null>;
  /** The tool server a session's agent is offered, which is how it starts and talks to sub-sessions. */
  toolServerUrl?: (sessionId: string, options?: { refuseCalls: boolean }) => string | null;
  /** Where a session's scripts send notifications for the user. */
  notifyUrl?: (sessionId: string) => string;
  /** The notifications agents and their scripts send the user. */
  notices?: Notices;
  createWorktree?: (cwd: string, path: string, branch: string, start?: string) => Promise<void>;
  /** Removes a worktree and its branch unless that would lose work; returns why it was kept, or null when it is gone. */
  removeWorktree?: (path: string, branch: string) => Promise<string | null>;
  /** Reports who an account is logged in as. */
  identify?: (account: Account) => Promise<AccountIdentity>;
  /** Where KerfL makes worktrees, and removes those of archived sessions. */
  worktreeRoot?: string;
  /** Reads what a review needs to know of a working folder's git repository, or null outside one. */
  workFolder?: (cwd: string) => Promise<WorkFolder | null>;
  /** Computer use on this Mac, served to every session's agent. */
  computer?: Computer;
  /** Reads web pages that need no sign-in, served to every session's agent. */
  pages?: PageReader;
  /** Finds the Claude login that the user's Chrome is signed in to. Without it every session has only its own way there. */
  chrome?: ChromeFinder;
  /** Tells the user, and the sessions that ran into it, of a command-line sign-in that has run out. */
  signIns?: SignIns;
  /** Shows the user a macOS permission that computer use is missing, and tells the sessions that wait for it when it works. */
  permissions?: Permissions;
  /** Whether the Mac has no room for work that may turn out not to be needed. */
  isMacBusy?: () => Promise<boolean>;
  /** The shell each session can open in the side panel, which its agent can read and type into. */
  shell?: ShellPort;
  /** Whether the account's API answers now; a turn cut off by lost network waits for this. Defaults to `apiReachable`. */
  apiReachable?: (account: Account, signal: AbortSignal) => Promise<boolean>;
  /** How long to wait between those checks and in all, in ms, in place of the defaults. */
  networkWait?: { delaysMs: number[]; budgetMs: number };
  /** How many of one session's sub-sessions can be at work at the same time, in place of `SUB_SESSIONS_AT_ONCE`. */
  subSessionsAtOnce?: number;
  /** How many minutes a card that asks for a step waits before KerfL answers no to it. Left out, there is no limit. */
  approvalWaitMinutes?: number | null;
  /** How a session waits for an account to have usage again, in place of `USAGE_WAIT`. */
  usageWait?: { marginMs: number; stepMs: number; retryMs: number[]; budgetMs: number };
}

/** What the user chose for a new session; the rest is KerfL's usual choice. */
export interface NewSession {
  cwd: string;
  vendor?: Vendor;
  accountId?: string;
  /** Null for the account's own default. Left out, it is the model such sessions start on. */
  model?: string | null;
  effort?: Effort | null;
  access?: Access;
}

/** The small jobs KerfL has a small model do for a session, by the driver's name for each. */
type SmallJob = "nameSession" | "suggestNext" | "judgeFinish";

/** A session's shell in the side panel, as its agent reaches it. */
export interface ShellPort {
  /** The shell's last `lines` lines as plain text, or null when the session has no shell open. */
  read(sessionId: string, lines: number): string | null;
  /** Types `command` and Return into the session's shell, opening one first if needed. */
  run(sessionId: string, command: string): void;
  /** Ends the session's shell with everything running in it, and resolves once it is gone. */
  close(sessionId: string): Promise<void>;
}

/** Refuses to archive or delete a session while it, or one of its sub-sessions, is in use. */
export class SessionBusyError extends Error {
  readonly status = 409;

  constructor() {
    super("Stop it first: this session or one of its sub-sessions is working or has a terminal open.");
  }
}

/** What deleting a session did: the ids that are gone, and the worktree folders that stayed, each with the reason. */
export interface DeletedSessions {
  deleted: string[];
  kept: { path: string; reason: string }[];
  /** Branches git does not count as merged whose folders were removed when the sessions were archived. */
  keptBranches?: string[];
}

/** What someone reads when a session cannot start because its folder is gone, and not by KerfL's doing. */
function folderMissing(cwd: string): string {
  return `The folder this session works in, ${cwd}, does not exist any more, so no agent can start there.`;
}

/** Whether a review has its outcome, so that only new work calls for another. */
function reviewOver(review: Review): boolean {
  return review.state === "passed" || review.state === "findings" || review.state === "failed";
}

export interface ChildRequest {
  title: string;
  prompt: string;
  cwd?: string;
  worktree?: boolean;
  /** What to run it on, each left out for the usual choice; checked against what KerfL offers. */
  model?: string;
  effort?: string;
  vendor?: string;
  finishLine?: FinishLine | null;
  /** Set to have its work reviewed before each report, by the given vendor's agent or else by its own vendor's. */
  review?: { vendor: string | null } | null;
}

export interface FamilyMember {
  id: string;
  title: string;
  relation: "parent" | "child";
  activity: SessionActivity;
  /** What it is doing, in words, with the reason when its last turn failed. */
  state: string;
  /** How long ago its agent last showed anything, or a message reached it. */
  lastActivity: string;
  vendor: Vendor;
  model: string;
  effort: string;
  account: string;
  /** How close its conversation is to being compacted after its last answer, or null before that is known. */
  context: string | null;
  cwd: string;
  branch: string | null;
  /** What its to-do list has for the user, with all each item carries, or null when it has nothing. */
  forUser: string | null;
  lastReply: string | null;
}

interface AccountState {
  limitedUntil: number | null;
  loggedOut: boolean;
  usage: AccountStatus["usage"];
}

/** What a running turn's agent is seen to do, for telling one that works quietly from one that is stuck. */
interface TurnWatch {
  /** When it last showed anything, in ms, and how long it has been quiet while the Mac was awake. */
  activeAt: number;
  quietMs: number;
  /** Whether its lead was told of this quiet stretch. */
  told: boolean;
  /** How long the turn has run while the Mac was awake and online. */
  awakeMs: number;
  /** Its steps still running, oldest first. */
  steps: Map<string, { name: string; summary: string; createdAt: number }>;
  backgroundTasks: number;
  /** Waiting for the network to come back, which it does by itself. */
  offline: boolean;
}

type TurnOrigin = "user" | "session";
type AttemptEnd = "ok" | "stopped" | "failed" | "waiting_for_model_choice";
/** Where an attempt left off when its account could not go on; `unread` are messages its agent was sent but never read. */
/** What waits in a session's queue as the one message it goes out as, with the files of all of it. */
const asOne = (queued: QueuedMessage[]): QueuedMessage => ({ text: queued.map(({ text }) => text).join("\n\n"), attachments: queued.flatMap(({ attachments }) => attachments) });

/** A message put into a running turn, with the id its agent knows it by. */
interface Steered {
  id: string;
  message: Message;
}

interface CutOff {
  producedOutput: boolean;
  lostTasks: number;
  unread: Message[];
}
const NOTHING_DONE: CutOff = { producedOutput: false, lostTasks: 0, unread: [] };
/**
 * `offline` carries the error when the attempt was cut off because its API could not be reached; it is retried on the
 * same account. `usedUp` says that no account of the vendor can go on now.
 */
type AttemptResult = { retry: CutOff; offline?: string; usedUp?: boolean } | { end: AttemptEnd };

/** A running turn that waits for an account to have usage again. */
interface UsageWait {
  until: number;
  accountId: string;
  /** Ends the wait because the user moves the session elsewhere; the turn goes on there once `moved` resolves. */
  leave(moved: Promise<void>): void;
}

/** What a turn goes on with when its finish line is not met, or its work has findings to answer. */
interface NextRound {
  prompt: string;
  promptSeq: number;
  attachments: Attachment[];
}

/**
 * Runs turns for sessions and decides what happens when an account cannot continue: another account of
 * the same vendor takes over on its own, while a move to a different vendor always waits for the user.
 * A session may start sub-sessions; each reports back to its parent when a turn the family started ends.
 */
export class Engine {
  private readonly accountState = new Map<string, AccountState>();
  private readonly commandLists = new Map<string, { at: number; list: Promise<SlashCommand[]> }>();
  private readonly subscribers = new Map<string, Set<(event: UiEvent) => void>>();
  private readonly changeListeners = new Set<() => void>();
  private readonly running = new Map<string, AbortController>();
  private readonly startedAt = new Map<string, number>();
  private readonly accessSetters = new Map<string, (access: Access) => boolean>();
  private readonly live = new Map<string, AgentEvent[]>();
  private readonly eventCounts = new Map<string, number>();
  /**
   * Where the counts of events start: the time in ms, which is above any count from before a restart. A page that was open
   * meanwhile compares the two, and from a lower count it would take what the new engine answers for old news.
   */
  private readonly firstEventCount = Date.now();
  /** For a running turn whose agent can read more input, hands it another user message. */
  private readonly steering = new Map<string, NonNullable<Parameters<NonNullable<TurnRequest["onSteerable"]>>[0]>>();
  /** What can be done with a message put into a running turn until its agent has read it. */
  private readonly unreadMessages = new Map<string, UnreadMessages>();
  /** The messages that wait for the agent at work to read them, or for the one that takes its turn over. */
  private readonly unread = new Map<string, Message[]>();
  /** The same by the ids in `steered`, as the agent's program last said. */
  private readonly unreadIds = new Map<string, string[]>();
  /** The messages handed into each running attempt, oldest first. */
  private readonly steered = new Map<string, Steered[]>();
  private readonly inbox: WaitingLists<string>;
  /** Sessions whose agent has answered everything and only waits on background tasks, so it can take what is in `inbox`. */
  private readonly onlyWaiting = new Set<string>();
  /** Messages the user sent while a turn was running, sent together as the next turn. */
  private readonly queued: WaitingLists<QueuedMessage>;
  private readonly waiting = new Set<string>();
  /** The sub-sessions being made right now, by the session that asked for them. */
  private readonly starting = new Map<string, { title: string }[]>();
  /** Running turns that wait for an account to have usage again. */
  private readonly usageWaits = new Map<string, UsageWait>();
  /** Usage checks under way, by account. */
  private readonly usageReadings = new Map<string, Promise<TurnOutcome | null>>();
  private readonly watches = new Map<string, TurnWatch>();
  /** Working sub-sessions that may have put something on their list for the user, and since when their lead does not know. */
  private readonly heldForLead = new Map<string, number>();
  private lookedAt = Date.now();
  /** Sessions whose last turn failed, and when it ended. */
  private readonly failed = new Map<string, number>();
  private readonly terminals = new Map<string, OpenTerminal>();
  private readonly approvals = new Map<string, OpenCard>();
  /** Pending approvals that KerfL asks itself, answered with `always` instead of a tool's input. */
  private readonly kerflAsks = new Set<string>();
  /** Each pending approval's tool input, handed back to the agent when it is allowed. */
  private readonly approvalInputs = new Map<string, unknown>();
  /** The worktree folders of archived sessions; null when KerfL makes no worktrees. */
  private readonly worktrees: Worktrees | null;
  /** What a session's agent was last told of a Chrome that it may not reach, until it hears that it can. */
  private readonly toldOfNoChrome = new Map<string, string>();
  private readonly identities = new Map<string, AccountIdentity>();
  private identitiesCheckedAt = 0;
  private identityRefresh: Promise<void> | null = null;
  private usageCheck: Promise<void> | null = null;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly drivers: Partial<Record<Vendor, Driver | AdoptingDriver>>,
    private readonly options: EngineOptions = {},
  ) {
    this.worktrees = options.worktreeRoot ? new Worktrees(options.worktreeRoot, store, (session) => this.hasOpen(session), (folder) => this.folderChanged(folder)) : null;
    this.inbox = store.waitingLists("inbox");
    this.queued = store.waitingLists("queued");
    const now = Date.now();
    for (const saved of store.listAccountStates()) {
      const account = config.accounts.find((candidate) => candidate.id === saved.accountId);
      // The account may have been a login under the same id, whose usage and login say nothing of a gateway's.
      if (account && gatewayOf(account)) continue;
      const limitedUntil = saved.limitedUntil && saved.limitedUntil > now ? saved.limitedUntil : null;
      this.accountState.set(saved.accountId, { limitedUntil, loggedOut: saved.loggedOut, usage: saved.usage });
      if (limitedUntil !== saved.limitedUntil) this.saveAccount(saved.accountId);
    }
  }

  get computer(): Computer | null {
    return this.options.computer ?? null;
  }

  get pages(): PageReader | null {
    return this.options.pages ?? null;
  }

  get notices(): Notices | null {
    return this.options.notices ?? null;
  }

  get shell(): ShellPort | null {
    return this.options.shell ?? null;
  }

  /** Tells the session's open pages to show its shell. */
  showShell(sessionId: string): void {
    this.emit(sessionId, { kind: "shell" });
  }

  subscribe(sessionId: string, listener: (event: UiEvent) => void): () => void {
    const set = this.subscribers.get(sessionId) ?? new Set();
    set.add(listener);
    this.subscribers.set(sessionId, set);
    return () => set.delete(listener);
  }

  /** Calls `listener` whenever any session is created, changes state or changes account. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** When the session's running turn started, in ms, or null while it is idle. */
  runningSince(sessionId: string): number | null {
    return this.running.has(sessionId) ? (this.startedAt.get(sessionId) ?? null) : null;
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /** What the sessions do now and what starts by itself next, for deciding whether the Mac may sleep. */
  workload(): Omit<Work, "quietTerminals"> {
    const activities = [...this.running.keys()].map((id) => this.activity(id));
    const starts: NonNullable<Work["next"]>[] = [
      ...this.store.listWakeUps().map(({ at }) => ({ at, what: "wake-up" as const })),
      ...[...this.usageWaits.values()].map(({ until }) => ({ at: until, what: "usage" as const })),
    ];
    return {
      working: activities.filter((activity) => activity === "working").length,
      waitingOnUser: activities.filter((activity) => activity === "waiting_for_approval").length,
      next: starts.sort((a, b) => a.at - b.at)[0] ?? null,
    };
  }

  hasTerminal(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }

  activity(sessionId: string): SessionActivity {
    if (this.usageWaits.has(sessionId)) return "waiting_for_usage";
    if (this.running.has(sessionId)) return this.pendingApprovals(sessionId).length > 0 ? "waiting_for_approval" : "working";
    if (this.waiting.has(sessionId)) return "waiting_for_model_choice";
    return this.failed.has(sessionId) ? "failed" : "idle";
  }

  /** When the session's last turn failed, or null when it did not. */
  failedAt(sessionId: string): number | null {
    return this.failed.get(sessionId) ?? null;
  }

  /** When a session that is out of usage carries on by itself, in ms, and on which account; null when it does not wait. */
  usageWait(sessionId: string): { until: number; account: string } | null {
    const wait = this.usageWaits.get(sessionId);
    return wait ? { until: wait.until, account: this.label(wait.accountId) } : null;
  }

  /** Replaces the to-do list shown under a session's latest message. */
  setTodos(sessionId: string, steps: TodoStep[]): void {
    const session = this.store.requireSession(sessionId);
    const items = this.store.setTodos(sessionId, steps);
    this.emit(sessionId, { kind: "todos", items });
    this.changed();
    if (!session.parentId || !items.some(newToLead)) return;
    if (!this.isRunning(sessionId)) this.tellLeadForUser(session);
    else if (!this.heldForLead.has(sessionId)) this.heldForLead.set(sessionId, Date.now());
  }

  /** Adds something to a session's conversation besides a message, and shows it at once. */
  addItem(sessionId: string, body: SessionItemBody): SessionItem {
    this.store.requireSession(sessionId);
    const item = this.store.addItem(sessionId, body);
    this.emit(sessionId, { kind: "item", item });
    return item;
  }

  /** Saves a changed item and shows the change. */
  updateItem(sessionId: string, item: SessionItem): void {
    this.store.updateItem(item);
    this.emit(sessionId, { kind: "item", item });
  }

  accounts(): AccountStatus[] {
    const now = Date.now();
    return this.config.accounts.map((account) => {
      const state = this.accountState.get(account.id);
      const limited = Boolean(state?.limitedUntil && state.limitedUntil > now);
      return {
        id: account.id,
        vendor: account.vendor,
        label: this.label(account.id),
        email: this.identities.get(account.id)?.email ?? null,
        plan: this.identities.get(account.id)?.plan ?? null,
        folder: accountFolder(account),
        availability: state?.loggedOut ? "logged_out" : limited ? "limited" : "ok",
        limitedUntil: limited ? state!.limitedUntil : null,
        usage: state?.usage ?? null,
        runsAs: this.runsAs(account.id),
        gateway: gatewayOf(account) && (gatewayOf(account)!.host ?? "a gateway"),
        inPool: inPool(account),
        hasAuto: hasAuto(account),
        models: realModels(account),
        startsOn: startingModel(account.vendor, false, account)?.model ?? null,
        smallModel: this.drivers[account.vendor]?.nameSession ? (realModels(account)[smallModel(account)] ?? smallModel(account)) : null,
      };
    });
  }

  private runsAs(accountId: string): string | null {
    const identity = this.identities.get(accountId);
    if (!identity?.org || !identity.loginOrg || identity.org === identity.loginOrg) return null;
    const owner = [...this.identities.values()].find((other) => other.org === identity.loginOrg && other.loginOrg === identity.loginOrg);
    return owner?.email ?? "another account";
  }

  /**
   * Re-reads who each account is logged in as, then takes a fresh usage reading for every logged-in account
   * whose vendor can give one. A gateway's has no plan to read. Each reading costs one small request on that account, so this runs only when
   * asked. Calls made while a check is running share it.
   */
  checkUsage(): Promise<void> {
    this.usageCheck ??= this.refreshIdentities()
      .then(() =>
        Promise.all(
          this.config.accounts.map(async (account) => {
            if (this.state(account.id).loggedOut) return;
            await this.readUsage(account).catch((error) => console.error(`[${account.id}] usage`, error));
          }),
        ),
      )
      .then(() => this.changed())
      .finally(() => {
        this.usageCheck = null;
      });
    return this.usageCheck;
  }

  /**
   * Takes a fresh usage reading on one account, with one small request on it, and records what it says about the
   * account. Returns how the request ended, or null when the vendor has no such check. Calls made while the
   * account is being read share the reading.
   */
  private readUsage(account: Account): Promise<TurnOutcome | null> {
    const check = this.drivers[account.vendor]?.checkUsage;
    if (!check || gatewayOf(account)) return Promise.resolve(null);
    const underWay = this.usageReadings.get(account.id);
    if (underWay) return underWay;
    const reading = withSecrets(account)
      .then((ready) => check(ready, AbortSignal.timeout(USAGE_CHECK_TIMEOUT_MS)))
      .then(({ outcome, usage }) => {
        const state = this.state(account.id);
        if (usage) state.usage = { ...usage, checkedAt: Date.now() };
        if (outcome.status === "logged_out") state.loggedOut = true;
        if (outcome.status === "limit") state.limitedUntil = outcome.resetsAt ? outcome.resetsAt * 1000 : Date.now() + DEFAULT_LIMIT_MS;
        if (outcome.status === "ok" && state.limitedUntil) state.limitedUntil = null;
        this.saveAccount(account.id);
        return outcome;
      })
      .finally(() => this.usageReadings.delete(account.id));
    this.usageReadings.set(account.id, reading);
    return reading;
  }

  /**
   * Re-reads who each account is logged in as, unless that was done within `maxAgeMs`. An account found
   * logged out is skipped by failover until a later check finds it logged in. A gateway's account has a key and no login.
   */
  refreshIdentities(maxAgeMs = 0): Promise<void> {
    const identify = this.options.identify;
    if (!identify) return Promise.resolve();
    if (this.identityRefresh) return this.identityRefresh;
    if (this.identitiesCheckedAt && Date.now() - this.identitiesCheckedAt < maxAgeMs) return Promise.resolve();
    const before = JSON.stringify(this.accounts());
    this.identityRefresh = Promise.all(
      this.config.accounts.map(async (account) => {
        if (gatewayOf(account)) return;
        const ready = await withSecrets(account).catch((error) => console.error(`[${account.id}]`, error));
        if (!ready) return;
        const identity = await identify(ready);
        this.identities.set(account.id, identity);
        if (identity.loggedIn === null || this.state(account.id).loggedOut === !identity.loggedIn) return;
        this.state(account.id).loggedOut = !identity.loggedIn;
        this.saveAccount(account.id);
      }),
    )
      .then(() => {
        this.identitiesCheckedAt = Date.now();
        if (JSON.stringify(this.accounts()) !== before) this.changed();
      })
      .finally(() => {
        this.identityRefresh = null;
      });
    return this.identityRefresh;
  }

  /**
   * Records the user's message and runs the turn; resolves when the turn has settled. While a turn is running
   * the message waits in the queue instead and goes out when that turn ends.
   */
  async send(sessionId: string, text: string, attachments: Attachment[] = []): Promise<void> {
    if (this.terminals.has(sessionId)) throw new Error(TERMINAL_IS_OPEN);
    if (this.isRunning(sessionId)) {
      if (this.steer(sessionId, "user", text, attachments)) return;
      this.setQueued(sessionId, [...this.queuedMessages(sessionId), { text, attachments }]);
      return;
    }
    const session = this.store.requireSession(sessionId);
    const todos = this.store.getTodos(sessionId);
    const kept = carriedOver(todos);
    if (kept.length < todos.length) this.setTodos(sessionId, kept);
    if (session.title === "New session") {
      const firstLine = truncate(text.split("\n")[0] || "Attached files", 60);
      this.store.updateSession(sessionId, { title: firstLine });
      if (text.trim()) this.nameSession(sessionId, text, firstLine);
    }
    const message = this.store.appendMessage(sessionId, { role: "user", vendor: null, accountId: null, text, attachments });
    this.emit(sessionId, { kind: "message", message });
    await this.runTurn(sessionId, text, message.seq, "user", attachments);
  }

  /**
   * Runs the session's last message again after its turn failed, without posting it a second time. A turn a
   * restart cut off and left for the user carries on from where it stopped instead.
   * @throws {Error} when the session is working, has its terminal open, or has no message to retry.
   */
  async retry(sessionId: string): Promise<void> {
    if (this.terminals.has(sessionId)) throw new Error(TERMINAL_IS_OPEN);
    if (this.isRunning(sessionId)) throw new Error("This session is already working.");
    const interrupted = this.store.listOpenTurns().find((turn) => turn.sessionId === sessionId && turn.interruptedAt !== null);
    if (interrupted) {
      await this.runTurn(sessionId, CONTINUE_PROMPT, null, interrupted.origin);
      return;
    }
    const last = this.store.listMessages(sessionId).findLast((message) => message.role === "user");
    if (!last) throw new Error("There is no message to retry.");
    await this.runTurn(sessionId, last.text, last.seq, "user", last.attachments ?? []);
  }

  /**
   * Picks up after KerfL restarted. A turn that waited for usage goes on waiting. One the restart cut off carries on
   * with the continue prompt when it was at work: not waiting on the user's answer, and not already carried on after
   * an earlier restart. Any other is left for the user, marked failed with a note saying why, and Retry carries it
   * on. A review goes on too, and one that a second restart cuts off is given up, so the report goes out without it.
   * Then what waited to go to a session goes out as it would have when its turn ended. The removal of a worktree folder
   * that was cut off goes on too.
   */
  recoverAfterRestart(): void {
    this.worktrees?.resume();
    this.store.cutOffCards();
    // No card waits any more, so a lead that did not read of one yet need not.
    for (const id of this.inbox.keys()) this.dropFromInbox(id, (text) => text.endsWith(LEAVE_IT_RUNNING));
    const leftForUser: { session: Session; why: string }[] = [];
    for (const turn of this.store.listOpenTurns()) {
      const session = this.store.getSession(turn.sessionId);
      if (!session) this.store.closeTurn(turn.sessionId);
      if (!session || this.isRunning(session.id)) continue;
      if (session.reviewOf && turn.origin === "session") {
        // The turn whose work it reviews has it look again.
        this.store.closeTurn(session.id);
        continue;
      }
      if (session.review?.state === "reviewing") {
        if (turn.restarts > 0) this.settleReview(session.id, { ...session.review, state: "failed", failure: "KerfL restarted twice during it" });
        else this.system(session.id, "KerfL restarted while this work was being reviewed, so the review goes on.");
        this.runTurn(session.id, CONTINUE_PROMPT, null, turn.origin, [], turn.restarts + 1, null, true).catch((error) => console.error(`[${session.id}]`, error));
        continue;
      }
      if (turn.usageWait) {
        const { prompt, promptSeq, attachments } = turn.usageWait;
        this.runTurn(session.id, prompt, promptSeq, turn.origin, attachments, turn.restarts, turn.usageWait).catch((error) => console.error(`[${session.id}]`, error));
        continue;
      }
      if (turn.interruptedAt !== null) {
        this.failed.set(session.id, turn.interruptedAt);
        continue;
      }
      if (!turn.waitingOnUser && turn.restarts === 0) {
        this.system(session.id, "KerfL restarted while this turn was running, so the turn carries on from where it stopped.");
        this.runTurn(session.id, CONTINUE_PROMPT, null, turn.origin, [], turn.restarts + 1).catch((error) => console.error(`[${session.id}]`, error));
        continue;
      }
      const why = turn.waitingOnUser
        ? "while this turn was waiting for your answer"
        : "while this turn was running, after it had already carried on from an earlier restart";
      const at = Date.now();
      this.store.markTurnInterrupted(session.id, at);
      this.failed.set(session.id, at);
      this.system(session.id, `KerfL restarted ${why}, so the turn stopped. Retry or send a message to carry on.`, true);
      leftForUser.push({ session, why: why.replace("your answer", "the user's answer") });
    }
    // Only now, when every turn that carries on is running: a notice to an idle lead starts a turn of its own.
    for (const { session, why } of leftForUser) this.tellLead(session, `stopped before it finished: KerfL restarted ${why}. A message to it carries it on.`);
    for (const sessionId of new Set([...this.queued.keys(), ...this.inbox.keys()])) {
      if (!this.store.getSession(sessionId) || this.isRunning(sessionId)) continue;
      this.sendQueued(sessionId, "ok");
      this.drain(sessionId);
    }
    this.changed();
  }

  /**
   * The accounts a small job for a session on `accountId` may run on, the best first: its own, then the others in the
   * pool. What is said on an account kept out of the pool goes to no other one, unless its vendor's agent has no such job.
   */
  private smallJobAccounts(accountId: string, job: SmallJob): Account[] {
    const able = this.config.accounts.filter((account) => this.drivers[account.vendor]?.[job]);
    const own = able.find((account) => account.id === accountId);
    if (own && !inPool(own)) return [own];
    return [...(own ? [own] : []), ...able.filter((account) => account !== own && inPool(account))];
  }

  /**
   * Replaces a new session's stand-in title with a short one a model writes from its first message, on the first of
   * the accounts for it that can. A title the user has set meanwhile stays.
   */
  private nameSession(sessionId: string, text: string, standIn: string): void {
    const session = this.store.requireSession(sessionId);
    const account = this.smallJobAccounts(session.accountId, "nameSession").find(({ id }) => !this.isUnavailable(id));
    if (!account) return;
    const signal = AbortSignal.timeout(TITLE_TIMEOUT_MS);
    withSecrets(account)
      .then((ready) => this.drivers[account.vendor]!.nameSession!(ready, text, signal))
      .then((title) => {
        const now = this.store.getSession(sessionId);
        if (!title || !now || now.title !== standIn) return;
        this.store.updateSession(sessionId, { title });
        this.sessionChanged(sessionId);
      })
      .catch((error) => console.error(`[${sessionId}] title`, error));
  }

  /**
   * Has a small model guess the user's next message after a turn they started, on the first of the accounts for it
   * that can. The guess is kept only while nothing has happened in the session since.
   */
  private suggestNext(sessionId: string, asked: string, answered: string): void {
    const session = this.store.requireSession(sessionId);
    const account = this.smallJobAccounts(session.accountId, "suggestNext").find(({ id }) => !this.isUnavailable(id));
    if (!account) return;
    const lastSeq = this.store.lastSeq(sessionId);
    withSecrets(account)
      .then((ready) => this.drivers[account.vendor]!.suggestNext!(ready, { asked, answered }, AbortSignal.timeout(TITLE_TIMEOUT_MS)))
      .then((suggestion) => {
        if (!suggestion || this.isRunning(sessionId) || this.store.lastSeq(sessionId) !== lastSeq) return;
        this.store.setSuggestion(sessionId, suggestion);
        this.emit(sessionId, { kind: "state", running: false, session: this.store.requireSession(sessionId) });
      })
      .catch((error) => console.error(`[${sessionId}] suggestion`, error));
  }

  /** Has the session's current vendor carry on with the last request, without a new user message. */
  async pickUp(sessionId: string): Promise<void> {
    if (this.isRunning(sessionId)) throw new Error("This session is already running a turn.");
    if (this.terminals.has(sessionId)) throw new Error(TERMINAL_IS_OPEN);
    await this.runTurn(sessionId, PICK_UP_PROMPT, null, this.store.requireSession(sessionId).parentId ? "session" : "user");
  }

  /**
   * Stops the running turn, or the wait for usage it is in, and clears what would start the next one: the wake-ups the
   * session has set, and the news of a sign-in or a permission, both what waits for this turn to end and what is still to come.
   */
  stop(sessionId: string): void {
    this.interrupt(sessionId);
    const wakeUps = this.wakeUps(sessionId);
    for (const wakeUp of wakeUps) this.store.deleteWakeUp(wakeUp.id);
    this.options.signIns?.forget(sessionId);
    this.options.permissions?.letGo(sessionId);
    this.dropFromInbox(sessionId, (text) => isSignInNote(text) || isPermissionNote(text));
    if (wakeUps.length > 0) this.changed();
  }

  private interrupt(sessionId: string): void {
    this.running.get(sessionId)?.abort();
  }

  /**
   * Has `note` sent to the session as its own wake-up `minutes` from now, also when KerfL restarts meanwhile. `label` tells
   * the user in a few words what it is for.
   * @throws {Error} when the time or the note is out of bounds, or the session has too many wake-ups set.
   */
  wakeMe(sessionId: string, minutes: number, note: string, label = ""): WakeUp {
    this.store.requireSession(sessionId);
    if (!(minutes >= 1 && minutes <= MAX_WAKE_MINUTES)) throw new Error(`minutes is from 1 to ${MAX_WAKE_MINUTES}.`);
    if (!note.trim() || note.length > WAKE_NOTE_CHARS) throw new Error(`note is required, at most ${WAKE_NOTE_CHARS} characters.`);
    const set = this.wakeUps(sessionId);
    if (set.length >= MAX_WAKE_UPS) {
      throw new Error(`You already have ${MAX_WAKE_UPS} wake-ups set, the most a session can have. The next one comes at ${clock(set[0]!.at)}.`);
    }
    const words = truncate(label.trim().replace(/\s+/g, " "), WAKE_LABEL_CHARS);
    const wakeUp = this.store.addWakeUp(sessionId, Date.now() + minutes * 60_000, note.trim(), words || null);
    this.changed();
    return wakeUp;
  }

  /** The wake-ups the session has set that have not come yet, the soonest first. */
  wakeUps(sessionId: string): WakeUp[] {
    return this.store.listWakeUps().filter((wakeUp) => wakeUp.sessionId === sessionId);
  }

  cancelWakeUp(sessionId: string, id: number): void {
    if (!this.wakeUps(sessionId).some((wakeUp) => wakeUp.id === id)) return;
    this.store.deleteWakeUp(id);
    this.changed();
  }

  /**
   * Sends the wake-ups that are due, and tells a lead when one of its working sub-sessions has been quiet for too long.
   * How long a lead has been quiet is counted too, for the morning report, but nobody is told. What a sub-session at work
   * put on its list for the user goes to its lead when no report has taken it there. Cards that waited for as
   * long as the user's settings let them are answered no. The app calls this every few seconds; `now` is in ms.
   */
  lookAfterSessions(now = Date.now()): void {
    const passed = Math.min(Math.max(now - this.lookedAt, 0), LONGEST_LOOK_MS);
    this.lookedAt = now;
    for (const wakeUp of this.store.listWakeUps()) if (wakeUp.at <= now) this.sendWakeUp(wakeUp, now);
    for (const [sessionId, watch] of [...this.watches]) {
      const session = this.store.getSession(sessionId);
      if (session) this.lookAfterTurn(session, watch, passed, now);
    }
    for (const [sessionId, since] of [...this.heldForLead]) {
      if (now - since < FOR_USER_HOLD_MS) continue;
      const session = this.store.getSession(sessionId);
      if (session) this.tellLeadForUser(session);
      else this.heldForLead.delete(sessionId);
    }
    if (this.options.approvalWaitMinutes) this.endLongWaits(this.options.approvalWaitMinutes, passed, now);
  }

  /**
   * Answers no to each step nobody answered in `minutes`, so that its agent carries on without it. Never yes, and never
   * to a question, a plan or a request to use apps, which only the user can settle.
   */
  private endLongWaits(minutes: number, passed: number, now: number): void {
    for (const entry of [...this.approvals.values()]) {
      const { id, tool, createdAt } = entry.request;
      if (USER_INPUT_TOOLS.has(tool) || this.kerflAsks.has(id)) continue;
      entry.waitedMs += Math.min(passed, Math.max(now - createdAt, 0));
      if (entry.waitedMs < minutes * 60_000) continue;
      const message =
        `Not allowed for now: nobody answered in ${minutes} minute${minutes === 1 ? "" : "s"}. ` +
        "Don't try to get this done another way. Carry on with the rest and say in your report what you skipped.";
      entry.settle({ behavior: "deny", message }, "ran_out");
    }
  }

  private sendWakeUp(wakeUp: WakeUp, now: number): void {
    this.store.deleteWakeUp(wakeUp.id);
    this.changed();
    if (this.store.getSession(wakeUp.sessionId)?.archivedAt) return;
    this.deliver(wakeUp.sessionId, `[Your own wake-up, which you set ${duration(now - wakeUp.createdAt)} ago with wake_me. Your note:]\n${wakeUp.note}`);
  }

  private lookAfterTurn(session: Session, watch: TurnWatch, passed: number, now: number): void {
    if (!watch.offline) watch.awakeMs += passed;
    if (session.reviewOf) {
      if (watch.awakeMs < REVIEW_LIMIT_MS) return;
      watch.awakeMs = 0;
      this.system(session.id, `The review took longer than ${duration(REVIEW_LIMIT_MS)}, so KerfL stopped it.`, true);
      this.interrupt(session.id);
      return;
    }
    if (session.review?.state === "reviewing") {
      watch.quietMs = 0;
      return;
    }
    if (this.pendingApprovals(session.id).length > 0 || watch.offline || this.usageWaits.has(session.id)) {
      watch.quietMs = 0;
      return;
    }
    watch.quietMs += passed;
    const doing = this.inTheMiddleOf(watch, now);
    if (watch.told || !this.isQuiet(watch)) return;
    watch.told = true;
    this.tellLead(
      session,
      `is working but has shown nothing for ${duration(watch.quietMs)}${doing ? `, while ${doing}` : ""}. It may be stuck. read_session shows what it last said; after stop_session, a message to it starts a new turn.`,
    );
  }

  /** Whether a turn's agent has shown nothing for so long that it may be stuck. */
  private isQuiet(watch: TurnWatch): boolean {
    const inStep = watch.steps.size > 0 || watch.backgroundTasks > 0;
    return watch.quietMs >= (inStep ? QUIET_IN_STEP_NOTICE_MS : QUIET_NOTICE_MS);
  }

  /** How long the session's running agent has shown nothing, in ms, once that is long enough to be stuck; else null. */
  quietFor(sessionId: string): number | null {
    const watch = this.watches.get(sessionId);
    return watch && this.isQuiet(watch) ? watch.quietMs : null;
  }

  /** What the session's running agent is in the middle of, such as a long command, or null when it is not known. */
  doing(sessionId: string): string | null {
    const watch = this.watches.get(sessionId);
    if (!watch) return null;
    return watch.offline ? "waiting for the network to come back" : this.inTheMiddleOf(watch, Date.now());
  }

  /** What a turn's agent was last seen to wait on: its oldest step still running, or its background tasks. */
  private inTheMiddleOf(watch: TurnWatch, now: number): string | null {
    const [step] = watch.steps.values();
    if (step) return `running ${step.name}${step.summary ? `: ${truncate(step.summary, 120)}` : ""} (for ${duration(now - step.createdAt)})`;
    if (watch.backgroundTasks > 0) return `waiting on ${watch.backgroundTasks} background task${watch.backgroundTasks === 1 ? "" : "s"}`;
    return null;
  }

  /** Notes that the session's running agent showed it is at work. */
  private noteActivity(sessionId: string): void {
    const watch = this.watches.get(sessionId);
    if (watch) Object.assign(watch, { activeAt: Date.now(), quietMs: 0, told: false });
  }

  /** Sends a sub-session's lead a notice about it from KerfL, the way reports arrive. */
  private tellLead(session: Session, text: string): void {
    if (session.parentId && !session.reviewOf) this.deliver(session.parentId, `[From KerfL: your sub-session "${session.title}" (${session.id}) ${text}]`);
  }

  /**
   * What a sub-session has put on its list for the user that its lead does not know yet, and what it changed about items
   * the lead was told of, in words, or null when there is nothing. The lead counts as told of it from then on.
   */
  private newForLead({ id, parentId, reviewOf }: Session): string | null {
    this.heldForLead.delete(id);
    const items = parentId && !reviewOf ? this.store.takeForLead(id) : [];
    const added = items.filter((item) => !item.leadTold);
    const changed = items.filter((item) => item.leadTold);
    const news = [
      ...(added.length > 0 ? [`has put this on its to-do list for the user:\n${forUserInWords(added)}\n${ANSWER_OR_PASS_ON}`] : []),
      ...(changed.length > 0 ? [`has changed ${changed.length === 1 ? "an item" : `${changed.length} items`} on its to-do list for the user that you were already told of. In full, as ${changed.length === 1 ? "it is" : "they are"} now:\n${forUserInWords(changed)}\n${UPDATE_YOUR_OWN}`] : []),
    ];
    return news.length > 0 ? news.join("\n\nIt also ") : null;
  }

  /** Tells a sub-session's lead what is new on its list for the user, when that did not go with a report. */
  private tellLeadForUser(session: Session): void {
    const news = this.newForLead(session);
    if (news) this.tellLead(session, news);
  }

  /**
   * Tells a sub-session's lead at once that it waits on the user, since a lead that only sees it do nothing takes it
   * for stuck and stops it. Returns what takes the notice back if the lead did not get it by the time the card is over.
   */
  private tellLeadOfCard(request: ApprovalRequest): () => void {
    const session = this.store.requireSession(request.sessionId);
    if (!session.parentId || session.reviewOf) return () => {};
    const lead = session.parentId;
    const notice = `[From KerfL: your sub-session "${session.title}" (${session.id}) is waiting for the user to ${wantedOfUser(request)}. ${LEAVE_IT_RUNNING}`;
    this.deliver(lead, notice);
    let dropped = false;
    return () => this.dropFromInbox(lead, (text) => !dropped && (dropped = text === notice));
  }

  private dropFromInbox(sessionId: string, unwanted: (text: string) => boolean): void {
    const texts = this.inbox.get(sessionId) ?? [];
    const kept = texts.filter((text) => !unwanted(text));
    if (kept.length === texts.length) return;
    if (kept.length > 0) this.inbox.set(sessionId, kept);
    else this.inbox.delete(sessionId);
  }

  /** Why the session's last turn failed, as its conversation says. */
  private failureReason(sessionId: string): string {
    const said = this.store.listMessages(sessionId).findLast((message) => message.error);
    return said ? truncate(said.text, REASON_CHARS) : "no reason was recorded";
  }

  queuedMessages(sessionId: string): QueuedMessage[] {
    return this.queued.get(sessionId) ?? [];
  }

  private setQueued(sessionId: string, messages: QueuedMessage[]): void {
    if (messages.length > 0) this.queued.set(sessionId, messages);
    else this.queued.delete(sessionId);
    this.emit(sessionId, { kind: "queue", messages });
  }

  /** Whether a message, from the user or from another session, still waits to go to the session. */
  hasMessagesWaiting(sessionId: string): boolean {
    return [this.queued, this.inbox].some((lists) => Boolean(lists.get(sessionId)?.length));
  }

  /** Takes one waiting message out of the queue before it is sent, with its files. */
  unqueue(sessionId: string, index: number): void {
    this.setQueued(sessionId, this.queuedMessages(sessionId).filter((_, position) => position !== index));
  }

  /**
   * Sends one waiting message now instead of after the turn. It goes into the running turn when the agent can
   * take it there; otherwise the turn is stopped and the message goes out first, with any others still waiting.
   * Returns which of the two happened. A turn that waits for usage keeps the message, which goes out when it carries on.
   */
  sendQueuedNow(sessionId: string, index: number): "steered" | "interrupted" | "none" {
    const message = this.queuedMessages(sessionId)[index];
    if (!message || this.usageWaits.has(sessionId)) return "none";
    const others = this.queuedMessages(sessionId).filter((other) => other !== message);
    if (this.steer(sessionId, "user", message.text, message.attachments)) {
      this.setQueued(sessionId, others);
      return "steered";
    }
    this.setQueued(sessionId, [message, ...others]);
    if (this.isRunning(sessionId)) this.interrupt(sessionId);
    else this.sendQueued(sessionId, "ok");
    return "interrupted";
  }

  /** Puts a message into the running turn and the transcript; false, with nothing done, when the agent can take no more. */
  private steer(sessionId: string, role: "user" | "note", text: string, attachments: Attachment[] = []): boolean {
    return this.giveAgent(sessionId, role, text, attachments, () => {
      const message = this.store.appendMessage(sessionId, { role, vendor: null, accountId: null, text, attachments });
      this.emit(sessionId, { kind: "message", message });
      return message;
    });
  }

  /**
   * Hands a message to the agent at work, ending as a turn's prompt does after a summary; false when it can take no more.
   * `taken` gives the message's place in the transcript once the agent has it.
   */
  private giveAgent(sessionId: string, role: Message["role"], text: string, attachments: Attachment[], taken: () => Message): boolean {
    const send = this.steering.get(sessionId);
    if (!send) return false;
    const given = asGiven(role, text);
    const reminder = this.afterSummary(this.store.requireSession(sessionId), given, this.store.listMessages(sessionId));
    const id = crypto.randomUUID();
    if (!send(reminder ? `${given}\n\n${reminder}` : given, attachments, id)) return false;
    this.steered.get(sessionId)?.push({ id, message: taken() });
    this.noteUnread(sessionId);
    return true;
  }

  /** The user's messages that the agent at work has not read yet, by `seq`. They wait for its current step to end. */
  unreadSeqs(sessionId: string): number[] {
    return (this.unread.get(sessionId) ?? []).filter(({ role }) => role === "user").map(({ seq }) => seq);
  }

  /** Works out anew which messages wait to be read, by the ids that the agent's program still holds. */
  private noteUnread(sessionId: string, ids = this.unreadIds.get(sessionId) ?? []): void {
    this.unreadIds.set(sessionId, ids);
    const waiting = (this.steered.get(sessionId) ?? []).filter(({ id }) => ids.includes(id));
    // The newest is only being handed over when it is not among them yet.
    if (waiting.length === ids.length) this.setUnread(sessionId, waiting.map(({ message }) => message));
  }

  private setUnread(sessionId: string, messages: Message[]): void {
    const before = this.unreadSeqs(sessionId).join();
    const read = (this.unread.get(sessionId) ?? []).filter((message) => !messages.includes(message));
    this.store.markUnread(sessionId, read.map(({ seq }) => seq), false);
    this.store.markUnread(sessionId, messages.map(({ seq }) => seq), true);
    if (messages.length > 0) this.unread.set(sessionId, messages);
    else this.unread.delete(sessionId);
    const seqs = this.unreadSeqs(sessionId);
    if (seqs.join() !== before) this.emit(sessionId, { kind: "unread", seqs });
  }

  /**
   * Takes a message out of the conversation again that the agent at work has not read, so that it never does. Returns
   * false, and leaves it, when the agent has read it by then or nothing can be taken back from it.
   */
  async takeBack(sessionId: string, seq: number): Promise<boolean> {
    const steered = this.steered.get(sessionId);
    const waiting = steered?.find(({ message }) => message.seq === seq);
    if (!steered || !waiting || !(await this.unreadMessages.get(sessionId)?.takeBack(waiting.id))) return false;
    steered.splice(steered.indexOf(waiting), 1);
    this.store.deleteMessage(sessionId, seq);
    this.emit(sessionId, { kind: "taken_back", seq });
    this.noteUnread(sessionId);
    return true;
  }

  /** Has the agent at work read a waiting message at once, which cuts off its current step. Returns false when none waits. */
  readNow(sessionId: string, seq: number): boolean {
    const waiting = this.steered.get(sessionId)?.find(({ message }) => message.seq === seq);
    if (!waiting || !this.unreadSeqs(sessionId).includes(seq)) return false;
    return this.unreadMessages.get(sessionId)?.readNow(waiting.id) ?? false;
  }

  /**
   * Gives the agent that takes over a turn what the one before it was sent but never read, then what has waited in
   * the queue and the inbox. The turn may stay open for hours on background tasks, so none of it can wait for the end.
   */
  private handOverWaiting(sessionId: string, unread: Message[]): void {
    for (const message of unread) this.giveAgent(sessionId, message.role, message.text, message.attachments ?? [], () => message);
    const queued = this.queuedMessages(sessionId);
    if (queued.length > 0) {
      const { text, attachments } = asOne(queued);
      if (this.steer(sessionId, "user", text, attachments)) this.setQueued(sessionId, []);
    }
    this.steerInbox(sessionId);
  }

  /** Puts everything in the inbox into the running turn as one note; it stays there when the agent can take no more. */
  private steerInbox(sessionId: string): void {
    const inbox = this.inbox.get(sessionId) ?? [];
    if (inbox.length > 0 && this.steer(sessionId, "note", inbox.join("\n\n"))) this.inbox.delete(sessionId);
  }

  /** Sends what the user queued during the turn that just ended, unless the session is waiting on a model choice. */
  private sendQueued(sessionId: string, end: AttemptEnd): void {
    const queued = this.queuedMessages(sessionId);
    if (queued.length === 0 || end === "waiting_for_model_choice" || this.terminals.has(sessionId)) return;
    const { text, attachments } = asOne(queued);
    this.setQueued(sessionId, []);
    this.send(sessionId, text, attachments).catch((error) => console.error(`[${sessionId}]`, error));
  }

  /** Whether the session's agent is in the middle of a turn, rather than idle or waiting for usage. */
  private isAtWork(sessionId: string): boolean {
    return this.isRunning(sessionId) && !this.usageWaits.has(sessionId);
  }

  /**
   * Moves a session to another vendor or account at the user's request, along with every idle sub-session
   * that was on the same account. A change of vendor first snapshots the working folder so it can be undone.
   * One that waits for usage stops waiting and carries on there. Returns the moved sub-sessions as well.
   * Without `accountId` it goes to the first of the vendor's `startingAccounts` that is usable.
   * @throws {Error} when the session is mid-turn, or the vendor has no usable account or driver.
   */
  async switchTo(sessionId: string, vendor: Vendor, accountId?: string): Promise<{ session: Session; moved: Session[] }> {
    if (this.isAtWork(sessionId)) throw new Error("Stop the running turn before switching.");
    if (this.terminals.has(sessionId)) throw new Error("Close the terminal before switching.");
    const session = this.store.requireSession(sessionId);
    if (!this.drivers[vendor]) throw new Error(`${vendor} is not set up yet.`);
    const wanted = accountId || this.startingAccounts(vendor).find(({ id }) => !this.isUnavailable(id))?.id;
    const target = this.config.accounts.find((account) => account.id === wanted && account.vendor === vendor);
    if (!target) throw new Error(`No usable ${vendor} account.`);
    if (target.id === session.accountId) return { session, moved: [] };

    const family = this.store.listDescendants(sessionId).filter((member) => member.accountId === session.accountId);
    const busy = family.filter((member) => this.isAtWork(member.id));
    const moving = [session, ...family.filter((candidate) => !this.isAtWork(candidate.id))];
    using _done = this.leaveUsageWaits(moving);
    const moved: Session[] = [];
    for (const member of moving) {
      let note = `Switched from ${this.label(member.accountId)} to ${this.label(target.id)}.`;
      if (vendor === member.vendor) {
        await this.carryNativeSession(member.id, vendor, this.account(member.accountId), target);
      } else {
        const ref = await this.options.checkpoint?.(member.cwd, `${member.id}/${Date.now()}`);
        if (ref) note += ` Working folder snapshot: ${ref}.`;
      }
      if (member.id === sessionId && busy.length > 0) {
        note += ` Still working on ${this.label(session.accountId)}: ${busy.map((item) => `"${item.title}"`).join(", ")}.`;
      }
      const model = vendor === member.vendor ? modelAfterMove(member, this.account(member.accountId), target) : (startingModel(vendor, member.parentId !== null, target)?.model ?? null);
      const real = realModels(target)[model ?? ""];
      if (real) note += ` It runs ${real} there.`;
      const now = this.store.updateSession(member.id, { vendor, accountId: target.id, model });
      this.system(member.id, note);
      const updated = this.askWithoutAuto(now);
      this.emit(member.id, { kind: "state", running: this.isRunning(member.id), session: updated });
      if (member.id !== sessionId) moved.push(updated);
    }
    this.changed();
    return { session: this.store.requireSession(sessionId), moved };
  }

  /**
   * The user's own new session. Without `accountId` it starts on a login, the pool's first, and never on a gateway, which
   * is paid by use. Returns null when there is no account for it.
   * @throws {Error} when only the user can say where it starts, since every account for it is on a gateway.
   */
  newSession({ cwd, vendor, accountId, model, effort, access = "auto" }: NewSession): Session | null {
    const fitting = this.config.accounts.filter((account) => (accountId ? account.id === accountId : true) && (vendor ? account.vendor === vendor : true));
    const logins = fitting.filter((candidate) => !gatewayOf(candidate));
    const account = accountId ? fitting[0] : (logins.find(inPool) ?? logins[0]);
    if (!account && fitting.length > 0) {
      throw new Error(`Every ${vendor ? `${vendor} ` : ""}account here goes through a gateway, which is paid by use, so no session starts there by itself. Pick the account to start one.`);
    }
    if (!account) return null;
    const starting = startingModel(account.vendor, false, account);
    const session = this.store.createSession({
      title: "New session",
      cwd,
      vendor: account.vendor,
      accountId: account.id,
      model: model === undefined ? (starting?.model ?? null) : model,
      effort: effort === undefined ? (starting?.effort ?? null) : effort,
      access,
    });
    return this.askWithoutAuto(session);
  }

  /** Changes what the user can set on a session, and applies a new access level to its running turn at once. */
  changeSettings(sessionId: string, patch: { access?: Access; model?: string | null; effort?: Effort | null; title?: string }): Session {
    const updated = this.askWithoutAuto(this.store.updateSession(sessionId, patch));
    if (patch.access) this.accessChanged(sessionId);
    this.sessionChanged(sessionId);
    return updated;
  }

  /**
   * Has a session in Auto ask first where its account has no Auto, and says so in the chat. A reviewer, which nobody
   * watches, only reads. Any other session is returned as it is.
   */
  private askWithoutAuto(session: Session): Session {
    const account = this.config.accounts.find((candidate) => candidate.id === session.accountId);
    if (session.access !== "auto" || !account || hasAuto(account)) return session;
    const updated = this.store.updateSession(session.id, { access: session.reviewOf ? "read" : "ask" });
    const instead = session.reviewOf ? "This reviewer only reads" : "This session asks first";
    this.system(session.id, `Auto is not available on ${this.label(account.id)}: it needs a Claude model to judge each step, and behind a gateway that is not certain. ${instead} instead.`);
    this.emit(session.id, { kind: "state", running: this.isRunning(session.id), session: updated });
    return updated;
  }

  /** The model a session really runs on, by its own name, or null when that is left to its vendor's app. */
  realModel({ accountId, model }: Session): string | null {
    const account = this.config.accounts.find((candidate) => candidate.id === accountId);
    return (account && realModels(account)[model ?? ""]) ?? model;
  }

  /** The session's account with the keys its `env` only names looked up. A terminal is opened with it. */
  async readyAccount(sessionId: string): Promise<Account> {
    return withSecrets(this.account(this.store.requireSession(sessionId).accountId));
  }

  /** Ends the usage waits of `sessions`, whose turns go on, wherever the sessions are by then, once the result is disposed. */
  private leaveUsageWaits(sessions: Session[]): Disposable {
    const { promise, resolve } = Promise.withResolvers<void>();
    for (const { id } of sessions) this.usageWaits.get(id)?.leave(promise);
    return { [Symbol.dispose]: resolve };
  }

  /**
   * Hands the session to its vendor's own interactive app and returns how to start it. No turn runs in
   * the session until `terminalClosed` is called. Anything the app has not seen of the transcript is
   * given to it as its first prompt. An archived session comes back to the list; `enterFolder` is to be awaited before.
   * `account` is what `readyAccount` returned, for an account whose `env` names a key.
   * @throws {Error} when a turn is running, a terminal is already open, the folder is missing, or the vendor has no
   * interactive app.
   */
  openTerminal(sessionId: string, options: { continueLastRequest?: boolean; account?: Account } = {}): TerminalCommand & { cwd: string } {
    if (this.isRunning(sessionId)) throw new Error("Stop the running turn before opening the terminal.");
    if (this.terminals.has(sessionId)) throw new Error("A terminal is already open.");
    const session = this.askWithoutAuto(this.store.requireSession(sessionId));
    if (session.reviewOf) throw new Error("A reviewer cannot be opened in the terminal, where KerfL could not keep it from changing the work.");
    const driver = this.drivers[session.vendor];
    if (!driver?.terminalCommand) throw new Error(`${session.vendor} has no terminal app set up.`);
    if (!existsSync(session.cwd)) throw new Error(folderMissing(session.cwd));
    this.store.setArchived([sessionId], null);
    stopEarly();
    const cursor = this.store.getCursor(sessionId, session.vendor);
    const unseen = unseenAt(cursor, this.store.listMessages(sessionId));
    const ask = options.continueLastRequest ? TERMINAL_CONTINUE : TERMINAL_PICK_UP;
    const prompt = withCatchUp(ask, unseen);
    const catchUp = prompt === TERMINAL_PICK_UP ? null : prompt;
    const command = driver.terminalCommand({
      account: options.account?.id === session.accountId ? options.account : this.account(session.accountId),
      nativeSessionId: cursor.nativeSessionId,
      forkNative: Boolean(cursor.forkOnResume),
      model: session.model,
      effort: session.effort,
      access: session.access,
      catchUp,
      toolServerUrl: this.options.toolServerUrl?.(sessionId) ?? null,
      guidance: sessionGuidance(session, this.options.notifyUrl?.(session.id)),
      chrome: this.chromeRoute(session),
    });
    this.terminals.set(sessionId, {
      vendor: session.vendor,
      accountId: session.accountId,
      nativeSessionId: command.nativeSessionId,
      catchUp,
      openedAt: Date.now(),
    });
    this.changed();
    return { ...command, cwd: session.cwd };
  }

  /** Whether the account behind the session's open terminal has run out of usage or been logged out since it opened. */
  async terminalTrouble(sessionId: string): Promise<AccountTrouble | null> {
    const open = this.terminals.get(sessionId);
    if (!open?.nativeSessionId || open.closing) return null;
    const trouble = await this.drivers[open.vendor]?.accountTrouble?.(this.account(open.accountId), open.nativeSessionId, open.openedAt);
    return trouble ?? null;
  }

  /**
   * Moves an idle session off an account that can no longer serve it, to the next usable account of the
   * same vendor. `trouble` is recorded against the account first; without it the account must already be
   * known unusable. Returns false when there is nowhere to move, after asking the user to pick another model.
   */
  async leaveAccount(sessionId: string, trouble?: AccountTrouble): Promise<boolean> {
    if (this.isRunning(sessionId)) return true;
    const session = this.store.requireSession(sessionId);
    const account = this.account(session.accountId);
    if (trouble) {
      const state = this.state(account.id);
      if (trouble.status === "logged_out") state.loggedOut = true;
      else state.limitedUntil = trouble.resetsAt ? trouble.resetsAt * 1000 : Date.now() + DEFAULT_LIMIT_MS;
      this.saveAccount(account.id);
      this.emit(sessionId, { kind: "accounts", accounts: this.accounts() });
    }
    if (!this.isUnavailable(account.id)) return true;
    const moved = await this.failOver(session, account);
    if (!moved) {
      this.askForModel(session, account);
      this.waiting.add(sessionId);
    }
    this.emit(sessionId, { kind: "state", running: false, session: this.store.requireSession(sessionId) });
    this.changed();
    return moved;
  }

  /**
   * Ends the hand-over begun by `openTerminal`: what was typed and answered in the vendor's app is copied
   * into the transcript, and later turns resume the conversation the app wrote to.
   */
  async terminalClosed(sessionId: string): Promise<void> {
    const open = this.terminals.get(sessionId);
    if (!open) return;
    open.closing ??= this.readBackTerminal(sessionId, open);
    return open.closing;
  }

  /**
   * Copies what was said in a closed terminal into the transcript and follows the terminal's conversation from then on.
   * A terminal on a borrowed conversation where nothing was said leaves the session on the borrowed one.
   */
  private async readBackTerminal(sessionId: string, open: OpenTerminal): Promise<void> {
    try {
      const driver = this.drivers[open.vendor];
      const turns =
        open.nativeSessionId && driver?.turnsSince
          ? hideSecretsIn(await driver.turnsSince(this.account(open.accountId), open.nativeSessionId, open.openedAt))
          : null;
      if (!turns) {
        if (!open.nativeSessionId || !driver?.turnsSince) this.system(sessionId, "Terminal closed. What was said there could not be copied into this transcript.");
        return;
      }
      const before = this.store.getCursor(sessionId, open.vendor);
      if (turns.length === 0 && before.forkOnResume) return;
      const catchUp = open.catchUp?.trim() ?? null;
      const sawCatchUp = catchUp === null || turns.some((turn) => turn.role === "user" && turn.text === catchUp);
      if (sawCatchUp) this.store.markUnread(sessionId, unseenAt(before, this.store.listMessages(sessionId)).map(({ seq }) => seq), false);
      for (const turn of turns) {
        if (turn.role === "user" && turn.text === catchUp) continue;
        if (turn.role === "user" && this.store.requireSession(sessionId).title === "New session") {
          this.store.updateSession(sessionId, { title: truncate(turn.text.split("\n")[0] ?? turn.text, 60) });
        }
        const message = this.store.appendMessage(sessionId, {
          role: turn.role,
          vendor: turn.role === "assistant" ? open.vendor : null,
          accountId: turn.role === "assistant" ? open.accountId : null,
          text: turn.text,
        });
        this.emit(sessionId, { kind: "message", message });
      }
      this.store.setCursor(sessionId, open.vendor, {
        nativeSessionId: open.nativeSessionId,
        ...(sawCatchUp ? { seenSeq: this.store.lastSeq(sessionId) } : { seenSeq: before.seenSeq, missed: before.missed }),
        forkOnResume: false,
      });
    } finally {
      this.terminals.delete(sessionId);
      this.emit(sessionId, { kind: "state", running: false, session: this.store.requireSession(sessionId), terminal: false });
      this.changed();
      this.drain(sessionId);
    }
  }

  /**
   * Copies a session into a new one that carries on separately. A vendor that can fork its native
   * conversation does so on the copy's first turn; any other starts the copy from the transcript.
   */
  fork(sessionId: string): Session {
    const source = this.store.requireSession(sessionId);
    const copy = this.store.forkSession(sessionId, truncate(`${source.title} (fork)`, 200));
    for (const [vendor, driver] of Object.entries(this.drivers) as [Vendor, Driver][]) {
      const cursor = this.store.getCursor(sessionId, vendor);
      if (cursor.nativeSessionId && driver.forksNativeSessions) this.store.setCursor(copy.id, vendor, { ...cursor, forkOnResume: true });
    }
    this.system(copy.id, `Forked from "${source.title}".`);
    this.changed();
    return copy;
  }

  /**
   * Answers a question from what the session already knows without adding to its transcript or its
   * native conversation, so it can be asked while a turn is running.
   * @throws {Error} when the vendor is not set up or the answer could not be produced.
   */
  /**
   * The commands the session's vendor app offers after "/", for the session's account and folder. A list is
   * kept for ten minutes per account and folder; one that came back empty is asked for again next time.
   */
  async slashCommands(sessionId: string): Promise<SlashCommand[]> {
    const session = this.store.requireSession(sessionId);
    const driver = this.drivers[session.vendor];
    if (!driver?.listCommands || this.removedFolder(sessionId)) return [];
    const account = this.account(session.accountId);
    const key = `${account.id}\n${session.cwd}`;
    const kept = this.commandLists.get(key);
    if (kept && Date.now() - kept.at < COMMAND_LIST_TTL_MS) return kept.list;
    const list = withSecrets(account)
      .then((ready) => driver.listCommands!(ready, session.cwd, AbortSignal.timeout(COMMAND_LIST_TIMEOUT_MS)))
      .catch(() => []);
    this.commandLists.set(key, { at: Date.now(), list });
    const commands = await list;
    if (!commands.length) this.commandLists.delete(key);
    return commands;
  }

  async sideQuestion(sessionId: string, question: string): Promise<string> {
    const session = this.store.requireSession(sessionId);
    const driver = this.drivers[session.vendor];
    if (!driver) throw new Error(`${session.vendor} is not set up yet.`);
    if (this.worktrees?.isBusy(session.cwd)) await this.worktrees.settled(session.cwd);
    if (this.removedFolder(sessionId)) throw new Error(FOLDER_REMOVED);
    const cursor = this.store.getCursor(sessionId, session.vendor);
    const fork = Boolean(cursor.nativeSessionId && driver.forksNativeSessions);
    const messages = this.store.listMessages(sessionId);
    const unseen = fork ? unseenAt(cursor, messages) : messages;
    const account = await this.readyAccount(sessionId);
    const result = await driver.runTurn({
      prompt: withCatchUp(`${SIDE_QUESTION}\n\n${question}`, unseen),
      cwd: session.cwd,
      account,
      nativeSessionId: fork ? cursor.nativeSessionId : null,
      forkNative: fork,
      planOnly: true,
      model: session.model,
      effort: session.effort,
      access: "read",
      toolServerUrl: this.options.toolServerUrl?.(sessionId, { refuseCalls: true }) ?? null,
      signal: AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS),
      onEvent: () => {},
    });
    if (result.outcome.status !== "ok") {
      throw new Error("detail" in result.outcome ? result.outcome.detail : "The side question was stopped.");
    }
    return result.text;
  }

  isWaitingForModelChoice(sessionId: string): boolean {
    return this.waiting.has(sessionId);
  }

  /** @throws {Error} naming the vendors KerfL has here when `wanted` is not one of them. */
  private knownVendor(wanted: string): Vendor {
    const vendors = [...new Set(this.config.accounts.map((account) => account.vendor))].filter((vendor) => this.drivers[vendor]);
    const vendor = vendors.find((candidate) => candidate === wanted);
    if (!vendor) throw new Error(`Unknown vendor: ${wanted}. Valid vendors: ${vendors.join(", ")}.`);
    return vendor;
  }

  /** The sessions `sessionId` started itself, archived ones included, without those KerfL started to review its work. */
  private subSessions(sessionId: string): Session[] {
    return this.store.listChildren(sessionId).filter((child) => !child.reviewOf);
  }

  /**
   * Whether a sub-session's work goes on: its turn runs, or waits for an approval or for usage, or sub-sessions of its
   * own are at work, whose reports set it to work again. One that needs another model is not at work: its turn has ended
   * and was reported, and nothing goes on there until the user or a message sets it to work again.
   */
  private workGoesOn(sessionId: string): boolean {
    if (this.isRunning(sessionId) || this.starting.has(sessionId)) return true;
    return this.subSessions(sessionId).some((child) => this.workGoesOn(child.id));
  }

  /**
   * Counts one more sub-session of `parentId` as at work until the result is disposed. It is held while the sub-session
   * is being made, so that several asked for at the same moment cannot all slip past the limit.
   * @throws {Error} naming those at work, when no more can be at the same time.
   */
  private takePlace(parentId: string, title: string): Disposable {
    const most = this.options.subSessionsAtOnce ?? SUB_SESSIONS_AT_ONCE;
    const starting = this.starting.get(parentId) ?? [];
    const atWork = this.subSessions(parentId).filter((child) => this.workGoesOn(child.id));
    const count = atWork.length + starting.length;
    if (count >= most) {
      const doing = (child: Session) => (this.isRunning(child.id) ? truncate(this.stateInWords(child), AT_WORK_CHARS) : "its own sub-sessions are at work");
      const names = [...atWork.map((child) => `- "${child.title}" (${child.id}): ${doing(child)}`), ...starting.map((place) => `- "${place.title}": about to start`)];
      throw new Error(
        `Not started: this session has ${count} sub-session${count === 1 ? "" : "s"} at work, and ${most} is the most at the same time. ` +
          `"${title}" can start when one of them ends, which its report will say:\n${names.join("\n")}`,
      );
    }
    const place = { title };
    this.starting.set(parentId, [...starting, place]);
    return {
      [Symbol.dispose]: () => {
        const left = this.starting.get(parentId)!.filter((other) => other !== place);
        if (left.length > 0) this.starting.set(parentId, left);
        else this.starting.delete(parentId);
      },
    };
  }

  /** The accounts of a vendor a session may go to when nobody names one, the best first: the pool's logins, then its gateways. */
  private startingAccounts(vendor: Vendor): AccountStatus[] {
    const pool = this.accounts().filter((account) => account.vendor === vendor && account.inPool);
    return [...pool.filter(({ gateway }) => !gateway), ...pool.filter(({ gateway }) => gateway)];
  }

  /**
   * The account a sub-session asked for on `wanted` starts on: its parent's when that is the parent's vendor, else
   * the first of that vendor's `startingAccounts` that is logged in and has usage left.
   * @throws {Error} when KerfL does not know the vendor here, or none of its accounts can work now.
   */
  private async childAccount(parent: Session, wanted: string | undefined): Promise<{ vendor: Vendor; accountId: string }> {
    if (wanted === undefined || wanted === parent.vendor) return { vendor: parent.vendor, accountId: parent.accountId };
    const vendor = this.knownVendor(wanted);
    await this.refreshIdentities(60_000);
    const usable = this.startingAccounts(vendor).find(({ availability }) => availability === "ok");
    if (usable) return { vendor, accountId: usable.id };
    const why = this.accounts().filter((account) => account.vendor === vendor).map((account) => {
      if (!account.inPool) return `${account.label} is one that only the user puts a session on`;
      if (account.availability === "logged_out") return `${account.label} is not logged in`;
      return `${account.label} is out of usage${account.limitedUntil ? ` until ${new Date(account.limitedUntil).toLocaleString()}` : ""}`;
    });
    throw new Error(`No ${vendor} account can work now: ${why.join("; ")}. Leave vendor out to start it on ${parent.vendor}.`);
  }

  /** @throws {Error} when a sub-session with this access, or this KerfL, could never show that `line` is met. */
  private requireCheckable(line: FinishLine, access: Access, accountId: string): void {
    if (line.command && (access === "read" || access === "plan")) {
      throw new Error(`Sub-sessions of this session are in ${access === "read" ? "read only" : "plan"} mode and cannot run a check_command. Use done_when.`);
    }
    if (line.condition && this.smallJobAccounts(accountId, "judgeFinish").length === 0) {
      throw new Error("No account here can judge done_when. Use check_command.");
    }
  }

  /**
   * Starts a sub-session of `parentId` on the parent's account, or on another vendor's when asked, and runs its first
   * turn in the background.
   * @throws {Error} when the family is already too deep, too many of the parent's sub-sessions are at work, the model,
   * effort, vendor or finish line asked for cannot be used, or a requested worktree cannot be made.
   */
  async startChild(parentId: string, request: ChildRequest): Promise<Session> {
    const parent = this.store.requireSession(parentId);
    if (this.depth(parent) + 1 > MAX_DEPTH) throw new Error(`Sub-sessions can be nested at most ${MAX_DEPTH} deep.`);
    using _place = this.takePlace(parentId, truncate(request.title, 60));
    const { vendor, accountId } = await this.childAccount(parent, request.vendor);
    const chosen = checkChoice(vendor, request, this.account(accountId));
    const finishLine = request.finishLine ?? null;
    if (finishLine) this.requireCheckable(finishLine, parent.access, accountId);
    const reviewVendor = request.review?.vendor ? this.knownVendor(request.review.vendor) : null;

    let cwd = request.cwd ?? parent.cwd;
    // A folder that was removed is not needed to cut a worktree from what was checked out there.
    if (this.worktrees?.isBusy(cwd)) await this.worktrees.settled(cwd);
    const removed = this.worktrees?.removed(cwd) ?? null;
    const tip = removed && (await removedTip(removed));
    // A worktree is cut from the commit checked out here, so this is where the work starts in either case.
    const base = request.review ? (tip?.commit ?? (await this.options.workFolder?.(cwd))?.head ?? null) : null;
    let branch: string | null = null;
    if (request.worktree) {
      if (!this.options.createWorktree || !this.options.worktreeRoot) throw new Error("Worktrees are not available.");
      const tag = crypto.randomUUID().slice(0, 8);
      const slug = request.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "task";
      const path = join(this.options.worktreeRoot, `${slug}-${tag}`);
      branch = worktreeBranch(path);
      if (removed) await this.options.createWorktree(removed.repo, path, branch, tip!.ref ?? tip!.commit);
      else await this.options.createWorktree(cwd, path, branch);
      if (!this.store.getSession(parentId)) {
        await this.options.removeWorktree?.(path, branch);
        throw new Error("The session that asked for this sub-session was deleted.");
      }
      cwd = path;
    }

    const sameVendor = { model: parent.model, effort: parent.effort };
    const starting = startingModel(vendor, true, this.account(accountId)) ?? (vendor === parent.vendor ? sameVendor : { model: null, effort: null });
    const child = this.store.createSession({
      title: truncate(request.title, 60),
      cwd,
      vendor,
      accountId,
      model: chosen.model ?? starting.model,
      effort: chosen.effort ?? starting.effort,
      access: parent.access,
      parentId,
      branch,
      finishLine,
      review: request.review ? { vendor: reviewVendor, state: "waiting", rounds: 0, findings: [], reviewerId: null, failure: null, base, seen: null, fromSeq: 0 } : null,
    });
    this.askWithoutAuto(child);
    this.system(parentId, `Started sub-session "${child.title}"${branch ? ` on branch ${branch}` : ""}.`);
    this.changed();
    const brief = [request.prompt, ...(finishLine ? [finishLineBrief(finishLine, cwd)] : []), ...(request.review ? [REVIEW_BRIEF] : [])].join("\n\n");
    this.deliver(child.id, `[Brief from the parent session "${parent.title}"]\n${brief}`);
    return child;
  }

  /**
   * Stops the running turn of one of `fromId`'s own sub-sessions. Returns whether it was working.
   * @throws {Error} when `childId` is not a direct sub-session of `fromId`.
   */
  stopChild(fromId: string, childId: string): boolean {
    this.requireChild(fromId, childId);
    const working = this.isRunning(childId);
    this.stop(childId);
    return working;
  }

  /**
   * Archives one of `fromId`'s own sub-sessions with its own sub-sessions.
   * @throws {Error} when it is not a direct sub-session, or it or one of its sub-sessions is working or has a terminal open.
   */
  archiveChild(fromId: string, childId: string): void {
    this.requireChild(fromId, childId);
    const family = [this.store.requireSession(childId), ...this.store.listDescendants(childId)];
    if (family.some((member) => this.isRunning(member.id) || this.terminals.has(member.id))) {
      throw new Error("It or one of its sub-sessions is still working or has a terminal open. Stop it first.");
    }
    this.archive(family);
  }

  /**
   * Archives a session with all its sub-sessions for the user. This takes them out of the list and removes their worktree
   * folders where no work is lost by it; see `removeFolders`. Their conversations and unmerged branches stay.
   * @throws {SessionBusyError} when one of them is working or has a terminal open.
   */
  archiveSession(sessionId: string): void {
    this.archive(this.idleFamily(sessionId));
    stopEarly();
  }

  private archive(sessions: Session[]): void {
    this.store.setArchived(
      sessions.map((session) => session.id),
      Date.now(),
    );
    // What was archived before this may be from a KerfL that kept the folders, and those go only when the user asks.
    void this.removeFolders(sessions.filter((session) => session.archivedAt === null));
    this.changed();
  }

  /**
   * Removes the worktree folders of sessions that were just archived, in the background and one after the other. A folder
   * stays when work would be lost with it, or when it is in use; `lookAtWorktree` has the rules. Its branch goes only
   * once it is merged.
   */
  removeFolders(sessions: Session[]): Promise<Removal[]> {
    return this.worktrees?.remove(sessions.map((session) => session.cwd)) ?? Promise.resolve([]);
  }

  /** Lists which worktree folders of archived sessions could be removed, and changes nothing. It can take minutes. */
  archivedWorktrees(): Promise<ArchivedWorktrees> {
    return this.worktrees?.list() ?? Promise.resolve({ removable: [], bytes: 0, kept: [] });
  }

  /** Removes the folders `archivedWorktrees` calls removable, those of sessions archived long ago included. For the user to ask for. */
  sweepArchivedWorktrees(): Promise<Removal[]> {
    return this.worktrees?.sweep() ?? Promise.resolve([]);
  }

  /** What is known of the session's worktree when KerfL removed the folder and it is not back yet, else null. */
  removedFolder(sessionId: string): RemovedWorktree | null {
    return this.worktrees?.removed(this.store.requireSession(sessionId).cwd) ?? null;
  }

  /** Tells the open pages of the sessions in a worktree folder that it was removed or made again. */
  private folderChanged(folder: string): void {
    for (const { id } of this.worktrees!.sessionsIn(folder)) this.emit(id, { kind: "folder" });
    this.changed();
  }

  /** What an archived session has open that its folder is needed for. */
  private hasOpen(session: Session): string | null {
    if (this.isRunning(session.id) || this.terminals.has(session.id)) return `"${session.title}" works in it`;
    return (this.options.shell?.read(session.id, 1) ?? null) === null ? null : `the shell of "${session.title}" is open in it`;
  }

  /** Whether the session's folder is there and stays there, so that something can start in it right away. */
  private hasFolder(sessionId: string): boolean {
    const { cwd } = this.store.requireSession(sessionId);
    return existsSync(cwd) && (this.worktrees?.isReady(cwd) ?? true);
  }

  /**
   * Has the session's folder there before anything starts in it: makes a worktree folder again that was removed when the
   * session was archived, and says so in the conversation. Returns whether it did.
   * @throws {Error} in words for the user, when there is no folder to start in.
   */
  async enterFolder(sessionId: string): Promise<boolean> {
    const { cwd } = this.store.requireSession(sessionId);
    const isBack = await this.worktrees?.giveBack(cwd).catch((error) => {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`KerfL removed this session's worktree folder when it was archived and cannot make it again: ${why}. Once that is put right, a message starts the session.`);
    });
    if (!isBack) {
      if (!existsSync(cwd)) throw new Error(folderMissing(cwd));
      return false;
    }
    this.system(sessionId, isBack);
    return true;
  }

  /**
   * Has the session's folder there for its shell in the side panel. An archived session's removed folder is left alone:
   * nobody works there until the session comes back.
   * @throws {Error} in words for the user, when a removed worktree folder is not there for the shell.
   */
  async enterFolderForShell(sessionId: string): Promise<void> {
    const { cwd } = this.store.requireSession(sessionId);
    if (!this.worktrees || this.worktrees.isReady(cwd)) return;
    await this.worktrees.settled(cwd);
    if (this.worktrees.isReady(cwd)) return;
    if (this.removedFolder(sessionId) && this.store.requireSession(sessionId).archivedAt !== null) throw new Error(FOLDER_REMOVED);
    await this.enterFolder(sessionId);
  }

  /**
   * Brings an archived session back to the list with the sub-sessions that were archived together with it. One that was
   * archived before it stays where it is, and so does a reviewer, whose review is over. The session's own worktree folder
   * is made again in the background; its sub-sessions get theirs when they are next used, since a lead can have many.
   */
  bringBack(sessionId: string): void {
    const { archivedAt } = this.store.requireSession(sessionId);
    if (archivedAt === null) return;
    const together = this.store.listDescendants(sessionId).filter((member) => member.archivedAt === archivedAt && !member.reviewOf);
    this.store.setArchived([sessionId, ...together.map((member) => member.id)], null);
    this.changed();
    if (!this.worktrees || this.worktrees.isReady(this.store.requireSession(sessionId).cwd)) return;
    this.enterFolder(sessionId).catch((error) => {
      if (this.store.getSession(sessionId)) this.system(sessionId, error instanceof Error ? error.message : String(error), true);
    });
  }

  /**
   * The session with all its sub-sessions, however deep, none of them in use.
   * @throws {SessionBusyError} when one of them is working or has a terminal open.
   */
  private idleFamily(sessionId: string): Session[] {
    const family = [this.store.requireSession(sessionId), ...this.store.listDescendants(sessionId)];
    if (family.some((member) => this.isRunning(member.id) || this.terminals.has(member.id))) throw new SessionBusyError();
    return family;
  }

  /**
   * Deletes a session and all its sub-sessions for good, ends their shells, and removes the worktrees KerfL made for
   * them where that loses no work and no other session uses the folder. The vendors' own conversation files stay.
   * The sessions are gone before anything is waited for, so nothing can start in them meanwhile.
   * @throws {SessionBusyError} when one of them is working or has a terminal open; nothing is deleted then.
   */
  async deleteSession(sessionId: string): Promise<DeletedSessions> {
    const family = this.idleFamily(sessionId);
    const deleted = family.map((member) => member.id);
    this.store.deleteSessions(deleted);
    stopEarly();
    for (const id of deleted) this.forget(id);
    this.changed();

    await Promise.all(deleted.map((id) => this.options.shell?.close(id)));
    const kept: DeletedSessions["kept"] = [];
    const keptBranches: string[] = [];
    for (const folder of new Set(family.map((member) => this.worktrees?.folderOf(member.cwd)))) {
      if (!folder) continue;
      const user = this.worktrees!.sessionsIn(folder)[0];
      if (user) {
        await this.worktrees!.settled(folder);
        if (!this.worktrees!.removed(folder)) kept.push({ path: folder, reason: `"${user.title}" works in it` });
        continue;
      }
      const { at, keptBranch } = await this.worktrees!.forget(folder);
      if (keptBranch) keptBranches.push(keptBranch);
      const reason = at && (await this.options.removeWorktree?.(at, worktreeBranch(folder)));
      if (reason) kept.push({ path: at, reason });
    }
    return { deleted, kept, ...(keptBranches.length > 0 ? { keptBranches } : {}) };
  }

  /** Drops what is held in memory for a deleted session. It was idle, so it has no turn, approval or terminal to end. */
  private forget(sessionId: string): void {
    for (const lists of [this.queued, this.inbox]) lists.delete(sessionId);
    this.waiting.delete(sessionId);
    this.failed.delete(sessionId);
    this.toldOfNoChrome.delete(sessionId);
    this.eventCounts.delete(sessionId);
    this.subscribers.delete(sessionId);
    this.options.computer?.forget(sessionId);
    this.options.signIns?.forget(sessionId);
  }

  private requireChild(fromId: string, childId: string): void {
    if (this.store.getSession(childId)?.parentId !== fromId) throw new Error("A session can only stop or archive its own sub-sessions.");
  }

  /** Moves the task a session is in the middle of to a copy of its conversation, which starts at once on `plan`. */
  handOff(sessionId: string, title: string, plan: string): Session {
    const source = this.store.requireSession(sessionId);
    const copy = this.store.updateSession(this.fork(sessionId).id, { title: truncate(title, 60) });
    this.system(sessionId, `Handed "${copy.title}" off to its own session.`);
    this.deliver(copy.id, `[Handed off from "${source.title}": carry on with this task here]\n${plan}`);
    return copy;
  }

  /**
   * Starts or dismisses a task an agent proposed in `sessionId`, and returns the proposal as it now stands.
   * @throws {Error} when there is no such proposal, it was already answered, or it is too old to start.
   */
  async answerProposal(sessionId: string, itemId: number, start: boolean): Promise<SessionItem> {
    const item = this.store.getItem(sessionId, itemId);
    if (!item || item.kind !== "proposal") throw new Error("No such proposed task.");
    if (item.status !== "open") throw new Error("This proposed task was already answered.");
    let answered: SessionItem = { ...item, status: "dismissed" };
    if (start) {
      if (Date.now() - item.createdAt > PROPOSAL_LIFETIME_MS) throw new Error("This proposed task is more than a week old. Ask for it again.");
      const child = await this.startChild(sessionId, { title: item.title, prompt: item.prompt, worktree: item.worktree });
      answered = { ...item, status: "started", childId: child.id };
    }
    this.updateItem(sessionId, answered);
    return answered;
  }

  /** What a session is doing, as its lead or sub-session is told it. */
  private stateInWords(session: Session): string {
    const now = Date.now();
    const activity = this.activity(session.id);
    const watch = this.watches.get(session.id);
    if (activity === "waiting_for_approval") {
      const { request } = [...this.approvals.values()].find((entry) => entry.request.sessionId === session.id)!;
      return `waiting for the user to ${wantedOfUser(request)}, for ${duration(now - request.createdAt)}`;
    }
    if (activity === "waiting_for_usage") {
      const wait = this.usageWait(session.id)!;
      return `out of usage; continues by itself at ${clock(wait.until)} on ${wait.account}`;
    }
    if (activity === "waiting_for_model_choice") return "out of usage; waiting for the user to pick another model";
    if (activity === "failed") return `its last turn failed ${duration(now - this.failed.get(session.id)!)} ago: ${this.failureReason(session.id)}`;
    if (activity === "working") {
      if (session.review?.state === "reviewing") return `working; a reviewer is looking at its work, round ${session.review.rounds + 1} of ${REVIEW_ROUNDS}`;
      if (watch?.offline) return "working; waiting for the network to come back";
      const doing = watch && this.inTheMiddleOf(watch, now);
      return doing ? `working; ${doing}` : "working";
    }
    if (this.terminals.has(session.id)) return "open in the terminal";
    if (session.archivedAt) return this.removedFolder(session.id) ? "idle, archived; its worktree folder was removed, and comes back when a message brings the session back" : "idle, archived";
    const [wakeUp] = this.wakeUps(session.id);
    return wakeUp ? `idle; wakes itself at ${clock(wakeUp.at)}` : "idle";
  }

  /** The sessions a session may talk to: its parent and its direct sub-sessions. */
  family(sessionId: string): FamilyMember[] {
    const session = this.store.requireSession(sessionId);
    const parent = session.parentId ? this.store.getSession(session.parentId) : null;
    const describe = (member: Session, relation: FamilyMember["relation"]): FamilyMember => ({
      id: member.id,
      title: member.title,
      relation,
      activity: this.activity(member.id),
      state: this.stateInWords(member),
      lastActivity: `${duration(Date.now() - (this.watches.get(member.id)?.activeAt ?? this.store.lastActivityAt(member.id)))} ago`,
      vendor: member.vendor,
      model: this.realModel(member) ?? "default",
      effort: member.effort ?? "default",
      account: this.label(member.accountId),
      context: contextInWords(member),
      cwd: member.cwd,
      branch: member.branch,
      forUser: forUserInWords(this.store.getTodos(member.id).filter((item) => item.status === "needs_user")) || null,
      lastReply: this.lastReply(member.id),
    });
    return [...(parent ? [describe(parent, "parent")] : []), ...this.subSessions(sessionId).map((child) => describe(child, "child"))];
  }

  /**
   * Sends text from one session to its parent or one of its sub-sessions; it is queued if the target is mid-answer.
   * @throws {Error} when the target is not this session's parent or direct sub-session.
   */
  sendBetween(fromId: string, toId: string, text: string): void {
    const from = this.store.requireSession(fromId);
    const member = this.family(fromId).find((candidate) => candidate.id === toId);
    if (!member) throw new Error("A session can only message its parent or its own sub-sessions.");
    const role = member.relation === "parent" ? "sub-session" : "parent session";
    const line = this.store.requireSession(toId).finishLine;
    // Only a message from its lead gives a session its rounds again, or its own wake-ups could go round the cap.
    if (member.relation === "child" && line?.state === "gave_up") this.store.setFinishLine(toId, { ...line, state: "open", rounds: 0, missing: null, run: "none" });
    this.deliver(toId, `[Message from the ${role} "${from.title}"]\n${text}`);
  }

  /** Whether a tool call writes the plan file Claude Code keeps in plan mode, which Claude Code allows on its own. */
  private isPlanFile(accountId: string, input: unknown): boolean {
    const path = (input as { file_path?: unknown } | null)?.file_path;
    const configDir = this.config.accounts.find((account) => account.id === accountId)?.configDir ?? join(homedir(), ".claude");
    return typeof path === "string" && dirname(resolve(path)) === join(configDir, "plans") && path.endsWith(".md");
  }

  pendingApprovals(sessionId: string): ApprovalRequest[] {
    return [...this.approvals.values()].map((entry) => entry.request).filter((request) => request.sessionId === sessionId);
  }

  /**
   * Asks the user whether the agent in `sessionId` may make one tool call, and resolves with their answer.
   * Resolves as a denial if the turn ends or `signal` aborts first. `ask` is set for a question KerfL asks itself, and
   * `toolUseId` is the agent's own id of the call.
   */
  requestApproval(
    sessionId: string,
    tool: string,
    input: unknown,
    signal?: AbortSignal,
    { ask, toolUseId = null }: { ask?: KerflAsk; toolUseId?: string | null } = {},
  ): Promise<ApprovalAnswer> {
    const session = this.store.requireSession(sessionId);
    if (!this.isRunning(sessionId)) return Promise.resolve({ behavior: "deny", message: "No turn is running in this session." });
    if (ask) return this.ask(sessionId, tool, hideSecretsIn(ask), signal);
    const asksUser = USER_INPUT_TOOLS.has(tool);
    if (!asksUser && session.access === "read") return Promise.resolve({ behavior: "deny", message: "This session is read only." });
    if (this.isPlanFile(session.accountId, input)) return Promise.resolve({ behavior: "allow", updatedInput: input as Record<string, unknown> });
    if (!asksUser && (session.access === "full" || this.store.alwaysAllowedTools(sessionId).includes(tool))) return Promise.resolve({ behavior: "allow" });

    // The step itself runs with `input` as the agent wrote it. What the card shows has a key taken out, before it is shortened.
    const shown = hideSecretsIn(input);
    const questions = tool === "AskUserQuestion" ? agentQuestions(shown) : undefined;
    const plan = tool === "ExitPlanMode" ? String((shown as { plan?: unknown } | null)?.plan ?? "") : undefined;
    const request: ApprovalRequest = {
      id: crypto.randomUUID(),
      sessionId,
      tool,
      summary: summarizeInput(shown),
      detail: truncate(JSON.stringify(shown, null, 2) ?? "", APPROVAL_DETAIL_CHARS),
      canAlwaysAllow: !SHELL_TOOLS.has(tool) && !asksUser,
      ...(questions ? { questions } : {}),
      ...(plan !== undefined ? { plan } : {}),
      createdAt: Date.now(),
    };
    return this.waitForAnswer(request, input, toolUseId, signal);
  }

  private ask(sessionId: string, tool: string, ask: KerflAsk, signal?: AbortSignal): Promise<ApprovalAnswer> {
    const request: ApprovalRequest = {
      id: crypto.randomUUID(),
      sessionId,
      tool,
      summary: truncate(ask.detail.split("\n")[0] ?? "", 240),
      detail: truncate(ask.detail, KERFL_ASK_CHARS),
      canAlwaysAllow: ask.alwaysLabel !== undefined,
      allowLabel: ask.allowLabel,
      ...(ask.alwaysLabel !== undefined ? { alwaysLabel: ask.alwaysLabel } : {}),
      createdAt: Date.now(),
    };
    this.kerflAsks.add(request.id);
    return this.waitForAnswer(request, {}, null, signal);
  }

  private waitForAnswer(request: ApprovalRequest, input: unknown, toolUseId: string | null, signal?: AbortSignal): Promise<ApprovalAnswer> {
    const { id, sessionId, tool, summary, createdAt } = request;
    this.approvalInputs.set(id, input);
    this.store.addCard({ id, sessionId, tool, summary, toolUseId, askedAt: createdAt });
    return new Promise((resolve) => {
      let takeNoticeBack = () => {};
      const settle = (answer: ApprovalAnswer, ending: CardEnding) => {
        this.approvalInputs.delete(request.id);
        this.kerflAsks.delete(request.id);
        if (!this.approvals.delete(request.id)) return;
        this.store.endCard(id, ending);
        takeNoticeBack();
        this.noteActivity(sessionId);
        this.store.setTurnWaitingOnUser(sessionId, this.pendingApprovals(sessionId).length > 0);
        resolve(answer);
        this.emit(sessionId, { kind: "approval_resolved", id: request.id });
        this.changed();
      };
      this.approvals.set(request.id, { request, settle, waitedMs: 0 });
      this.store.setTurnWaitingOnUser(sessionId, true);
      const cancelled = () => settle({ behavior: "deny", message: "The request was cancelled." }, this.running.get(sessionId)?.signal.aborted ? "stopped" : "withdrawn");
      signal?.addEventListener("abort", cancelled, { once: true });
      this.emit(sessionId, { kind: "approval", request });
      this.changed();
      takeNoticeBack = this.tellLeadOfCard(request);
    });
  }

  /**
   * Records the user's answer to a pending approval. `allow_always` also approves that tool for the rest of the session.
   * `answers` (question text to the chosen labels) answers an AskUserQuestion; `message` is said back to the agent
   * with a denial, such as what to change in a plan.
   * @throws {Error} when the approval is not pending in this session.
   */
  resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
    extra: { answers?: Record<string, string>; message?: string } = {},
  ): void {
    const entry = this.approvals.get(approvalId);
    if (!entry || entry.request.sessionId !== sessionId) throw new Error("That approval is no longer waiting.");
    if (this.kerflAsks.has(approvalId)) {
      if (decision === "deny") entry.settle({ behavior: "deny", message: "The user said no." }, "refused");
      else if (decision === "allow_always" && entry.request.canAlwaysAllow) entry.settle({ behavior: "allow", always: true }, "always_allowed");
      else entry.settle({ behavior: "allow" }, "allowed");
      return;
    }
    const always = decision === "allow_always" && entry.request.canAlwaysAllow;
    if (always) {
      this.store.allowToolAlways(sessionId, entry.request.tool);
      this.emit(sessionId, { kind: "always_allowed", tools: this.store.alwaysAllowedTools(sessionId) });
    }
    if (decision === "deny") {
      const said = extra.message?.trim();
      const fallback = entry.request.plan !== undefined ? "The user wants to keep planning." : entry.request.questions ? "The user chose not to answer." : "The user denied this action.";
      entry.settle({ behavior: "deny", message: said ? `${fallback} They said: ${said}` : fallback }, "refused");
      return;
    }
    const input = (this.approvalInputs.get(approvalId) ?? {}) as Record<string, unknown>;
    const { access, accountId } = this.store.requireSession(sessionId);
    if (entry.request.plan !== undefined && access === "plan") {
      const session = this.store.updateSession(sessionId, { access: afterPlan(this.account(accountId)) });
      this.emit(sessionId, { kind: "state", running: this.isRunning(sessionId), session });
      this.changed();
    }
    if (entry.request.questions) {
      entry.settle({ behavior: "allow", updatedInput: { ...input, answers: extra.answers ?? {} } }, "allowed");
      return;
    }
    entry.settle({ behavior: "allow", updatedInput: input }, always ? "always_allowed" : "allowed");
  }

  /** Takes back the user's Always allow for a tool in a session, so that its next use asks as before the click. */
  askAgainFor(sessionId: string, tool: string): void {
    this.store.requireSession(sessionId);
    this.store.askAgainFor(sessionId, tool);
    this.emit(sessionId, { kind: "always_allowed", tools: this.store.alwaysAllowedTools(sessionId) });
  }

  /** Gives a session's agent a line from KerfL: in the middle of its turn when it can take one there, else as `deliver` does. */
  tell(sessionId: string, text: string): void {
    if (this.store.getSession(sessionId)?.archivedAt) return;
    if (!this.steer(sessionId, "note", text)) this.deliver(sessionId, text);
  }

  /**
   * Queues text from another session for `sessionId`. It goes out now if the session is idle, or if its agent only
   * waits on background tasks; else once the answer being written is done, or when the turn ends. Text for a
   * session that was deleted is dropped.
   */
  private deliver(sessionId: string, text: string): void {
    if (!this.store.getSession(sessionId)) return;
    const queue = this.inbox.get(sessionId) ?? [];
    queue.push(text);
    this.inbox.set(sessionId, queue);
    if (!this.isRunning(sessionId)) this.drain(sessionId);
    else if (this.onlyWaiting.has(sessionId)) this.steerInbox(sessionId);
  }

  private drain(sessionId: string): void {
    const queue = this.inbox.get(sessionId);
    if (!queue || queue.length === 0 || this.isRunning(sessionId) || this.terminals.has(sessionId)) return;
    this.inbox.delete(sessionId);
    const text = queue.join("\n\n");
    const message = this.store.appendMessage(sessionId, { role: "note", vendor: null, accountId: null, text });
    this.emit(sessionId, { kind: "message", message });
    this.runTurn(sessionId, asGiven("note", text), message.seq, "session").catch((error) => console.error(`[${sessionId}]`, error));
  }

  /**
   * `restarts` is how often this turn was already carried on after a restart cut it off. `waited` is set for a turn
   * that waited for usage when KerfL last stopped: it goes on waiting, then carries on from where it left off.
   * `atReview` is set for a turn whose work was being reviewed when KerfL last stopped: it goes on with the review.
   */
  private async runTurn(
    sessionId: string,
    prompt: string,
    promptSeq: number | null,
    origin: TurnOrigin,
    attachments: Attachment[] = [],
    restarts = 0,
    waited: WaitingTurn | null = null,
    atReview = false,
  ): Promise<AttemptEnd> {
    const controller = new AbortController();
    this.running.set(sessionId, controller);
    // A session at work belongs in the list, where the user sees it and can stop it. A reviewer works for another one.
    if (!this.store.requireSession(sessionId).reviewOf) this.store.setArchived([sessionId], null);
    this.watches.set(sessionId, { activeAt: Date.now(), quietMs: 0, told: false, awakeMs: 0, steps: new Map(), backgroundTasks: 0, offline: false });
    this.store.openTurn(sessionId, origin, restarts);
    const newMessage = promptSeq !== null && !waited;
    let towardsFinish = origin === "session" && this.startTowardsFinish(sessionId, newMessage);
    if (atReview) towardsFinish = this.store.requireSession(sessionId).finishLine !== null;
    const before = origin === "session" ? this.startTowardsReview(sessionId, newMessage ? promptSeq : null) : null;
    let reviewNews = before !== null && (atReview || !reviewOver(before));
    this.startedAt.set(sessionId, Date.now());
    this.live.set(sessionId, []);
    this.waiting.delete(sessionId);
    this.failed.delete(sessionId);
    this.store.setSuggestion(sessionId, null);
    this.emit(sessionId, { kind: "state", running: true, session: this.store.requireSession(sessionId) });
    this.changed();
    let end: AttemptEnd = "failed";
    let stoppedWaiting = false;
    let madeFolder = false;
    const replies: string[] = waited?.replies ?? (before && !newMessage ? this.repliesAfter(sessionId, before.fromSeq) : []);
    try {
      if (!this.hasFolder(sessionId)) madeFolder = (await Promise.race([this.enterFolder(sessionId), aborted(controller.signal)])) === true;
      let cutOff: CutOff | null = waited;
      this.setUnread(sessionId, waited?.unread ?? []);
      let wait = waited;
      const maxAttempts = this.config.accounts.length + 1;
      let reconnects = 0;
      let attempts = 0;
      for (let goOnWaiting = waited !== null; ; goOnWaiting = false) {
        if (attempts === maxAttempts) {
          const why = "each account this turn moved to ran out of usage or was logged out";
          this.system(sessionId, `Stopped after ${maxAttempts} attempts: ${why}. Send a message to carry on.`, true);
          break;
        }
        const resuming = cutOff?.producedOutput ?? false;
        const task = resuming ? CONTINUE_PROMPT : prompt;
        const attemptPrompt = cutOff?.lostTasks ? `${task}\n\n${lostTasksNote(cutOff.lostTasks)}` : task;
        const result: AttemptResult = atReview ? { end: "ok" } : goOnWaiting
          ? { retry: { ...NOTHING_DONE, unread: cutOff?.unread ?? [] }, usedUp: true }
          : await this.attempt(sessionId, attemptPrompt, resuming ? null : promptSeq, controller.signal, replies, resuming ? [] : attachments, cutOff);
        if ("end" in result) {
          end = result.end;
          towardsFinish ||= origin === "session" && this.finishLineOpen(sessionId);
          let next = end === "ok" && towardsFinish && !atReview ? await this.nextRound(sessionId, controller.signal) : null;
          if (!next && end === "ok" && before) {
            const review = await this.reviewRound(sessionId, replies, controller.signal, atReview);
            reviewNews ||= review !== "unchanged";
            next = review === "unchanged" ? null : review;
            if (next && next !== "stopped") replies.push(ANSWERS_REVIEW);
          }
          atReview = false;
          if (next === "stopped") end = "stopped";
          if (!next || next === "stopped") break;
          ({ prompt, promptSeq, attachments } = next);
          cutOff = null;
          wait = null;
          reconnects = 0;
          attempts = 0;
          continue;
        }
        attempts += 1;
        cutOff = {
          producedOutput: resuming || result.retry.producedOutput,
          lostTasks: result.retry.lostTasks + (result.retry.producedOutput ? 0 : (cutOff?.lostTasks ?? 0)),
          unread: result.retry.unread,
        };
        if (result.offline !== undefined && !controller.signal.aborted) {
          attempts -= 1;
          const watch = this.watches.get(sessionId)!;
          watch.offline = true;
          const gaveUp = await this.waitToReconnect(sessionId, result.offline, ++reconnects, controller.signal);
          watch.offline = false;
          if (gaveUp) {
            this.system(sessionId, gaveUp, true);
            break;
          }
        }
        if (result.usedUp && !controller.signal.aborted) {
          const { vendor, accountId, reviewOf } = this.store.requireSession(sessionId);
          if (reviewOf) {
            // A report waits for this review, so it is given up rather than put off until there is usage.
            this.system(sessionId, `${this.whyUnavailable(accountId)} ${inPool(this.account(accountId)) ? `No other ${vendor} account has usage left.` : ONLY_BY_HAND}`, true);
            break;
          }
          const sameWait: WaitingTurn | null = result.retry.producedOutput ? null : wait;
          if (sameWait && !goOnWaiting) this.countUsageTry(sameWait);
          wait = {
            ...(sameWait ?? { since: Date.now(), tries: 0, until: 0, accountId: "", notBefore: 0 }),
            ...{ prompt, promptSeq, attachments, replies },
            ...cutOff,
          };
          const waitEnded = await this.waitForUsage(sessionId, wait, controller.signal);
          if (waitEnded === "gave up") {
            const session = this.store.requireSession(sessionId);
            this.askForModel(session, this.account(session.accountId));
            end = "waiting_for_model_choice";
            break;
          }
          stoppedWaiting = controller.signal.aborted;
          attempts = 0;
          if (waitEnded === "left") wait = null;
          if (this.store.requireSession(sessionId).vendor !== vendor) {
            this.setUnread(sessionId, []);
            this.keepUnseen(sessionId, cutOff.unread, vendor);
            cutOff.unread = [];
          }
        }
        if (controller.signal.aborted) {
          this.system(sessionId, STOPPED);
          end = "stopped";
          break;
        }
      }
    } catch (error) {
      this.system(sessionId, `Turn failed: ${error instanceof Error ? error.message : String(error)}`, true);
    } finally {
      this.store.closeTurn(sessionId);
      this.running.delete(sessionId);
      this.watches.delete(sessionId);
      this.startedAt.delete(sessionId);
      this.live.delete(sessionId);
      // However the turn ended, the agent has yet to hear of these.
      this.keepUnseen(sessionId, this.unread.get(sessionId) ?? []);
      for (const map of [this.steering, this.steered, this.unread, this.unreadIds, this.unreadMessages]) map.delete(sessionId);
      this.onlyWaiting.delete(sessionId);
      this.accessSetters.delete(sessionId);
      this.options.computer?.releaseInput(sessionId);
      for (const entry of [...this.approvals.values()]) {
        if (entry.request.sessionId === sessionId) entry.settle({ behavior: "deny", message: "The turn ended." }, controller.signal.aborted ? "stopped" : "withdrawn");
      }
      if (end === "waiting_for_model_choice") this.waiting.add(sessionId);
      if (end === "failed") this.failed.set(sessionId, Date.now());
      const session = this.store.requireSession(sessionId);
      this.emit(sessionId, { kind: "state", running: false, session });
      this.changed();
      if (origin === "session" && session.parentId) this.report(session, end, replies, towardsFinish, reviewNews);
      else if (end === "failed") this.tellLead(session, `failed a turn the user started in it: ${this.failureReason(sessionId)}`);
      else if (end === "waiting_for_model_choice") this.tellLead(session, "is out of usage and is waiting for the user to pick another model.");
      this.tellLeadForUser(session);
      if (origin === "user" && promptSeq !== null && end === "ok" && replies.length > 0) this.suggestNext(sessionId, prompt, replies.join("\n\n"));
      // Sending what waits would start a turn that waits for usage all over again, right after the user stopped this one.
      if (!stoppedWaiting) {
        this.sendQueued(sessionId, end);
        this.drain(sessionId);
      }
      // Only a reviewer stays archived while it answers, so the folder it was given goes again.
      if (madeFolder && session.archivedAt !== null) void this.removeFolders([session]);
    }
    return end;
  }

  /**
   * Readies a session's finish line for a turn that the user did not start, and returns whether the turn works towards
   * one. A turn that starts with a new message needs a new run of the command; one that carries on keeps its last run.
   */
  private startTowardsFinish(sessionId: string, newMessage: boolean): boolean {
    if (!this.finishLineOpen(sessionId)) return false;
    const line = this.store.requireSession(sessionId).finishLine!;
    if (newMessage) this.store.setFinishLine(sessionId, { ...line, state: "open", run: "none" });
    return true;
  }

  /** Whether the session has a finish line that it can still reach. */
  private finishLineOpen(sessionId: string): boolean {
    const state = this.store.requireSession(sessionId).finishLine?.state;
    return state === "open" || state === "unchecked";
  }

  /**
   * Checks the finish line after a round that ended well, and records where it stands. When it is not met and rounds are
   * left, returns what the turn goes on with: what is missing, together with anything that waited for the session.
   * Returns null when the turn is over: the line is met, given up on or cannot be judged, the agent says it is blocked,
   * or its own wake-up or a report from its own working sub-sessions starts its next turn. Returns "stopped" when the user
   * stopped it.
   */
  private async nextRound(sessionId: string, signal: AbortSignal): Promise<NextRound | "stopped" | null> {
    const session = this.store.requireSession(sessionId);
    const line = session.finishLine;
    if (!line) return null;
    if (this.subSessionsAtWork(sessionId)) {
      this.store.setFinishLine(sessionId, { ...line, missing: "Not checked yet: its own sub-sessions are still working." });
      return null;
    }
    let missing = commandMissing(line);
    if (missing === null && line.condition) {
      const verdict = await this.judgeFinish(session, line.condition, signal);
      if (signal.aborted) {
        this.system(sessionId, STOPPED);
        return "stopped";
      }
      if (!verdict) {
        this.setFinishLine(sessionId, { ...afterRound(line, "Not judged."), state: "unchecked" });
        return null;
      }
      if (!verdict.met) missing = verdict.missing;
    }
    const lastReply = this.store.listMessages(sessionId).findLast((message) => message.role === "assistant");
    const blocked = missing !== null && saysBlocked(lastReply?.text ?? "");
    const wakes = this.wakeUps(sessionId).length > 0;
    const paused = wakes ? "The sub-session has set itself a wake-up and goes on then. " : blocked ? "The sub-session says it is blocked; its report says on what. " : "";
    const checked = afterRound(line, missing === null ? null : `${paused}${missing}`);
    if (checked.state !== "open" || paused) {
      this.setFinishLine(sessionId, checked);
      return null;
    }

    this.store.setFinishLine(sessionId, { ...checked, run: "none" });
    return this.carryOn(sessionId, nextRoundText(checked, session.cwd), finishLineStatus(checked));
  }

  private subSessionsAtWork(sessionId: string): boolean {
    return this.subSessions(sessionId).some((child) => this.isRunning(child.id) || this.waiting.has(child.id));
  }

  /**
   * Readies a session for another round of its turn on `round`, KerfL's own words to it, and returns that with anything
   * that waited for the session. When the user's words waited, the chat shows those and says `status` before them.
   */
  private carryOn(sessionId: string, round: string, status: string): NextRound {
    this.store.openTurn(sessionId, "session", 0);
    this.live.set(sessionId, []);
    this.emit(sessionId, { kind: "state", running: true, session: this.store.requireSession(sessionId) });
    const queued = this.queuedMessages(sessionId);
    if (queued.length > 0) {
      const { text, attachments } = asOne(queued);
      this.setQueued(sessionId, []);
      this.system(sessionId, status);
      const message = this.store.appendMessage(sessionId, { role: "user", vendor: null, accountId: null, text, attachments });
      this.emit(sessionId, { kind: "message", message });
      return { prompt: `${text}\n\n${round}`, promptSeq: message.seq, attachments };
    }
    const inbox = this.inbox.get(sessionId) ?? [];
    this.inbox.delete(sessionId);
    const message = this.store.appendMessage(sessionId, { role: "note", vendor: null, accountId: null, text: [round, ...inbox].join("\n\n") });
    this.emit(sessionId, { kind: "message", message });
    return { prompt: inbox.length > 0 ? `${asGiven("note", inbox.join("\n\n"))}\n\n${round}` : round, promptSeq: message.seq, attachments: [] };
  }

  /** Saves where a finish line stands after a check that ended the turn, and says so in the transcript. */
  private setFinishLine(sessionId: string, line: FinishLine): void {
    this.store.setFinishLine(sessionId, line);
    this.system(sessionId, finishLineStatus(line));
  }

  /**
   * Notes which message begins a turn on work that is to be reviewed; null when the turn carries on an earlier one.
   * Returns where the review stands, or null when nobody reviews the session's work.
   */
  private startTowardsReview(sessionId: string, promptSeq: number | null): Review | null {
    const { review } = this.store.requireSession(sessionId);
    if (!review || promptSeq === null) return review;
    const now = { ...review, fromSeq: promptSeq };
    this.store.setReview(sessionId, now);
    return now;
  }

  /** What the session said after message `seq`, with a line where it began to answer a review's findings. */
  private repliesAfter(sessionId: string, seq: number): string[] {
    return this.store.listMessages(sessionId).flatMap(({ role, text, seq: at }) => {
      if (at <= seq) return [];
      if (role === "note" && text.startsWith(REVIEW_NOTE)) return [ANSWERS_REVIEW];
      return role === "assistant" ? [text] : [];
    });
  }

  /** Why the session's work is not done although its turn ended well, or null when it is. */
  private goesOnLater(sessionId: string): string | null {
    if (this.subSessionsAtWork(sessionId)) return "its own sub-sessions are still working";
    if (this.wakeUps(sessionId).length > 0) return "it has set itself a wake-up and goes on then";
    const lastReply = this.store.listMessages(sessionId).findLast((message) => message.role === "assistant");
    return saysBlocked(lastReply?.text ?? "") ? "it says it is blocked, and its report says on what" : null;
  }

  /**
   * Has the session's work reviewed once its turn is done, and records where the review stands. Work a reviewer has
   * passed or given up on is looked at again only after it changed. Returns what the turn goes on with when there are
   * findings to answer. Returns null when the report can go out: the review has its outcome, or the work goes on later.
   * Returns "unchanged" when an earlier outcome still stands, and "stopped" when the user stopped the turn. `resumed`
   * when KerfL last stopped in the middle of the look.
   */
  private async reviewRound(sessionId: string, replies: string[], signal: AbortSignal, resumed: boolean): Promise<NextRound | "unchanged" | "stopped" | null> {
    const session = this.store.requireSession(sessionId);
    let review = session.review!;
    if (resumed && review.state !== "reviewing") return null;
    const folder = (await this.options.workFolder?.(session.cwd)) ?? null;
    const edits = this.store.listToolCalls(sessionId).filter((step) => EDIT_TOOLS.has(step.name)).length;
    const seen = `${folder?.mark ?? "no repository"}, ${edits} edits`;
    if (!resumed) {
      const settled = review.state === "passed" || review.state === "findings";
      if (settled && review.seen === seen) return "unchanged";
      if (reviewOver(review)) review = { ...review, state: "waiting", rounds: 0, findings: [], reviewerId: null, failure: null };
      if (this.goesOnLater(sessionId)) {
        this.setReview(sessionId, review);
        return null;
      }
      this.store.openTurn(sessionId, "session", 0);
      this.system(sessionId, `A separate reviewer is looking at this work, round ${review.rounds + 1} of ${REVIEW_ROUNDS}.`);
    }
    this.setReview(sessionId, { ...review, state: "reviewing", seen });
    const looked = await this.look(session, folder, replies, signal, resumed).catch((error) => ({ failure: error instanceof Error ? error.message : String(error) }));
    review = this.store.requireSession(sessionId).review!;
    if (signal.aborted) {
      this.setReview(sessionId, { ...review, state: review.rounds > 0 ? "fixing" : "waiting" });
      this.system(sessionId, STOPPED);
      return "stopped";
    }
    if ("failure" in looked) {
      this.settleReview(sessionId, { ...review, state: "failed", failure: looked.failure });
      return null;
    }
    review = { ...review, rounds: review.rounds + 1, findings: looked.findings };
    const mustFix = looked.findings.some(matters);
    if (!mustFix || review.rounds >= REVIEW_ROUNDS) {
      this.settleReview(sessionId, { ...review, state: mustFix ? "findings" : "passed" });
      return null;
    }
    this.setReview(sessionId, { ...review, state: "fixing" });
    const line = this.store.requireSession(sessionId).finishLine;
    // What was met may not be after the fixes, so it is checked at least once more, within the rounds it has.
    if (line) this.store.setFinishLine(sessionId, { ...line, state: "open", rounds: Math.min(line.rounds, line.maxRounds - 1), missing: "It is checked again once the review's findings are answered.", run: "none" });
    const text = findingsText(review, line && finishLineTerms(line, session.cwd));
    return this.carryOn(sessionId, text, `The review found something to answer, round ${review.rounds} of ${REVIEW_ROUNDS}.`);
  }

  /** Has a reviewer look at the session's work once. Returns what it found, or why there is no verdict. */
  private async look(session: Session, folder: WorkFolder | null, replies: string[], signal: AbortSignal, resumed: boolean): Promise<{ findings: ReviewFinding[] } | { failure: string }> {
    const review = this.store.requireSession(session.id).review!;
    const known = review.reviewerId ? this.store.getSession(review.reviewerId) : null;
    const kept = known && !this.isRunning(known.id) ? known : null;
    const reviewer = kept ?? (await this.startReviewer(session));
    // After a restart the reviewer has its request already, and may even have answered it.
    let asked = resumed && kept ? this.store.listMessages(kept.id).findLast((message) => message.role === "note") : undefined;
    let findings = asked ? readVerdict(this.repliesAfter(reviewer.id, asked.seq).join("\n\n")) : null;
    if (!asked) {
      const knowsTask = Boolean(kept && this.store.getCursor(kept.id, kept.vendor).nativeSessionId);
      const [brief, ...later] = this.store.listMessages(session.id).filter((message) => message.role === "user" || message.role === "note");
      const request = reviewRequest({
        brief: brief?.text ?? "",
        later: later.flatMap(({ role, text }) => {
          const from = role === "user" ? 0 : text.indexOf(FROM_PARENT);
          return from < 0 ? [] : [text.slice(from)];
        }),
        report: reportBody(knowsTask ? replies.slice(replies.lastIndexOf(ANSWERS_REVIEW) + 1) : replies, REPORT_CHARS) || "(no reply text)",
        place: {
          cwd: session.cwd,
          branch: session.branch,
          base: folder && ((session.branch ? folder.base : null) ?? review.base ?? folder.base ?? folder.head),
          runsCommands: reviewer.access !== "read",
          limit: duration(REVIEW_LIMIT_MS),
        },
        found: review.rounds > 0 ? review.findings : null,
        knowsTask,
      });
      asked = this.tellReviewer(reviewer.id, request);
    }
    for (let askedAgain = false; !findings && !signal.aborted; askedAgain = true) {
      if (askedAgain) {
        // Not while the user talks to the reviewer, which is a turn of its own.
        if (asked.text === ASK_FOR_VERDICT || this.isRunning(reviewer.id)) return { failure: "the reviewer gave no verdict KerfL could read" };
        asked = this.tellReviewer(reviewer.id, ASK_FOR_VERDICT);
      }
      const { seq, text } = asked;
      const stop = () => this.interrupt(reviewer.id);
      signal.addEventListener("abort", stop, { once: true });
      const end = await this.runTurn(reviewer.id, text, seq, "session").finally(() => signal.removeEventListener("abort", stop));
      if (end !== "ok") {
        const why = this.store.listMessages(reviewer.id).findLast((message) => message.error && message.seq > seq);
        return { failure: why ? truncate(why.text, REASON_CHARS) : end === "stopped" ? "the reviewer was stopped" : "the reviewer did not finish" };
      }
      findings = readVerdict(this.repliesAfter(reviewer.id, seq).join("\n\n"));
    }
    return findings ? { findings } : { failure: "it was stopped" };
  }

  /** Puts KerfL's words to a reviewer into its conversation. */
  private tellReviewer(reviewerId: string, text: string): Message {
    const message = this.store.appendMessage(reviewerId, { role: "note", vendor: null, accountId: null, text });
    this.emit(reviewerId, { kind: "message", message });
    return message;
  }

  /**
   * Makes the session that reviews `session`'s work, on the strong model. It counts for no limit on sub-sessions, and
   * runs commands only where the session it reviews may, its account has Auto, and its vendor's driver keeps them from
   * changing the work.
   */
  private async startReviewer(session: Session): Promise<Session> {
    const vendor = session.review?.vendor ?? session.vendor;
    if (vendor !== session.vendor) await this.refreshIdentities(60_000);
    const accounts = this.startingAccounts(vendor);
    const own = this.accounts().find(({ id }) => id === session.accountId && vendor === session.vendor);
    const account = own ?? accounts.find(({ availability }) => availability === "ok") ?? accounts[0];
    if (!account) throw new Error(`there is no ${vendor} account here that KerfL may choose by itself`);
    const runsCommands = this.drivers[vendor]?.reviewsWithCommands && account.hasAuto && (session.access === "auto" || session.access === "full");
    const reviewer = this.store.createSession({
      ...{ title: truncate(`Review: ${session.title}`, 60), cwd: session.cwd, vendor, accountId: account.id },
      ...(startingModel(vendor, true, this.account(account.id)) ?? { model: null, effort: null }),
      ...{ access: runsCommands ? "auto" : "read", parentId: session.id, reviewOf: session.id },
    });
    this.setReview(session.id, { ...this.store.requireSession(session.id).review!, reviewerId: reviewer.id });
    return reviewer;
  }

  /** Saves where a review stands and shows it. */
  private setReview(sessionId: string, review: Review): void {
    this.store.setReview(sessionId, review);
    this.emit(sessionId, { kind: "state", running: this.isRunning(sessionId), session: this.store.requireSession(sessionId) });
    this.changed();
  }

  /** Records a review's outcome, says it in the transcript, and takes the reviewer out of the list. */
  private settleReview(sessionId: string, review: Review): void {
    const { reviewerId } = review;
    if (reviewerId && !this.isRunning(reviewerId)) this.store.setArchived([reviewerId], Date.now());
    this.setReview(sessionId, review);
    this.system(sessionId, reviewStatus(review));
  }

  /**
   * Has a small model judge a finish line's condition on the session's transcript, on each of the accounts for it that
   * can, in turn. Null when none gave a verdict.
   */
  private async judgeFinish(session: Session, condition: string, signal: AbortSignal): Promise<FinishVerdict | null> {
    const order = this.smallJobAccounts(session.accountId, "judgeFinish").filter(({ id }) => !this.isUnavailable(id));
    const transcript = judgedTranscript(this.store.listMessages(session.id), this.store.listToolCalls(session.id));
    const evidence = { condition, folder: session.cwd, transcript };
    for (const account of order.length === 1 ? [...order, ...order] : order) {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(JUDGE_TIMEOUT_MS)]);
      const verdict = await withSecrets(account)
        .then((ready) => this.drivers[account.vendor]!.judgeFinish!(ready, evidence, limit))
        .catch(() => null);
      if (verdict || signal.aborted) return verdict;
    }
    return null;
  }

  /** Follows the runs of the finish line's command in one attempt, or null when there is no command to follow. */
  private followCheck(session: Session): CheckRuns | null {
    const line = session.finishLine;
    if (!line?.command || line.state === "met") return null;
    return new CheckRuns(line.command, line.run, (run) => {
      const now = this.store.requireSession(session.id).finishLine;
      if (now) this.store.setFinishLine(session.id, { ...now, run });
    });
  }

  /** Whether a step changes files of the session's work: any edit but one by its full path outside the session's folder. */
  private editsWork(session: Session, step: { name: string; summary: string }): boolean {
    if (!EDIT_TOOLS.has(step.name)) return false;
    if (!isAbsolute(step.summary)) return true;
    const inside = relative(realPath(session.cwd), realPath(step.summary));
    return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  }

  /**
   * `towardsFinish` when the turn worked towards a finish line, so the report says where that stands. `reviewNews` when
   * the turn's work was or is to be reviewed, so the report leads with where that stands. What a reviewer says goes to
   * `look` instead.
   */
  private report(session: Session, end: AttemptEnd, replies: string[], towardsFinish: boolean, reviewNews: boolean): void {
    if (session.reviewOf) return;
    const outcome: Record<AttemptEnd, string> = {
      ok: FINISHED_TURN,
      stopped: "was stopped by the user",
      failed: `failed its turn (${this.failureReason(session.id)})`,
      waiting_for_model_choice: "is out of usage and is waiting for the user to pick another model",
    };
    const forUser = this.newForLead(session);
    const body = `${replies.length > 0 ? reportBody(replies, REPORT_CHARS) : "(no reply text)"}${forUser ? `\n\n[From KerfL: this sub-session ${forUser}]` : ""}`;
    const finish = towardsFinish && session.finishLine ? ` ${finishLineStatus(session.finishLine)}` : "";
    const about = `Sub-session "${session.title}" (${session.id}) ${outcome[end]}.${finish}`;
    const { review } = session;
    if (!review || !reviewNews) return this.deliver(session.parentId!, `[${about} Its report:]\n${body}`);
    const pending = end === "ok" ? this.goesOnLater(session.id) : "its turn did not finish";
    const findings = reportedFindings(review);
    this.deliver(session.parentId!, `[${reviewStatus(review, pending)} ${about}${findings ? `]\n${findings}\n\n[` : " "}Its report:]\n${body}`);
  }

  /**
   * Finds out where the user's Chrome is, unless that was asked a short while ago. To be awaited before a turn or a terminal
   * starts, which then go by what is known.
   */
  async lookForChrome(sessionId: string): Promise<void> {
    const session = this.store.requireSession(sessionId);
    if (session.vendor === "claude" && !session.reviewOf) await this.options.chrome?.look(this.account(session.accountId));
  }

  private chromeRoute(session: Session): ChromeRoute | undefined {
    return session.vendor === "claude" ? this.options.chrome?.route(this.account(session.accountId), session.cwd) : undefined;
  }

  /** What the session's next turn runs with. `account` is its account, with the keys it names looked up. */
  private turnSetup(session: Session, account: Account): TurnSetup {
    const cursor = this.store.getCursor(session.id, session.vendor);
    return {
      cwd: session.cwd,
      account,
      nativeSessionId: cursor.nativeSessionId,
      forkNative: Boolean(cursor.forkOnResume),
      planOnly: false,
      model: session.model,
      effort: session.effort,
      access: session.access,
      toolServerUrl: this.options.toolServerUrl?.(session.id) ?? null,
      guidance: sessionGuidance(session, this.options.notifyUrl?.(session.id)),
      chrome: this.chromeRoute(session),
    };
  }

  /**
   * Gives the session's next turn a head start: an agent's own tool servers can take 10 seconds to connect, and it waits
   * for them before it answers. Called while the user types a message, and, with `typing` false, when one is only
   * likely to follow; that is not worth it while the Mac is busy.
   */
  async prepareTurn(sessionId: string, typing = true): Promise<void> {
    if (!typing && (await this.options.isMacBusy?.())) return;
    if (!this.canPrepare(sessionId)) return;
    if (this.options.chrome) await this.lookForChrome(sessionId);
    // The turn itself says so when a key cannot be had.
    const account = await this.readyAccount(sessionId).catch(() => null);
    if (!account || !this.canPrepare(sessionId)) return;
    const session = this.store.requireSession(sessionId);
    if (session.accountId === account.id) this.drivers[session.vendor]?.prepareTurn?.(this.turnSetup(session, account));
  }

  private canPrepare(sessionId: string): boolean {
    const session = this.store.requireSession(sessionId);
    if (!this.hasFolder(sessionId)) return false;
    return !(this.isRunning(sessionId) || this.terminals.has(sessionId) || session.reviewOf || this.isUnavailable(session.accountId));
  }

  /**
   * What a message to the agent ends with once the session's conversation was summarized, or null. It goes with every
   * message and not only the next one, since a later summary may drop it. After a slash command it would be taken for
   * the command's arguments. A reviewer keeps no notes.
   */
  private afterSummary(session: Session, prompt: string, messages: Message[]): string | null {
    if (session.vendor !== "claude" || session.reviewOf || isCommand(prompt)) return null;
    if (!messages.some(({ role, text }) => role === "system" && COMPACTED_NOTE.test(text))) return null;
    return memoryReminder(this.account(session.accountId), this.config.accounts, session.cwd);
  }

  /**
   * Runs one attempt on the session's current account, or moves to another same-vendor account and asks for a retry.
   * `cutOff` says where the attempt before it left off, when this one takes over from it.
   */
  private async attempt(
    sessionId: string,
    prompt: string,
    excludeSeq: number | null,
    signal: AbortSignal,
    replies: string[],
    attachments: Attachment[],
    cutOff: CutOff | null,
  ): Promise<AttemptResult> {
    const unread = cutOff?.unread ?? [];
    const queuedBefore = this.queuedMessages(sessionId).length;
    // Before the session is read, so that what the user changes during the wait, such as its access, counts for this turn.
    if (this.options.chrome) await Promise.race([this.lookForChrome(sessionId), aborted(signal)]);
    let ready: Account | void = signal.aborted ? undefined : this.account(this.store.requireSession(sessionId).accountId);
    if (ready && namesSecrets(ready)) {
      try {
        ready = await Promise.race([withSecrets(ready), aborted(signal)]);
      } catch (error) {
        this.keepUnseen(sessionId, unread);
        this.system(sessionId, (error as Error).message, true);
        return { end: "failed" };
      }
    }
    if (signal.aborted || !ready) return { retry: { ...NOTHING_DONE, unread }, usedUp: false };
    const sentMeanwhile = this.queuedMessages(sessionId).length > queuedBefore;
    const session = this.askWithoutAuto(this.store.requireSession(sessionId));
    const account = this.account(session.accountId);
    const driver = this.drivers[session.vendor];
    if (!driver) {
      this.system(sessionId, `${session.vendor} is not set up yet.`, true);
      return { end: "failed" };
    }
    if (this.isUnavailable(account.id)) return { retry: { ...NOTHING_DONE, unread }, usedUp: !(await this.failOver(session, account)) };
    const reviewed = session.reviewOf ? [session.cwd, (await this.options.workFolder?.(session.cwd))?.gitFolder].filter((path) => path !== undefined) : null;

    const cursor = this.store.getCursor(sessionId, session.vendor);
    const givenAnyway = new Set([excludeSeq, ...unread.map((message) => message.seq)]);
    const messages = this.store.listMessages(sessionId);
    const unseen = unseenAt(cursor, messages).filter((message) => !givenAnyway.has(message.seq));
    const command = session.vendor === "claude" && isCommand(prompt);
    // Words before a command would keep it from running. A turn of their own might take up work that the user has just stopped.
    const leftOut = command ? unseen.filter(({ role }) => role !== "system").map(({ seq }) => seq) : [];
    const reminder = this.afterSummary(session, prompt, messages);
    const steered: Steered[] = [];
    this.steered.set(sessionId, steered);
    this.unreadIds.delete(sessionId);
    this.onlyWaiting.delete(sessionId);

    const openTools = new Map<string, Pick<ToolCall, "callId" | "parentCallId" | "name" | "summary" | "title" | "change" | "createdAt">>();
    const check = this.followCheck(session);
    const watch = this.watches.get(sessionId);
    if (watch) Object.assign(watch, { steps: openTools, backgroundTasks: 0 });
    this.noteActivity(sessionId);
    this.options.notices?.moreNews(sessionId);
    let handedOverSeq: number | null = null;
    let toldOfChrome = false;
    const setup = this.turnSetup(session, ready);
    const noChrome = reviewed ? null : chromeNote(setup.chrome);
    // What follows a command is taken as its arguments.
    // A session with no way to Chrome of its own, such as one on Codex, hears nothing: no note there does not mean Chrome is back.
    const news = command || !setup.chrome ? null : chromeNews(noChrome, this.toldOfNoChrome.get(sessionId) ?? null);
    const folderNews = command ? null : this.store.folderNews(sessionId);
    const result = await driver.runTurn({
      ...setup,
      prompt: [command ? prompt : withCatchUp(prompt, unseen), folderNews, news, reminder].filter((part) => part !== null).join("\n\n"),
      // A reviewer has its whole job in its request, and KerfL's tools would let it talk to the session it reviews.
      ...(reviewed ? { reviewedFolders: reviewed, toolServerUrl: null, guidance: null } : {}),
      ...(reviewed && !driver.reviewsWithCommands ? { access: "read" as const } : {}),
      signal,
      attachments: command ? attachments : [...unseen.flatMap((message) => (message.unread && message.attachments) || []), ...attachments],
      onCommand: (run) => ("command" in run ? check?.started(run.id, run.command) : check?.ended(run.id, run.passed)),
      onActivity: () => this.noteActivity(sessionId),
      onMoreNews: () => this.options.notices?.moreNews(sessionId),
      onUnread: (ids) => this.noteUnread(sessionId, ids),
      onSteerable: (send, unreadMessages) => {
        if (unreadMessages) this.unreadMessages.set(sessionId, unreadMessages);
        else this.unreadMessages.delete(sessionId);
        if (!send) {
          this.steering.delete(sessionId);
          return;
        }
        this.steering.set(sessionId, send);
        if (cutOff || sentMeanwhile) this.handOverWaiting(sessionId, unread);
      },
      onAccessSetter: (set) => {
        if (set) this.accessSetters.set(sessionId, set);
        else this.accessSetters.delete(sessionId);
      },
      onReply: (text) => {
        const message = this.store.appendMessage(sessionId, { role: "assistant", vendor: session.vendor, accountId: account.id, text });
        handedOverSeq = message.seq;
        replies.push(text);
        this.settleLive(sessionId);
        this.emit(sessionId, { kind: "message", message });
      },
      onEvent: (event) => {
        if (event.type === "no_browser_tools") {
          this.options.chrome?.notStarted();
          if (!toldOfChrome) this.system(sessionId, `Chrome is out of reach: ${NO_TOOL_SERVER}`);
          toldOfChrome = true;
          return;
        }
        if (event.type === "signed_out") {
          // A reviewer has its whole job in its request, and hears of nothing else.
          const told = session.reviewOf ? null : sessionId;
          this.options.signIns?.failed(told, event, signal).catch((error) => console.error(`[${sessionId}] sign-in`, error));
          return;
        }
        if (event.type === "usage") {
          this.state(account.id).usage = { window: event.window, utilization: event.utilization, resetsAt: event.resetsAt, checkedAt: Date.now() };
          this.saveAccount(account.id);
          this.emit(sessionId, { kind: "accounts", accounts: this.accounts() });
        }
        if (event.type === "context") this.store.setContext(sessionId, event.used, event.window ?? this.store.requireSession(sessionId).contextWindow);
        if (event.type === "compacted") this.system(sessionId, compactedNote(event.byUser, event.before, event.after));
        if (event.type === "tool" && this.editsWork(session, event)) check?.edited();
        if (event.type === "tool") {
          openTools.set(event.id, {
            callId: event.id,
            parentCallId: event.parent ?? null,
            name: event.name,
            summary: event.summary,
            title: event.title ?? null,
            change: event.change ?? null,
            createdAt: Date.now(),
          });
        }
        if (event.type === "tool_result") {
          const open = openTools.get(event.id);
          openTools.delete(event.id);
          if (open) this.store.appendToolCall(sessionId, { ...open, result: event.summary, ok: event.ok });
          if (open && foundNoBrowser(open.name, event.summary)) {
            this.options.chrome?.forget();
            if (!toldOfChrome) this.system(sessionId, outOfReach(setup.chrome));
            toldOfChrome = true;
          }
        }
        this.noteActivity(sessionId);
        this.noteLive(sessionId, event);
        this.emit(sessionId, { kind: "agent", event });
        if (event.type !== "background") return;
        if (watch) watch.backgroundTasks = event.tasks;
        this.onlyWaiting.delete(sessionId);
        if (!event.idle || event.tasks === 0) return;
        this.onlyWaiting.add(sessionId);
        this.steerInbox(sessionId);
      },
    });
    for (const open of openTools.values()) this.store.appendToolCall(sessionId, { ...open, result: null, ok: null });
    openTools.clear();

    /** Notes that the agent has seen the conversation up to message `seq`, but for what its prompt left out. */
    const hasSeen = (seq: number) => {
      this.store.setCursor(sessionId, session.vendor, { ...this.store.getCursor(sessionId, session.vendor), seenSeq: seq, missed: leftOut });
      if (!command) this.store.markUnread(sessionId, unseen.map((message) => message.seq), false);
    };
    let seenSeq: number | null = handedOverSeq;
    const lastWords = result.text.trim().length > 0;
    if (lastWords) {
      const message = this.store.appendMessage(sessionId, { role: "assistant", vendor: session.vendor, accountId: account.id, text: result.text });
      this.emit(sessionId, { kind: "message", message });
      replies.push(result.text);
      seenSeq = message.seq;
    } else if (result.outcome.status === "ok") {
      seenSeq = this.store.lastSeq(sessionId);
    }
    // All it showed is in the conversation now. The turn may go on for hours, so a page opened by then would show it twice.
    this.live.set(sessionId, []);
    const stillBorrowed = Boolean(cursor.forkOnResume) && result.nativeSessionId === cursor.nativeSessionId;
    this.store.setCursor(sessionId, session.vendor, { ...cursor, nativeSessionId: result.nativeSessionId, forkOnResume: stillBorrowed });
    if (seenSeq !== null) hasSeen(seenSeq);

    const outcome = result.outcome;
    if (folderNews && outcome.status === "ok") this.store.saveFolderNews(sessionId, null);
    if (news && outcome.status === "ok") {
      if (noChrome) this.toldOfNoChrome.set(sessionId, noChrome);
      else this.toldOfNoChrome.delete(sessionId);
    }
    if (outcome.status === "ok") return { end: "ok" };
    const neverRead = result.unread ? steered.slice(-result.unread).map(({ message }) => message) : [];
    this.setUnread(sessionId, neverRead);
    if (outcome.status === "stopped") {
      this.system(sessionId, STOPPED);
      return { end: "stopped" };
    }
    const atGateway = outcome.status === "error" ? outcome.gateway : undefined;
    const offline = outcome.status === "error" && !atGateway && UNREACHABLE_TEXT.test(outcome.detail);
    let movedOn = false;
    if (outcome.status === "error" && !offline) {
      const why = `${this.label(account.id)}${atGateway ? "" : " failed"}: ${outcome.detail}`;
      movedOn = atGateway === "refused" && (await this.failOver(session, account, why));
      if (!movedOn) {
        this.system(sessionId, atGateway === "refused" && !inPool(account) ? `${why} The session stays on this account.` : why, true);
        return { end: "failed" };
      }
    }

    if (outcome.status === "limit" || outcome.status === "logged_out") {
      const state = this.state(account.id);
      if (outcome.status === "logged_out") state.loggedOut = true;
      else state.limitedUntil = outcome.resetsAt ? outcome.resetsAt * 1000 : Date.now() + DEFAULT_LIMIT_MS;
      this.saveAccount(account.id);
      this.emit(sessionId, { kind: "accounts", accounts: this.accounts() });
      this.changed();
    }
    const lastRead = steered.at(-1 - neverRead.length)?.message;
    if (lastRead && lastRead.seq > (seenSeq ?? cursor.seenSeq)) hasSeen(lastRead.seq);
    const leftOff: CutOff = { producedOutput: lastWords || handedOverSeq !== null, lostTasks: result.lostTasks ?? 0, unread: neverRead };
    if (outcome.status === "error" && offline) return { retry: leftOff, offline: outcome.detail };
    return { retry: leftOff, usedUp: !movedOn && !(await this.failOver(session, account)) };
  }

  /**
   * Holds a turn until an account of the session's vendor has usage again, moves the session to that account and says
   * so. `turn` is saved while it waits, so the wait goes on after a restart. "left" means the wait was ended from
   * outside: the user stopped the turn, or moved the session elsewhere. "gave up" means there is nothing to wait for:
   * no logged-in account will have usage within the wait budget.
   */
  private async waitForUsage(sessionId: string, turn: WaitingTurn, signal: AbortSignal): Promise<"ready" | "left" | "gave up"> {
    const { marginMs, stepMs, budgetMs } = this.options.usageWait ?? USAGE_WAIT;
    const left = new AbortController();
    const over = AbortSignal.any([signal, left.signal]);
    let moved: Promise<void> | null = null;
    const leave = (whenMoved: Promise<void>) => {
      moved = whenMoved;
      this.usageWaits.delete(sessionId);
      left.abort();
    };
    try {
      while (!over.aborted) {
        const session = this.store.requireSession(sessionId);
        const next = this.soonestWithUsage(session);
        if (!next) return "gave up";
        const now = Date.now();
        const until = next.limitedUntil === null ? now : Math.max(next.limitedUntil + marginMs, turn.notBefore);
        if (until > turn.since + budgetMs) return "gave up";
        if (until > now) {
          this.showUsageWait(session, turn, { until, accountId: next.account.id, leave });
          await pause(Math.min(until - now, stepMs), over);
          continue;
        }
        if (!this.usageWaits.has(sessionId)) {
          this.usageWaits.set(sessionId, { until, accountId: next.account.id, leave });
          this.store.setUsageWait(sessionId, turn);
        }
        const hasUsage = await Promise.race([this.hasUsage(next.account), aborted(over)]);
        if (over.aborted) break;
        if (!hasUsage) {
          this.countUsageTry(turn);
          continue;
        }
        this.usageWaits.delete(sessionId);
        const label = this.label(next.account.id);
        const from = this.account(session.accountId);
        await this.moveTo(session, from, next.account, from.id === next.account.id ? `${label} has usage again, so this session carries on.` : `${label} has usage again. Continuing on ${label}.`);
        return "ready";
      }
      await moved;
      return "left";
    } finally {
      this.usageWaits.delete(sessionId);
      this.store.setUsageWait(sessionId, null);
      this.changed();
    }
  }

  /** Records and shows when a waiting turn tries again and on which account, with a note in the chat when that is news. */
  private showUsageWait(session: Session, turn: WaitingTurn, wait: UsageWait): void {
    const shown = this.usageWaits.get(session.id);
    const isNews = wait.until !== turn.until || wait.accountId !== turn.accountId;
    if (shown && !isNews) return;
    const first = turn.until === 0;
    turn.until = wait.until;
    turn.accountId = wait.accountId;
    this.usageWaits.set(session.id, wait);
    this.store.setUsageWait(session.id, turn);
    if (isNews) {
      const others = inPool(this.account(session.accountId)) ? `No other ${session.vendor} account has usage left either.` : ONLY_BY_HAND;
      const why = first ? `${this.whyUnavailable(session.accountId)} ${others}` : "Still out of usage.";
      this.system(session.id, `${why} This session continues by itself at ${clock(wait.until)} on ${this.label(wait.accountId)}.`);
    }
    this.changed();
  }

  /** Notes on a waiting turn that a try found no usage, which puts off the next one. */
  private countUsageTry(turn: WaitingTurn): void {
    const { retryMs } = this.options.usageWait ?? USAGE_WAIT;
    turn.notBefore = Date.now() + (retryMs[Math.min(turn.tries, retryMs.length - 1)] ?? 0);
    turn.tries += 1;
  }

  /**
   * The logged-in account a session may go on with that is out of usage for the shortest time from now, the session's own
   * first among equals. In the pool that is any of its vendor there, and outside it only its own.
   */
  private soonestWithUsage(session: Session): { account: Account; limitedUntil: number | null } | null {
    const pooled = inPool(this.account(session.accountId));
    const candidates = this.config.accounts
      .filter((account) => account.id === session.accountId || (pooled && inPool(account) && account.vendor === session.vendor))
      .filter((account) => !this.state(account.id).loggedOut)
      .map((account) => ({ account, limitedUntil: this.state(account.id).limitedUntil }))
      .sort((a, b) => (a.limitedUntil ?? 0) - (b.limitedUntil ?? 0) || Number(b.account.id === session.accountId) - Number(a.account.id === session.accountId));
    return candidates[0] ?? null;
  }

  /** Whether an account has usage now, by one usage check. A check that does not tell counts as yes: the turn finds out. */
  private async hasUsage(account: Account): Promise<boolean> {
    const outcome = await this.readUsage(account).catch(() => null);
    return outcome?.status !== "limit" && outcome?.status !== "logged_out";
  }

  /**
   * After an attempt lost the network, says so and waits until the session's API answers again. Returns why the turn
   * stops instead: it lost the network too often, or the network stayed out past the wait budget. Returns null when
   * the turn may carry on, or when `signal` aborted the wait.
   */
  private async waitToReconnect(sessionId: string, detail: string, reconnect: number, signal: AbortSignal): Promise<string | null> {
    if (reconnect > MAX_RECONNECTS) return `This turn lost the network ${reconnect} times, so it stopped: ${detail} Retry or send a message to carry on.`;
    const account = this.account(this.store.requireSession(sessionId).accountId);
    this.system(sessionId, `${this.label(account.id)} lost the network: ${detail} This turn carries on by itself once the API answers again.`);
    const { delaysMs, budgetMs } = this.options.networkWait ?? NETWORK_WAIT;
    const reachable = this.options.apiReachable ?? apiReachable;
    for (let waited = 0, check = 0; ; check++) {
      const delay = delaysMs[Math.min(check, delaysMs.length - 1)] ?? 0;
      if (!(await pause(delay, signal))) return null;
      waited += delay;
      const back = await reachable(account, signal);
      if (signal.aborted) return null;
      if (back) break;
      if (waited >= budgetMs) return `Gave up after waiting ${duration(budgetMs)} for the network to come back: ${detail} Retry or send a message to carry on.`;
    }
    this.system(sessionId, "The network is back, so the turn carries on.");
    return null;
  }

  /** Leaves messages no agent read for the vendor's next turn in the session to be told about, when no other attempt takes this one over. */
  private keepUnseen(sessionId: string, unread: Message[], vendor = this.store.requireSession(sessionId).vendor): void {
    if (unread.length === 0) return;
    const seqs = unread.map(({ seq }) => seq);
    const cursor = this.store.getCursor(sessionId, vendor);
    this.store.setCursor(sessionId, vendor, { ...cursor, missed: [...new Set([...(cursor.missed ?? []), ...seqs])] });
    this.store.markUnread(sessionId, seqs, true);
  }

  /**
   * Hands the session to the next usable account of the same vendor in the pool; false when there is none, or when its own
   * account is not in the pool.
   */
  private async failOver(session: Session, account: Account, why = this.whyUnavailable(account.id)): Promise<boolean> {
    if (!inPool(account)) return false;
    const replacement = nextSameVendorAccount(this.config.accounts.filter(inPool), session.vendor, account.id, (id) => this.isUnavailable(id));
    if (!replacement) return false;
    await this.moveTo(session, account, replacement, `${why} Continuing on ${this.label(replacement.id)}.`);
    return true;
  }

  /** Puts a running session on another account of its vendor with its native conversation, and says so with `note`. */
  private async moveTo(session: Session, from: Account, to: Account, note: string): Promise<void> {
    if (from.id !== to.id) await this.carryNativeSession(session.id, session.vendor, from, to);
    const now = this.store.updateSession(session.id, { accountId: to.id, model: modelAfterMove(session, from, to) });
    this.system(session.id, note);
    const updated = this.askWithoutAuto(now);
    this.emit(session.id, { kind: "state", running: true, session: updated });
    this.changed();
  }

  private whyUnavailable(accountId: string): string {
    const state = this.state(accountId);
    if (state.loggedOut) return `${this.label(accountId)} is not logged in.`;
    return `${this.label(accountId)} is out of usage${state.limitedUntil ? ` until ${new Date(state.limitedUntil).toLocaleString()}` : ""}.`;
  }

  /**
   * Tells the user that no account the session may go to by itself can go on, and offers those only the user can move it
   * to: another vendor's, and any out of the pool, or, for a session out of the pool itself, any at all.
   */
  private askForModel(session: Session, account: Account): void {
    const byHand = (status: AccountStatus) => status.vendor !== session.vendor || !status.inPool || !inPool(account);
    const options = this.accounts().filter((status) => status.id !== account.id && byHand(status) && status.availability === "ok" && this.drivers[status.vendor]);
    const others = inPool(account) ? `No other ${session.vendor} account is available.` : ONLY_BY_HAND;
    const detail = `${this.whyUnavailable(account.id)} ${others} Pick another model to continue.`;
    this.system(session.id, detail);
    this.emit(session.id, { kind: "needs_switch", detail, options });
  }

  /** Keeps the vendor's native conversation when the new account can resume it; otherwise the new account starts from a full catch-up. */
  private async carryNativeSession(sessionId: string, vendor: Vendor, from: Account, to: Account): Promise<void> {
    const cursor = this.store.getCursor(sessionId, vendor);
    if (!cursor.nativeSessionId) return;
    const driver = this.drivers[vendor];
    const sameStore = (from.configDir ?? "") === (to.configDir ?? "");
    const adopted = sameStore || (driver && "adoptSession" in driver ? await driver.adoptSession(cursor.nativeSessionId, from, to) : false);
    if (!adopted && this.store.getSession(sessionId)) this.store.setCursor(sessionId, vendor, { nativeSessionId: null, seenSeq: 0 });
  }

  private depth(session: Session): number {
    let depth = 0;
    for (let current: Session | null = session; current?.parentId; current = this.store.getSession(current.parentId)) depth++;
    return depth;
  }

  private lastReply(sessionId: string): string | null {
    const reply = this.store.listMessages(sessionId).findLast((message) => message.role === "assistant");
    return reply ? keepEnd(reply.text, 600) : null;
  }

  private isUnavailable(accountId: string): boolean {
    const state = this.accountState.get(accountId);
    return Boolean(state?.loggedOut || (state?.limitedUntil && state.limitedUntil > Date.now()));
  }

  private saveAccount(accountId: string): void {
    this.store.setAccountState({ accountId, ...this.state(accountId) });
  }

  private state(accountId: string): AccountState {
    let state = this.accountState.get(accountId);
    if (!state) {
      state = { limitedUntil: null, loggedOut: false, usage: null };
      this.accountState.set(accountId, state);
    }
    return state;
  }

  private account(accountId: string): Account {
    const account = this.config.accounts.find((candidate) => candidate.id === accountId);
    if (!account) throw new Error(`Account ${accountId} is not in the config.`);
    return account;
  }

  /** The name people see for an account; the vendor is added when two accounts would otherwise read the same. */
  private label(accountId: string): string {
    const account = this.config.accounts.find((candidate) => candidate.id === accountId);
    if (!account) return accountId;
    const name = this.plainLabel(account);
    const shared = this.config.accounts.some((other) => other.id !== account.id && this.plainLabel(other) === name);
    return shared ? `${name} (${account.vendor[0]!.toUpperCase()}${account.vendor.slice(1)})` : name;
  }

  private plainLabel(account: Account): string {
    return this.identities.get(account.id)?.email ?? account.label ?? gatewayOf(account)?.host ?? accountFolder(account) ?? account.id;
  }

  private system(sessionId: string, text: string, error = false): void {
    const message = this.store.appendMessage(sessionId, { role: "system", vendor: null, accountId: null, text, error });
    this.emit(sessionId, { kind: "message", message });
  }

  private emit(sessionId: string, event: UiEvent): void {
    const n = this.eventCount(sessionId) + 1;
    this.eventCounts.set(sessionId, n);
    const sent: UiEvent = event.kind === "state" ? { ...event, since: this.runningSince(sessionId), n } : { ...event, n };
    for (const listener of this.subscribers.get(sessionId) ?? []) listener(sent);
  }

  /** The `n` of the last event sent for a session, so a page that loads the session now can skip what it already has. */
  eventCount(sessionId: string): number {
    return this.eventCounts.get(sessionId) ?? this.firstEventCount;
  }

  /**
   * What the running turn has shown so far that is not stored yet: its text, and its steps including those still
   * running. A page that opens the session mid-turn replays these after the stored history. Empty while idle.
   */
  liveEvents(sessionId: string): AgentEvent[] {
    return [...(this.live.get(sessionId) ?? [])];
  }

  /**
   * Drops from the running turn's live events what is now stored: its saved text, and each finished step whose
   * enclosing steps have finished too, with the text written inside it. A text block still being written and the
   * steps still running, with everything inside them, stay.
   */
  private settleLive(sessionId: string): void {
    const events = this.live.get(sessionId);
    if (!events) return;
    const finished = new Set(events.flatMap((event) => (event.type === "tool_result" ? [event.id] : [])));
    const parentOf = new Map(events.flatMap((event) => (event.type === "tool" ? [[event.id, event.parent] as const] : [])));
    const settled = (id: string | undefined): boolean => {
      for (let at = id; at !== undefined; at = parentOf.get(at)) if (!finished.has(at)) return false;
      return true;
    };
    const stored = (event: AgentEvent): boolean => {
      if (event.type === "tool" || event.type === "tool_result") return settled(event.id);
      if (event.type === "text") return settled(event.parent);
      return false;
    };
    this.live.set(sessionId, events.filter((event) => !stored(event)));
  }

  private noteLive(sessionId: string, event: AgentEvent): void {
    const events = this.live.get(sessionId);
    if (!events) return;
    const last = events.at(-1);
    if (event.type === "text_delta") {
      if (last?.type === "text_delta") events[events.length - 1] = { ...last, text: last.text + event.text };
      else events.push(event);
    } else if (event.type === "text" && !event.parent && last?.type === "text_delta") {
      events[events.length - 1] = event;
    } else if (event.type === "text" || event.type === "tool" || event.type === "tool_result") {
      events.push(event);
    } else if (event.type === "background" || event.type === "compacting") {
      const kept = events.filter((earlier) => earlier.type !== event.type);
      events.splice(0, events.length, ...kept, ...(event.type === "compacting" && event.since === null ? [] : [event]));
    }
  }

  /** Applies a session's new access level to its running turn at once, where the vendor allows that. */
  accessChanged(sessionId: string): void {
    this.accessSetters.get(sessionId)?.(this.store.requireSession(sessionId).access);
  }

  /** Tells every open page that a session's title or settings changed, and the pages that show it what they are now. */
  sessionChanged(sessionId: string): void {
    this.emit(sessionId, { kind: "state", running: this.isRunning(sessionId), session: this.store.requireSession(sessionId) });
    this.changed();
  }

  /** Tells every open page that something changed outside a turn, such as the state of a sign-in. */
  notifyChanged(): void {
    this.changed();
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }
}
