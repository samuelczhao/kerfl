import type { SignedOut } from "./sign-ins.ts";

export const VENDORS = ["claude", "codex", "gemini", "open"] as const;
export type Vendor = (typeof VENDORS)[number];

/**
 * `read` refuses anything that changes files or runs commands; `ask` asks the user before each one;
 * `edit` edits files freely and asks before commands; `full` never asks.
 */
/** `plan`: the agent looks around and writes a plan, and changes nothing until the user approves it. */
export const ACCESS_LEVELS = ["read", "plan", "ask", "auto", "edit", "full"] as const;
export type Access = (typeof ACCESS_LEVELS)[number];

/** How hard the model thinks before it answers; null leaves the vendor's own default. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** Where a value comes from that is not to be written down: an item in the login Keychain, or a variable of the engine's own environment. */
export type SecretSource = { keychain: string } | { variable: string };

/**
 * One login or API key for one vendor. `configDir` selects an account login; `env` carries an API key, or says where it
 * is kept (see `withSecrets`). `label` names an account that has no login email to show, such as an API key.
 */
export interface Account {
  id: string;
  vendor: Vendor;
  label?: string;
  configDir?: string;
  env?: Record<string, string | SecretSource>;
  /** Whether sessions may move to this account and away from it by themselves. Left out, all but a gateway's may (see `inPool`). */
  failover?: boolean;
}

/** Who an account is logged in as, as far as its vendor's tooling says; null where it cannot be told. */
export interface AccountIdentity {
  email: string | null;
  plan: string | null;
  loggedIn: boolean | null;
  /** The organization `email` belongs to. */
  org?: string | null;
  /** The organization the saved login token was issued for. Turns run on this one when it differs from `org`. */
  loginOrg?: string | null;
}

/** `parent` is the id of the subagent call an event happened inside, when it came from a subagent. */
export type AgentEvent =
  | { type: "text"; text: string; parent?: string }
  /** Part of a text block while it is being written; the whole block follows as a `text` event. */
  | { type: "text_delta"; text: string }
  | { type: "thinking" }
  | { type: "tool"; id: string; name: string; summary: string; title?: string; change?: string; parent?: string }
  | { type: "tool_result"; id: string; ok: boolean; summary: string; parent?: string }
  | { type: "usage"; window: string; utilization: number | null; resetsAt: number | null; status: string }
  /** How many tokens the conversation now fills, and at how many the agent compacts it, or the model's whole window when it never does; a null window means unchanged. */
  | { type: "context"; used: number; window: number | null }
  /** Since when the agent has been summarizing the conversation to free context, in ms, or null once that is over, also when it came to nothing. */
  | { type: "compacting"; since: number | null }
  /** The conversation was summarized to free context, by the user's /compact or by the agent on its own. */
  | { type: "compacted"; byUser: boolean; before: number | null; after: number | null }
  | { type: "notice"; text: string }
  /** The browser tools on another login (see `ChromeRoute`) did not start, so this turn has none. */
  | { type: "no_browser_tools" }
  /** A command failed because a sign-in on this Mac has run out (see `SIGN_INS`). */
  | ({ type: "signed_out" } & SignedOut)
  /** How many background tasks the agent has running, and whether it has answered everything and only waits on them. */
  | { type: "background"; tasks: number; idle: boolean };

export type TurnOutcome =
  | { status: "ok" }
  | { status: "limit"; resetsAt: number | null; detail: string }
  | { status: "logged_out"; detail: string }
  /**
   * `gateway` is set when the answer came from a gateway (see `Gateway`), in KerfL's own words: `refused` when the account
   * cannot go on there, for lack of credit, its rate limit or its key, and `failed` for any other trouble.
   */
  | { status: "error"; detail: string; gateway?: "refused" | "failed" }
  | { status: "stopped" };

/** How much of one plan limit an account has used: `utilization` is 0 to 1, `resetsAt` is epoch seconds. */
export interface UsageReading {
  window: string;
  utilization: number | null;
  resetsAt: number | null;
}

/** Why an account can no longer serve a session: out of usage until `resetsAt` (epoch seconds), or logged out. */
export type AccountTrouble = Extract<TurnOutcome, { status: "limit" | "logged_out" }>;

/**
 * A shell command the agent itself ran with its own tools: its exact text when it starts, then whether it is proven to
 * have run to its end and exited 0. A command that never ends reports only its start.
 */
export type CommandRun = { id: string; command: string } | { id: string; passed: boolean };

/** What can be done with a message that was handed to an agent at work and that it has not read yet. */
export interface UnreadMessages {
  /** Takes it back, so that the agent never reads it; false when it was read by then, or cannot be taken back. */
  takeBack(id: string): Promise<boolean>;
  /** Has the agent read it at once. What it is doing is cut off for that, such as a command that runs. False when it cannot be asked. */
  readNow(id: string): boolean;
}

export interface TurnRequest extends TurnSetup {
  prompt: string;
  signal: AbortSignal;
  onEvent(event: AgentEvent): void;
  /** Files the user attached to `prompt`. */
  attachments?: Attachment[];
  /**
   * Called with a way to hand the agent another user message while this turn runs, and with null once it can
   * take no more. A message it takes is read as soon as the agent can, inside this turn or right after it. `id` is a
   * uuid that names the message from then on, and `unread` is what can be done with one until it is read.
   */
  onSteerable?(send: ((text: string, attachments: Attachment[], id: string) => boolean) | null, unread?: UnreadMessages): void;
  /** Called with the ids of the messages handed in that the agent has not read yet, the oldest first, each time they change. */
  onUnread?(ids: string[]): void;
  /**
   * Called with each finished part of the reply while the turn runs: an answer as soon as it is complete, and what
   * was said before the user sent another message into the turn. Text handed over here is left out of the
   * result's `text`. A driver that never calls it returns the whole reply in `text`.
   */
  onReply?(text: string): void;
  /**
   * Called with a way to change what the running agent may do without asking, and with null once it can no
   * longer be changed. The setter returns false for a mode it cannot switch to mid-turn.
   */
  onAccessSetter?(set: ((access: Access) => boolean) | null): void;
  /**
   * Called when the agent goes on by itself after it had answered everything, and when it takes in, in the middle of an
   * answer, that a background task ended: what it says from there on is about something new.
   */
  onMoreNews?(): void;
  /** Called for each shell command the agent runs itself, those of its subagents left out. */
  onCommand?(run: CommandRun): void;
  /**
   * Called whenever the agent's program prints anything that shows it at work, also what no event is made of, such as
   * thinking. Not called for the "still running" lines it prints by the clock while a command runs.
   */
  onActivity?(): void;
}

/** What a turn runs with, whatever it is asked. */
export interface TurnSetup {
  cwd: string;
  account: Account;
  nativeSessionId: string | null;
  /** Continue from a copy of the native conversation, leaving the original as it was. */
  forkNative: boolean;
  /** Answer only: the agent may read but must not change anything, whatever `access` says. */
  planOnly: boolean;
  model: string | null;
  effort: Effort | null;
  access: Access;
  /** A tool server (streamable HTTP MCP) to offer the agent for this turn, or null for none. */
  toolServerUrl: string | null;
  /** Standing instructions for the agent's role in KerfL, added to its system prompt. */
  guidance?: string | null;
  /** Set for a reviewer's turn: the folders that hold the work under review, which nothing the agent does may change. */
  reviewedFolders?: string[];
  /** How the agent reaches the user's Chrome; the vendor's own way when left out. */
  chrome?: ChromeRoute;
}

/**
 * How a session gets at the user's Chrome. The Claude extension there is signed in to one Claude login, and Claude Code finds
 * the browser only from that one. `own`: the way the session's Claude Code has itself. `login`: through Claude Code's
 * browser tools on the login in `configDir`, null for the default one. `none`: not at all now, with the reason in words.
 * `doubt` is that reason when KerfL could not find out whether the session's login is the one with the browser.
 */
export type ChromeRoute = { reach: "own"; doubt?: string } | { reach: "login"; configDir: string | null } | { reach: "none"; why: string };

export interface TurnResult {
  outcome: TurnOutcome;
  nativeSessionId: string | null;
  text: string;
  /** How many background tasks stopped with the agent because its account could not go on. */
  lostTasks?: number;
  /** How many of the messages handed in through `onSteerable` the agent had not read when it ended; the newest ones. */
  unread?: number;
}

export interface TerminalRequest {
  account: Account;
  nativeSessionId: string | null;
  forkNative: boolean;
  model: string | null;
  effort: Effort | null;
  access: Access;
  /** What the vendor's app has not seen of the shared transcript, sent as its first prompt; null for nothing. */
  catchUp: string | null;
  toolServerUrl: string | null;
  /** Standing instructions for the agent's role in KerfL, added to its system prompt. */
  guidance?: string | null;
  /** How the agent reaches the user's Chrome; the vendor's own way when left out. */
  chrome?: ChromeRoute;
}

/** How to start a vendor's own interactive app. `nativeSessionId` is the conversation it will write to, when that is known up front. */
export interface TerminalCommand {
  cmd: string[];
  env: Record<string, string>;
  nativeSessionId: string | null;
}

export interface NativeTurn {
  role: "user" | "assistant";
  text: string;
  /** When the turn's last line was written, in ms, where the vendor records it. */
  at?: number;
}

/** A tool call read back from a vendor's own transcript, shown after the user turn numbered `afterTurn` (from 1; 0 is before any). */
export interface NativeStep {
  afterTurn: number;
  callId: string;
  name: string;
  summary: string;
  title: string | null;
  change: string | null;
  result: string | null;
  ok: boolean | null;
  at: number;
}

/** Runs one turn inside a vendor's own coding harness and reports what happened in vendor-neutral terms. */
/** A command the vendor's own app accepts after "/", as that app's menu describes it. */
export interface SlashCommand {
  /** What follows the "/" when the command is typed. */
  name: string;
  /** The name the vendor's menu shows, when it differs from what is typed. */
  label?: string;
  description: string;
  argumentHint: string;
  /** Where the command comes from, such as "user", "project" or a plugin name; empty for the app's own. */
  source: string;
  builtin: boolean;
}

export interface Driver {
  vendor: Vendor;
  /** True when `forkNative` is honoured; otherwise a fork starts from the transcript. */
  forksNativeSessions?: boolean;
  /** True when a turn with `reviewedFolders` can run commands that write elsewhere; otherwise a reviewer's access is `read`. */
  reviewsWithCommands?: boolean;
  runTurn(request: TurnRequest): Promise<TurnResult>;
  /** Gets a head start on a turn that is likely to come: a `runTurn` with this same setup then begins sooner. */
  prepareTurn?(setup: TurnSetup): void;
  /** The command that opens the vendor's own interactive app on this conversation. */
  terminalCommand?(request: TerminalRequest): TerminalCommand;
  /** What was said in a native conversation after `sinceMs`, oldest first; null when the conversation does not exist. */
  turnsSince?(account: Account, nativeSessionId: string, sinceMs: number): Promise<NativeTurn[] | null>;
  /**
   * Asks the vendor how much of the account's plan is used, by running one small request on it. `usage` is
   * null when the vendor reported none.
   */
  checkUsage?(account: Account, signal: AbortSignal): Promise<{ outcome: TurnOutcome; usage: UsageReading | null }>;
  /** Whether a native conversation recorded, after `sinceMs`, that its account ran out of usage or was logged out. */
  accountTrouble?(account: Account, nativeSessionId: string, sinceMs: number): Promise<AccountTrouble | null>;
  /** The commands the vendor's app offers after "/" for this account in this folder, without running a model. */
  listCommands?(account: Account, cwd: string, signal: AbortSignal): Promise<SlashCommand[]>;
  /** A short title for a conversation that opens with `text`, or null when the vendor could not write one. */
  nameSession?(account: Account, text: string, signal: AbortSignal): Promise<string | null>;
  /** A one-line guess at what the user will type after this exchange, or null when there is no clear next step. */
  suggestNext?(account: Account, exchange: { asked: string; answered: string }, signal: AbortSignal): Promise<string | null>;
  /** Has a small model judge whether `evidence` shows that its condition is met, or null when the vendor gave no verdict. */
  judgeFinish?(account: Account, evidence: FinishEvidence, signal: AbortSignal): Promise<FinishVerdict | null>;
}

/** What a finish line's condition in words is judged on. */
export interface FinishEvidence {
  condition: string;
  /** The folder the agent works in, where its commands run. */
  folder: string;
  /** What the agent was told, what it said and the steps it took, in order. */
  transcript: string;
}

/** `missing` says what is still missing, and is empty when the condition is met. */
export interface FinishVerdict {
  met: boolean;
  missing: string;
}

/** `note` is a message from another session (a sub-session's report, or its parent); `system` is KerfL's own narration. */
export const MESSAGE_ROLES = ["user", "assistant", "system", "note"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

/** Media types a user can attach to a message: images, and PDFs for Claude. */
export const ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"] as const;
export type AttachmentType = (typeof ATTACHMENT_TYPES)[number];

/** A file the user attached to a message, kept in KerfL's attachments folder at `path`. */
export interface Attachment {
  name: string;
  mediaType: AttachmentType;
  path: string;
}

/** A message of the user's that waits for the turn that runs to end. */
export interface QueuedMessage {
  text: string;
  attachments: Attachment[];
}

export interface Message {
  seq: number;
  role: MessageRole;
  vendor: Vendor | null;
  accountId: string | null;
  text: string;
  attachments?: Attachment[];
  /** A note that a turn failed, shown as an error with a way to retry. */
  error?: true;
  /** It was sent into a turn, and no agent has read it yet. */
  unread?: true;
  createdAt: number;
}

/**
 * How a finish line's command last went in the current round: `stale` when it passed but files were edited since,
 * `started` when it was not seen to finish.
 */
export type CheckRun = "none" | "started" | "failed" | "passed" | "stale";

/** What a lead said a sub-session must reach before it is done, and where that stands. At least one of the two parts is set. */
export interface FinishLine {
  /** What must be true, in words, judged by a small model. */
  condition: string | null;
  /** A command the sub-session's own agent must run, exactly as written, with success. KerfL never runs it. */
  command: string | null;
  maxRounds: number;
  /** Rounds checked so far. A round is one stretch of work, from a message to the end of the agent's answer. */
  rounds: number;
  /** `unchecked` when no account could judge the condition after the last round. */
  state: "open" | "met" | "gave_up" | "unchecked";
  /** What was missing at the last check, or null before the first one and once it is met. */
  missing: string | null;
  run: CheckRun;
}

/** How a note in the transcript starts when it is KerfL's own word on a finish line rather than another session's message. */
export const FINISH_LINE_NOTE = "[Finish line checked by KerfL";

/** How much a reviewer's finding matters. Only `minor` ones do not keep the work from passing. */
export const SEVERITIES = ["critical", "important", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface ReviewFinding {
  severity: Severity;
  /** The file, with the line when there is one, as "src/a.ts:12"; null for something that is in no file. */
  where: string | null;
  problem: string;
}

/** Whether a finding keeps the work from passing. */
export function matters(finding: ReviewFinding): boolean {
  return finding.severity !== "minor";
}

/** How often a reviewer looks at one piece of work: once, and again after the sub-session answered its findings. */
export const REVIEW_ROUNDS = 2;

/** How a separate reviewer checks a sub-session's work before its report goes to its lead, and where that stands. */
export interface Review {
  /** Whose agent reviews, or null for the sub-session's own vendor. */
  vendor: Vendor | null;
  /**
   * `waiting` until the work is done, `reviewing` while the reviewer looks, `fixing` while the sub-session answers its
   * findings; then `passed`, `findings` when some that matter are still open, or `failed` when no verdict could be had.
   */
  state: "waiting" | "reviewing" | "fixing" | "passed" | "findings" | "failed";
  /** Looks that ended with a verdict. */
  rounds: number;
  /** What the last look found, the most serious first. */
  findings: ReviewFinding[];
  /** The session that reviews, or null before the first look. */
  reviewerId: string | null;
  /** Why no verdict could be had, when `failed`. */
  failure: string | null;
  /** The commit that was checked out when the work began, or null outside a git repository. */
  base: string | null;
  /** What the work looked like at the last look, to tell whether it changed since; null before the first. */
  seen: string | null;
  /** The message that began the turn under review; the replies after it are its report. */
  fromSeq: number;
}

/** How a note in the transcript starts when it carries a reviewer's findings. */
export const REVIEW_NOTE = "[Reviewed by KerfL";

export interface Session {
  id: string;
  title: string;
  cwd: string;
  vendor: Vendor;
  accountId: string;
  model: string | null;
  effort: Effort | null;
  access: Access;
  /** The session that started this one, or null for a session the user started. */
  parentId: string | null;
  /** The branch of the git worktree created for this session, when it has its own. */
  branch: string | null;
  /** When the user, its lead or KerfL archived it; archived sessions are left out of the sidebar list. */
  archivedAt: number | null;
  /** When it last came back from the archive, or null when it never did. */
  broughtBackAt: number | null;
  /** Tokens the conversation filled after its last turn, and at how many its agent compacts it (its model's whole window when the agent never does). */
  contextUsed: number | null;
  contextWindow: number | null;
  /** The agent's guess at the user's next message after its last turn, shown in the empty message box. */
  suggestion: string | null;
  /** What its lead said this sub-session must reach, or null when it set nothing. */
  finishLine: FinishLine | null;
  /** How this sub-session's work is reviewed before its lead hears of it, or null when its lead asked for no review. */
  review: Review | null;
  /** The session whose work this one reviews, or null for any other session. A reviewer can change nothing there. */
  reviewOf: string | null;
  createdAt: number;
  updatedAt: number;
}

/** The first three are steps of the work itself; the others are what the work leaves to the user, to someone else or for some day. */
export const TODO_STATUSES = ["pending", "in_progress", "done", "needs_user", "waiting", "later"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

/** An address the user has to open for an item. It is http or https. */
export interface TodoLink {
  label: string;
  url: string;
}

/** What the user needs to do an item that waits for them. Only those items have any of it, and a new one has at least one part. */
export interface TodoHelp {
  /** What exactly to do or decide, what the agent recommends and what happens then, as plain text. */
  detail?: string;
  links?: TodoLink[];
  /** What to look at, checked and served as files shown in the conversation are. */
  files?: SentFile[];
  /** Ready replies: a click sends exactly these words to the session, as a message of the user's. */
  answers?: string[];
}

/** One item of the to-do list an agent keeps for its session, as the agent sends it. */
export interface TodoStep extends TodoHelp {
  text: string;
  status: TodoStatus;
  /** What a waiting item waits for, or until when, in the agent's words. Other items have none. */
  waitsFor?: string;
}

/** One item of the list as KerfL keeps it and shows it under the conversation. */
export interface TodoItem extends TodoStep {
  /** When its status last changed, in ms, as far as KerfL knows: it may have stood longer than that, never shorter. */
  since: number;
  /** For an item that needs the user: the last message there was when it came to do so, which is where it was asked. */
  askedAfter?: number;
  /**
   * What the session's lead was told of this item: true when that is the item as it is, the words it got (see
   * `forUserInWords`) when the item carries something else by now, and nothing when it was not told of it.
   */
  leadTold?: true | string;
}

/** A file an agent showed the user, by its real path on this computer. */
export interface SentFile {
  name: string;
  path: string;
  contentType: string;
  size: number;
}

/** What an agent added to its conversation besides its messages. */
export type SessionItemBody =
  /** The box under the agent's last reply of a turn: what is now true, and one question with buttons that answer it. */
  | { kind: "next_step"; recap: string; ask: string | null; actions: string[] }
  /** Files the agent showed the user in the conversation. */
  | { kind: "files"; files: SentFile[]; caption: string | null }
  /** The start of a new stretch of work in the conversation, listed in its table of contents. */
  | { kind: "chapter"; title: string; summary: string | null }
  /** A task the agent proposed, which the user starts as its sub-session with a click, or dismisses. */
  | { kind: "proposal"; title: string; prompt: string; worktree: boolean; status: "open" | "started" | "dismissed"; childId: string | null };

/** Something an agent added to its conversation, shown after message `afterSeq`. */
export type SessionItem = SessionItemBody & { id: number; afterSeq: number; createdAt: number };

/** One tool call an agent made, kept with the transcript. `afterSeq` is the last message that existed when it ran. */
export interface ToolCall {
  id: number;
  /** The vendor's id for the call, and the subagent call it ran inside; null for calls recorded before they were kept. */
  callId: string | null;
  parentCallId: string | null;
  afterSeq: number;
  name: string;
  summary: string;
  /** The agent's own one-line description of the call, such as what a shell command is for. */
  title: string | null;
  /** For a file edit, the lines it removes and adds, each starting with "-" or "+" (" " for context). */
  change: string | null;
  result: string | null;
  ok: boolean | null;
  createdAt: number;
}

/** Where one vendor's own harness stands in a session: its native conversation id and the last shared message it has seen. */
export interface VendorCursor {
  nativeSessionId: string | null;
  seenSeq: number;
  /** The messages up to `seenSeq` that it has not seen all the same, by `seq`. */
  missed?: number[];
  /** The native conversation belongs to the session this one was forked from, so the next turn must fork it. */
  forkOnResume?: boolean;
}
