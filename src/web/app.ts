import type { AccountStatus, AgentQuestion, ApprovalDecision, ApprovalRequest, DeletedSessions, SessionActivity, UiEvent } from "../server/engine.ts";
import type { AwakeLine } from "../server/awake.ts";
import hljs from "highlight.js/lib/common";
import { clock, duration } from "../server/clock.ts";
import { MODEL_CHOICES } from "../server/defaults.ts";
import type { BranchBase, FolderChanges, FolderDiff, FolderStatus } from "../server/git.ts";
import type { ModelList } from "../server/model-list.ts";
import type { MorningReport, ReportEntry, ReportGroup, ReportSession } from "../server/morning-report.ts";
import type { Refusal } from "../server/notices.ts";
import type { PermissionAction, PermissionView } from "../server/permissions.ts";
import type { SignInView } from "../server/sign-ins.ts";
import type { Notice } from "../server/store.ts";
import { waitWords, webAddress } from "../server/todos.ts";
import { FINISH_LINE_NOTE, matters, REVIEW_NOTE, REVIEW_ROUNDS, type AgentEvent, type Attachment, type FinishLine, type Message, type QueuedMessage, type Review, type SentFile, type Session, type SessionItem, type SlashCommand, type TodoItem, type TodoLink, type ToolCall, type Vendor } from "../server/types.ts";
import { isBack, noteHere, noteSent, readPresence, type Presence } from "./away.ts";
import { arrange, stepRuns, SUBAGENT_TOOLS, type Block, type Conversation } from "./blocks.ts";
import { el } from "./elements.ts";
import { ModelPicker, type PickerView } from "./model-picker.ts";
import { compactTokens } from "./model-words.ts";
import { besideNotice, type SentNotice } from "./news.ts";
import { accountWords, cardWords, countWords, fieldTime, folderWords, GROUP_TITLES } from "./report-words.ts";
import { isQuestion } from "./questions.ts";
import { settledEnd } from "./settled.ts";
import { updateParts } from "./parts.ts";
import { forUserWords, standsFor, todoCounts } from "./todo-words.ts";
import { mountTerminal, type TerminalView } from "./terminal.ts";

interface SessionRow extends Session {
  activity: SessionActivity;
  terminal: boolean;
  /** The first action waiting for the user's yes or no, as "Tool: summary". */
  approval: string | null;
  repliedAt: number | null;
  /** For a session brought over from the Claude app, when the last turn read there was said. */
  importedUntil: number | null;
  failedAt: number | null;
  /** When it carries on by itself after running out of usage, in ms, and on which account. */
  usageWait: { until: number; account: string } | null;
  /** The notes the session asked to be sent later, the soonest first. */
  wakeUps: { id: number; at: number; note: string; label: string | null }[];
  /** The last notification its agent or a script of its sent the user. */
  notice: SentNotice | null;
  /** What its to-do list has for the user to do. */
  forUser: string[];
}

interface AppState {
  accounts: AccountStatus[];
  vendors: string[];
  sessions: SessionRow[];
  home: string;
  /** Where KerfL makes the worktrees of sub-sessions. */
  worktreeRoot: string;
  /** What macOS says when it does not let KerfL notify, null when it does, and left out until KerfL has heard. */
  notificationsBlocked?: string | null;
  /** The command-line sign-ins on this Mac that have run out, the oldest first. */
  signIns: SignInView[];
  /** The macOS permissions that computer use is missing, the oldest first. */
  permissions: PermissionView[];
  /** Why KerfL keeps the Mac awake and what closing the lid does, or null when there is nothing to say. */
  awake: AwakeLine | null;
}

interface SessionDetail {
  session: Session;
  messages: Message[];
  toolCalls: ToolCall[];
  approvals: ApprovalRequest[];
  /** The tools the user clicked Always allow for in this session. */
  alwaysAllowed: string[];
  running: boolean;
  /** When the running turn started, in ms. */
  since: number | null;
  /** What the running turn has shown so far that is not stored yet, in order. */
  live: AgentEvent[];
  /** The `n` of the last event sent before this detail was read. */
  eventCount: number;
  queued: QueuedMessage[];
  /** The user's messages that the agent at work has not read yet, by `seq`. */
  unread: number[];
  terminal: boolean;
  todos: TodoItem[];
  items: SessionItem[];
}

const ICONS: Record<string, string> = {
  sidebar: '<rect x="3" y="4" width="14" height="12" rx="2.5"/><path d="M8 4v12"/>',
  panel: '<rect x="3" y="4" width="14" height="12" rx="2.5"/><path d="M12 4v12"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  sunrise: '<path d="M2.5 15.5h15M5.8 12.5a4.2 4.2 0 018.4 0M10 3v3M4 6.5l1.7 1.7M16 6.5l-1.7 1.7"/>',
  search: '<circle cx="9" cy="9" r="5"/><path d="M13 13l4 4"/>',
  pencil: '<path d="M4 16l1-4 8-8 3 3-8 8-4 1z"/>',
  archive: '<rect x="3" y="4" width="14" height="4" rx="1"/><path d="M4.5 8v7a1 1 0 001 1h9a1 1 0 001-1V8M8.5 11h3"/>',
  bolt: '<path d="M11 2.5L4.5 11.5H10L9 17.5l6.5-9H10z"/>',
  mic: '<rect x="7.5" y="3" width="5" height="9" rx="2.5"/><path d="M4.5 10a5.5 5.5 0 0011 0M10 15.5V18"/>',
  "arrow-up": '<path d="M10 16V4M5 9l5-5 5 5"/>',
  paperclip: '<path d="M15.5 9.5l-5.8 5.8a3.5 3.5 0 01-5-5l6.4-6.4a2.3 2.3 0 013.3 3.3l-6.3 6.3a1.2 1.2 0 01-1.7-1.7l5.7-5.7"/>',

  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="2" fill="currentColor" stroke="none"/>',
  chevron: '<path d="M7 5l5 5-5 5"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 014.5 5H8l2 2h5.5A1.5 1.5 0 0117 8.5v6a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 013 14.5z"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="15" r="2"/><circle cx="14" cy="7" r="2"/><path d="M6 7v6M14 9c0 3-8 1-8 4"/>',
  computer: '<rect x="3" y="4" width="14" height="9" rx="1.5"/><path d="M2 16h16"/>',
  people: '<circle cx="8" cy="7.5" r="2.75"/><path d="M3 16c.6-2.6 2.6-4 5-4s4.4 1.4 5 4"/><path d="M13 5.2a2.5 2.5 0 0 1 0 4.6M14.5 12.3c1.3.6 2.2 1.9 2.5 3.7"/>',
  clock: '<circle cx="10" cy="10" r="7"/><path d="M10 6v4l3 2"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  alert: '<circle cx="10" cy="10" r="7"/><path d="M10 6.5v4.2M10 13.4v.1"/>',
  retry: '<path d="M15.5 10a5.5 5.5 0 1 1-1.8-4.1"/><path d="M14 3v3.2h-3.2"/>',
  check: '<path d="M4.5 10.5l3.5 3.5 7.5-8"/>',
  copy: '<rect x="7" y="7" width="9" height="9" rx="2"/><path d="M4 13V5a1 1 0 011-1h8"/>',
  diff: '<rect x="3" y="3" width="14" height="14" rx="2"/><path d="M10 6v5M7.5 8.5h5M7.5 14h5"/>',
  file: '<path d="M5 3h6l4 4v10H5z"/><path d="M11 3v4h4"/>',
  task: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M6 8l2 2-2 2M10 12h4"/>',
  chapters: '<path d="M8 6h8M8 10h8M8 14h8"/><path d="M4 6h1M4 10h1M4 14h1"/>',
  prompt: '<path d="M4 6l4 4-4 4M10 15h6"/>',
  terminal: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M6 8l2 2-2 2M10 12h4"/>',
  pull: '<circle cx="6" cy="5" r="1.8"/><circle cx="6" cy="15" r="1.8"/><circle cx="14" cy="15" r="1.8"/><path d="M6 6.8v6.4M14 13.2V8.5a2 2 0 00-2-2H9.5M11 5l-1.5 1.5L11 8"/>',
  issue: '<circle cx="10" cy="10" r="6.5"/><circle cx="10" cy="10" r="1.3" fill="currentColor"/>',
  agent: '<circle cx="10" cy="7" r="3"/><path d="M4.5 16.5a5.5 5.5 0 0111 0"/>',
  "arrow-down": '<path d="M10 4v12M5 11l5 5 5-5"/>',
};

const VENDOR_APPS: Record<string, string> = { claude: "Claude Code", codex: "Codex" };
const OTHER_MODEL = "__other__";
const USAGE_WARNING = 0.75;
const WINDOW_NAMES: Record<string, string> = { seven_day: "weekly", five_hour: "5-hour", seven_day_opus: "weekly Opus", seven_day_sonnet: "weekly Sonnet" };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const appEl = $("app");
const sessionList = $("session-list");
const searchInput = $<HTMLInputElement>("search");
const accountChip = $("account-chip");
const accountsPopover = $("accounts-popover");
const awakeEl = $("awake");
const transcript = $("transcript");
const scroller = $("scroll");
const turnFooter = $("turn-footer");
const chaptersButton = $("chapters");
const banner = $("banner");
const usageBanner = $("usage-banner");
const notifyBanner = $("notify-banner");
const approvalsEl = $("approvals");
const titleEl = $("session-title");
const titleInput = $<HTMLInputElement>("title-input");
const renameButton = $<HTMLButtonElement>("rename");
const forkButton = $<HTMLButtonElement>("fork");
const archiveButton = $<HTMLButtonElement>("archive");
let showArchived = false;
const terminalToggle = $<HTMLButtonElement>("terminal-toggle");
const shellToggle = $<HTMLButtonElement>("shell-toggle");
const terminalView = $("terminal-view");
const terminalHost = $("terminal-host");
const terminalLabel = $("terminal-label");
const statusEl = $("session-status");
const promptEl = $<HTMLTextAreaElement>("prompt");
const sendButton = $<HTMLButtonElement>("send");
const suggestHint = $<HTMLButtonElement>("suggest-hint");
const quickButton = $<HTMLButtonElement>("quick");
const stopButton = $<HTMLButtonElement>("stop");
const micButton = $<HTMLButtonElement>("mic");
const attachButton = $<HTMLButtonElement>("attach");
const attachInput = $<HTMLInputElement>("attach-input");
const attachedEl = $("attached");
const footNote = $("foot-note");
const modelEl = $("session-model");
const accountSelect = $<HTMLSelectElement>("account-select");
const modelSelect = $<HTMLSelectElement>("model-select");
/** Takes the place of the plain menu on an account that goes through a gateway, which can have hundreds of models. */
const modelButton = $<HTMLButtonElement>("model-button");
const effortSelect = $<HTMLSelectElement>("effort-select");
const accessSelect = $<HTMLSelectElement>("access-select");
const panel = $("panel");
const queueEl = $("queue");
const jumpButton = $<HTMLButtonElement>("jump");
const keysDialog = $<HTMLDialogElement>("keys-dialog");
const newDialog = $<HTMLDialogElement>("new-dialog");
const newCwd = $<HTMLInputElement>("new-cwd");
const newAccount = $<HTMLSelectElement>("new-account");
const newAccountNote = $("new-account-note");
const newModelRow = $("new-model-row");
const newModel = $<HTMLButtonElement>("new-model");
const newError = $("new-error");
const deleteDialog = $<HTMLDialogElement>("delete-dialog");
const deleteCancel = $<HTMLButtonElement>("delete-cancel");
const deleteConfirm = $<HTMLButtonElement>("delete-confirm");
const deleteError = $("delete-error");
const awayBanner = $("away-banner");
const signInBanner = $("sign-in-banner");
const reportView = $("report-view");
const reportToggle = $<HTMLButtonElement>("report-toggle");
const reportStart = $<HTMLInputElement>("report-start");
const reportSinceLeft = $<HTMLButtonElement>("report-away");
const reportProblem = $("report-problem");
const reportUnread = $("report-unread");
const reportList = $("report-list");

let app: AppState = { accounts: [], vendors: [], sessions: [], home: "", worktreeRoot: "", signIns: [], permissions: [], awake: null };
let current: Session | null = null;
/** What git says about the open session's folder: null when it is not a repository, undefined until that is read. */
let folder: FolderStatus | null | undefined;
/** The last answer per session, shown at once when the session is opened again, while git is asked anew. */
const folders = new Map<string, FolderStatus | null>();
let running = false;
let terminalOpen = false;
let terminalPane: TerminalView | null = null;
let source: EventSource | null = null;
let liveText: HTMLElement | null = null;
/**
 * The text block the agent is still writing, shown inside `liveText` until the whole block arrives. Its first `settled`
 * characters are drawn for good, as the first `kept` nodes; only what comes after them is drawn again as text arrives.
 */
let draft: { node: HTMLElement; text: string; frame: number; settled: number; kept: number } | null = null;
let thinking = false;
let approvals: ApprovalRequest[] = [];
let queued: QueuedMessage[] = [];
/** The user's messages that the agent at work has not read yet, by `seq`. */
let unread: number[] = [];
let todos: TodoItem[] = [];
let items: SessionItem[] = [];
/** The newest message the user sent in the open session, which hides an end-of-turn box from before it. */
let lastUserSeq = 0;
let madeFiles: string[] = [];
let workingSince = 0;
let workingTimer: ReturnType<typeof setInterval> | undefined;
const workingEl = el("div", "working");
const toolRows = new Map<string, HTMLElement>();
const dismissedUsage = new Set<string>();
const collapsedSessions = storedSet("kerfl.collapsedSessions");
const seenKey = "kerfl.seen";
const firstVisit = localStorage.getItem(seenKey) === null;
const seen = JSON.parse(localStorage.getItem(seenKey) ?? "{}") as Record<string, number>;

/** Records that the user has looked at a session as of now, so its replies so far no longer need attention. */
function markSeen(id: string): void {
  seen[id] = Date.now();
  localStorage.setItem(seenKey, JSON.stringify(seen));
}

async function api<T>(path: string, method = "GET", payload?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: method === "GET" ? undefined : { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(payload ?? {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data as T;
}

const present = (nodes: (HTMLElement | null)[]) => nodes.filter((node): node is HTMLElement => node !== null);

/**
 * Shows `rows` in `parent`, leaving a row that is there already as it is: it needs no new layout, and a click on it is
 * not lost. A row's attributes must tell apart all that its listeners act on.
 */
function showRows(parent: HTMLElement, rows: HTMLElement[]): void {
  while (parent.childNodes.length > rows.length) parent.lastChild!.remove();
  rows.forEach((row, index) => {
    const shown = parent.childNodes[index];
    if (!shown) parent.append(row);
    else if (!shown.isEqualNode(row)) shown.replaceWith(row);
  });
}

function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name] ?? "";
  return svg;
}

function iconButton(name: string, title: string, className = "icon-button"): HTMLButtonElement {
  const button = el("button", className);
  button.type = "button";
  button.title = title;
  button.append(icon(name));
  return button;
}

function storedSet(key: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function toggleStored(set: Set<string>, key: string, value: string): void {
  if (!set.delete(value)) set.add(value);
  localStorage.setItem(key, JSON.stringify([...set]));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capital(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

function account(accountId: string | null | undefined): AccountStatus | undefined {
  return app.accounts.find((candidate) => candidate.id === accountId);
}

function accountLabel(accountId: string | null): string {
  return account(accountId)?.label ?? accountId ?? "";
}

function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

function windowName(window: string): string {
  return WINDOW_NAMES[window] ?? window.replaceAll("_", " ");
}

function when(ms: number): string {
  return new Date(ms).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function usageText(status: AccountStatus): string {
  if (status.availability === "logged_out") return "not logged in";
  if (status.availability === "limited") return status.limitedUntil ? `out until ${when(status.limitedUntil)}` : "out of usage";
  if (status.gateway) return "paid by use";
  if (status.usage?.utilization != null) return `${Math.round(status.usage.utilization * 100)}% of ${windowName(status.usage.window)} limit`;
  return status.vendor === "claude" ? "usage not checked yet" : "ready";
}

/** How a session that waits for usage says so, or null when it does not wait. */
function usageWaitText(session: SessionRow | undefined): string | null {
  const wait = session?.usageWait;
  return wait ? `Out of usage. Continues at ${clock(wait.until)} on ${wait.account}.` : null;
}

/** The open session's row in the list, which has what the session itself does not. */
function currentRow(): SessionRow | undefined {
  return app.sessions.find((session) => session.id === current?.id);
}

/* Sidebar */

function sessionItem(session: SessionRow, depth: number, children: SessionRow[]): HTMLElement {
  const item = el("button", "session-item");
  item.type = "button";
  item.dataset.session = session.id;
  item.style.paddingLeft = `${10 + depth * 18}px`;
  item.setAttribute("aria-current", String(session.id === current?.id));
  item.append(el("span", "title", session.title));
  item.classList.toggle("archived", Boolean(session.archivedAt));
  if (children.length > 0) {
    const twist = el("span", "twist");
    twist.setAttribute("aria-expanded", String(!collapsedSessions.has(session.id)));
    twist.title = "Show or hide sub-sessions";
    twist.append(icon("chevron"));
    twist.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleStored(collapsedSessions, "kerfl.collapsedSessions", session.id);
      renderSessions();
    });
    item.append(twist);
  }
  if (session.terminal) {
    const mark = el("span", "terminal-mark");
    mark.title = "Open in the terminal";
    mark.append(icon("terminal"));
    item.append(mark);
  }
  if (session.activity !== "idle") {
    const dot = el("span", `dot ${session.activity}`);
    const titles: Record<SessionActivity, string> = {
      working: "Working",
      idle: "",
      waiting_for_approval: "Needs your approval",
      waiting_for_usage: usageWaitText(session) ?? "",
      waiting_for_model_choice: "Needs a model choice",
      failed: "Last turn failed",
    };
    dot.title = titles[session.activity];
    item.append(dot);
  } else if (session.forUser.length > 0 && !session.archivedAt) {
    const dot = el("span", "dot amber");
    dot.title = `Needs you: ${forUserWords(session.forUser)}`;
    dot.addEventListener("click", (event) => {
      event.stopPropagation();
      void openTodo(session.id, session.forUser[0]!);
    });
    item.append(dot);
  }
  item.addEventListener("click", () => void openSession(session.id));
  item.addEventListener("dblclick", () => void openSession(session.id).then(startRename));
  item.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    showContextMenu(event.clientX, event.clientY, [
      { label: "Rename", run: () => void openSession(session.id).then(startRename) },
      { label: "Fork", run: () => void openSession(session.id).then(forkCurrent) },
      { label: session.archivedAt ? "Unarchive" : "Archive", run: () => void setArchived(session.id, !session.archivedAt) },
      { label: "Delete…", run: () => askToDelete(app.sessions.find(({ id }) => id === session.id) ?? session) },
    ]);
  });
  return item;
}

let contextMenu: HTMLElement | null = null;

function closeContextMenu(): void {
  contextMenu?.remove();
  contextMenu = null;
}

/** A small menu at the pointer, closed by a choice, a click elsewhere, Esc or scrolling. */
function showContextMenu(x: number, y: number, items: { label: string; run: () => void }[]): void {
  closeContextMenu();
  const menu = el("div", "context-menu");
  menu.setAttribute("role", "menu");
  for (const item of items) {
    const button = el("button", "context-item", item.label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.addEventListener("click", () => {
      closeContextMenu();
      item.run();
    });
    menu.append(button);
  }
  document.body.append(menu);
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - box.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - box.height - 8)}px`;
  contextMenu = menu;
  menu.querySelector("button")?.focus();
}

document.addEventListener("mousedown", (event) => {
  if (contextMenu && !contextMenu.contains(event.target as Node)) closeContextMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && contextMenu) closeContextMenu();
});
addEventListener("blur", closeContextMenu);
addEventListener("resize", closeContextMenu);

async function setArchived(sessionId: string, archived: boolean): Promise<void> {
  try {
    const updated = await api<Session>(`/api/sessions/${sessionId}/archive`, "POST", { archived });
    if (current?.id === sessionId) current = { ...current, archivedAt: updated.archivedAt };
    renderControls();
    await refresh();
  } catch (error) {
    note(errorText(error));
  }
}

/** The session with every sub-session under it, however deep. */
function familyOf(session: SessionRow): SessionRow[] {
  return [session, ...app.sessions.filter((candidate) => candidate.parentId === session.id).flatMap(familyOf)];
}

/** The session the delete dialog asks about. */
let toDelete: SessionRow | null = null;

function askToDelete(session: SessionRow): void {
  const family = familyOf(session);
  const subs = family.length - 1;
  toDelete = session;
  $("delete-title").textContent = `Delete “${session.title}”?`;
  $("delete-what").textContent = `${subs > 0 ? `Its ${subs === 1 ? "sub-session goes" : `${subs} sub-sessions go`} with it. ` : ""}This cannot be undone.`;
  $("delete-folders").hidden = !family.some((member) => member.cwd.startsWith(`${app.worktreeRoot}/`));
  $("delete-imported").hidden = !family.some((member) => member.importedUntil !== null);
  showDeleting(false);
  deleteError.hidden = true;
  deleteDialog.showModal();
}

function showDeleting(busy: boolean): void {
  deleteCancel.disabled = busy;
  deleteConfirm.disabled = busy;
  deleteConfirm.textContent = busy ? "Deleting…" : "Delete";
}

/** Deletes the session the dialog asks about, then says which worktree folders stayed and why. */
async function confirmDelete(): Promise<void> {
  const session = toDelete;
  if (!session) return;
  const asking = () => deleteDialog.open && toDelete === session;
  deleteError.hidden = true;
  showDeleting(true);
  try {
    const { kept, keptBranches } = await api<DeletedSessions>(`/api/sessions/${session.id}`, "DELETE");
    if (asking()) deleteDialog.close();
    await refresh();
    for (const folder of kept) note(`Kept the folder ${shortPath(folder.path)}: ${folder.reason}.`);
    for (const branch of keptBranches ?? []) note(`Kept the branch ${branch}, which is not merged. Its folder was removed when the session was archived.`);
  } catch (error) {
    if (!asking()) return note(errorText(error));
    showDeleting(false);
    deleteError.textContent = errorText(error);
    deleteError.hidden = false;
  }
}

function sessionRows(session: SessionRow, depth: number, listed: Set<string>): HTMLElement[] {
  const children = app.sessions.filter((candidate) => candidate.parentId === session.id && listed.has(candidate.id)).sort((a, b) => a.createdAt - b.createdAt);
  const open = !collapsedSessions.has(session.id);
  return [sessionItem(session, depth, children), ...(open ? children.flatMap((child) => sessionRows(child, depth + 1, listed)) : [])];
}

/** Sessions the user started, newest activity first; sub-sessions nest under the session that started them. */
function renderSessions(): void {
  const query = searchInput.hidden ? "" : searchInput.value.trim().toLowerCase();
  if (app.sessions.length === 0) {
    showRows(sessionList, [el("p", "empty", "No sessions yet.")]);
    return;
  }
  if (query) {
    const matches = app.sessions.filter((session) => session.title.toLowerCase().includes(query));
    showRows(sessionList, matches.length > 0 ? matches.map((session) => sessionItem(session, 0, [])) : [el("p", "empty", "No matches.")]);
    return;
  }
  const listed = app.sessions.filter((session) => showArchived || !session.archivedAt);
  const ids = new Set(listed.map((session) => session.id));
  const roots = listed.filter((session) => !session.parentId || !ids.has(session.parentId));
  const archived = app.sessions.filter((session) => session.archivedAt).length;
  const toggle = el("button", "archived-toggle", showArchived ? "Hide archived" : `Archived (${archived})`);
  toggle.addEventListener("click", () => {
    showArchived = !showArchived;
    renderSessions();
  });
  showRows(sessionList, [...roots.flatMap((root) => sessionRows(root, 0, ids)), ...(archived > 0 ? [toggle] : [])]);
}

/** Every account at a glance: one usage bar for each that has a plan. Which account the open session uses is picked under the message box. */
function renderAccountChip(): void {
  const shown = app.accounts.filter((status) => app.vendors.includes(status.vendor));
  const bars = el("span", "chip-bars");
  for (const status of shown.filter(({ gateway }) => !gateway)) {
    const used = status.availability === "limited" ? 1 : (status.usage?.utilization ?? null);
    const bar = el("span", "meter");
    const fill = el("span", used == null ? "" : used >= 1 ? "full" : used >= USAGE_WARNING ? "high" : "");
    fill.style.width = `${used == null ? 0 : Math.max(4, Math.min(100, Math.round(used * 100)))}%`;
    bar.append(fill);
    bars.append(bar);
  }
  accountChip.title = ["Show accounts", ...shown.map((status) => `${status.label}: ${usageText(status)}`)].join("\n");
  accountChip.replaceChildren(icon("people"), el("span", "who", "Accounts"), bars);
}

/** Says above the accounts why KerfL keeps the Mac awake and what closing the lid does. */
function renderAwake(): void {
  const { why = null, lid = null, trouble = null } = app.awake ?? {};
  awakeEl.hidden = !why && !trouble;
  awakeEl.title = why ? "KerfL lets the Mac sleep again about 2 minutes after the work ends. A closed laptop that stays awake runs warmer." : "";
  const lines = [why ? el("p", undefined, `Keeping the Mac awake: ${why}.`) : null, lid ? el("p", undefined, lid) : null, trouble ? el("p", "error", trouble) : null];
  const text = lines.map((line) => line?.textContent ?? "").join("\n");
  // The page draws itself again with every change; a screen reader would read the same words out each time.
  if (awakeEl.dataset.text === text) return;
  awakeEl.dataset.text = text;
  awakeEl.replaceChildren(...lines.filter((line) => line !== null));
}

/* Top bar and controls */

function fillSelect(select: HTMLSelectElement, options: [string, string][], selected: string): void {
  select.replaceChildren(
    ...options.map(([value, label]) => {
      const option = el("option", undefined, label);
      option.value = value;
      option.selected = value === selected;
      return option;
    }),
  );
}

/** Fills a menu of accounts. With none selected, `unpicked` stands first, so that no account looks picked. */
function accountOptions(select: HTMLSelectElement, selected: string | null, unpicked?: string): void {
  const options = app.accounts
    .filter((status) => app.vendors.includes(status.vendor))
    .map((status): [string, string] => [status.id, status.availability === "ok" ? status.label : `${status.label} (${usageText(status)})`]);
  fillSelect(select, [...(unpicked && !selected ? [["", unpicked] as [string, string]] : []), ...options], selected ?? "");
}

/** What a model picked by one of the menu's names is called: what the account really runs under it, or else the name itself. */
function modelLabel(status: AccountStatus | undefined, vendor: Vendor, model: string): string {
  const own = (MODEL_CHOICES[vendor] ?? []).find(([name]) => name === model)?.[1] ?? model;
  return status?.models[model] ?? (own || "Default model");
}

/**
 * The models to pick from on an account, by what they really are, and a model behind two names once. A gateway's account
 * that maps some of the names to other models offers only those.
 */
function modelOptions(status: AccountStatus | undefined, vendor: Vendor, picked: string): [string, string][] {
  const names = (MODEL_CHOICES[vendor] ?? []).map(([name]) => name);
  const mapped = names.filter((name) => status?.models[name]);
  const offered = new Map<string, string>();
  for (const name of new Set([...(status?.gateway && mapped.length > 0 ? mapped : names), ...(picked ? [picked] : [])])) {
    const label = modelLabel(status, vendor, name);
    if (!offered.has(label) || name === picked) offered.set(label, name);
  }
  const usual = status?.models[""];
  return [["", usual ? `Default (${usual})` : "Default model"], ...[...offered].map(([label, name]): [string, string] => [name, label])];
}

/** What the menu of a gateway's models shows for an account, beside the gateway's own list. */
function pickerView(status: AccountStatus, of: string, picked: string): PickerView {
  const isName = (value: string) => value === "" || (MODEL_CHOICES[status.vendor] ?? []).some(([name]) => name === value);
  const own = modelOptions(status, status.vendor, picked).map(([value, label]) => ({ value, label, id: status.models[value] ?? (isName(value) ? null : value) }));
  return { of, accountId: status.id, gateway: status.gateway!, own, picked };
}

/** Shows on the button that opens that menu what is picked. */
function showPicked(button: HTMLButtonElement, { own, picked }: PickerView): void {
  const { label } = own.find(({ value }) => value === picked)!;
  if (button.textContent === label) return;
  button.textContent = label;
  // The button cuts a long name short when the window is narrow.
  button.title = button.ariaLabel = `Model: ${label}`;
}

const readModels = (accountId: string, again: boolean) => api<ModelList>(`/api/accounts/${encodeURIComponent(accountId)}/models`, again ? "POST" : "GET");

/** The menu of the open session, or null when it is on a login, which has the plain one. */
function sessionPickerView(): PickerView | null {
  const status = account(current?.accountId);
  return current && status?.gateway ? pickerView(status, `${current.id} on ${status.id}`, current.model ?? "") : null;
}

const sessionPicker = new ModelPicker(modelButton, {
  view: sessionPickerView,
  read: readModels,
  pick: (model) => void patchSession({ model: model || null }),
  other: (typed) => {
    const name = window.prompt("Model name", typed || (current?.model ?? ""));
    if (name !== null) void patchSession({ model: name.trim() || null });
  },
});

/** The model picked in the dialog for a new session, "" for the account's default, or null while none is. */
let newModelPick: string | null = null;

/** The menu of that dialog, or null when the session is to start on a login. */
function newPickerView(): PickerView | null {
  const status = account(newAccount.value);
  return status?.gateway ? pickerView(status, status.id, newModelPick ?? status.startsOn ?? "") : null;
}

const newPicker = new ModelPicker(newModel, {
  view: newPickerView,
  read: readModels,
  pick: pickNewModel,
  other: (typed) => {
    const name = window.prompt("Model name", typed || (newModelPick ?? ""));
    if (name !== null) pickNewModel(name.trim());
  },
});

function pickNewModel(model: string | null): void {
  newModelPick = model;
  renderNewModel();
}

/** Offers the gateway's models for a new session once an account on a gateway is picked for it. */
function renderNewModel(): void {
  const view = newPickerView();
  newModelRow.hidden = !view;
  if (newPicker.openFor !== null && newPicker.openFor !== view?.of) newPicker.close(false);
  if (view) showPicked(newModel, view);
}

/**
 * The account a new session starts on unless the user picks one: the first login that is ready, those in the pool before
 * the others. None when every account is on a gateway, which is paid by use: only the user starts a session there.
 */
function usualAccount(): AccountStatus | undefined {
  const logins = app.accounts.filter((status) => !status.gateway && app.vendors.includes(status.vendor));
  const pool = logins.filter((status) => status.inPool);
  const from = pool.length > 0 ? pool : logins;
  return from.find((status) => status.availability === "ok") ?? from[0];
}

function renderSelects(): void {
  const status = account(current?.accountId);
  accountOptions(accountSelect, current?.accountId ?? null);
  accountOptions(newAccount, (account(newAccount.value) ?? usualAccount())?.id ?? null, "Pick an account");
  renderNewAccountNote();
  renderNewModel();
  const view = sessionPickerView();
  if (sessionPicker.openFor !== null && sessionPicker.openFor !== view?.of) sessionPicker.close(false);
  modelSelect.hidden = view !== null;
  modelButton.hidden = !view;
  if (view) showPicked(modelButton, view);
  fillSelect(modelSelect, [...(current ? modelOptions(status, current.vendor, current.model ?? "") : []), [OTHER_MODEL, "Other…"]], current?.model ?? "");
  effortSelect.value = current?.effort ?? "";
  const auto = accessSelect.querySelector<HTMLOptionElement>('option[value="auto"]')!;
  auto.disabled = status?.hasAuto === false;
  auto.textContent = auto.disabled ? "Auto (not on this account)" : "Auto";
  showAccess();
}

/** The access levels picked in this page that the engine does not hold yet, by session. `problem` ends with why it did not take one, or null. */
const accessPicks = new Map<string, { access: Session["access"]; problem: Promise<string | null> }>();

/** The level the menu shows for the open session: the last one picked, or else the one the engine holds. */
function shownAccess(): Session["access"] | undefined {
  return current ? (accessPicks.get(current.id)?.access ?? current.access) : undefined;
}

function showAccess(): void {
  const access = shownAccess();
  if (access) accessSelect.value = access;
}

/**
 * Waits until the engine holds the level picked for a session, so that what is started next does not run on another.
 * @throws {Error} when the engine did not take it.
 */
async function accessHeld(sessionId: string): Promise<void> {
  const problem = await accessPicks.get(sessionId)?.problem;
  if (problem) throw new Error(`Nothing was started, because the access level could not be changed. ${problem}`);
}

/**
 * Asks the engine for something that sets an agent to work for a session, or lets it go on, once the engine holds the level
 * picked there. All that the page has for that goes through here, or waits with `accessHeld` itself. Stopping does not wait.
 * @throws {Error} when the engine did not take the level, or refused what was asked.
 */
async function setToWork<T>(sessionId: string, path: string, payload?: unknown): Promise<T> {
  // The user acts again, so what the report says of the last time is out of date.
  reportProblem.hidden = true;
  const refusals = notesForLater.get(sessionId)?.filter(({ lasts }) => !lasts) ?? [];
  await accessHeld(sessionId);
  const answer = await api<T>(`/api/sessions/${sessionId}/${path}`, "POST", payload);
  // In the chat they would come below what has started now, as if that had been refused.
  const notes = notesForLater.get(sessionId);
  if (notes) notesForLater.set(sessionId, notes.filter((late) => !refusals.includes(late)));
  return answer;
}

/** Sets the open session's access level. */
function pickAccess(access: Session["access"]): void {
  if (!current) return;
  const { id } = current;
  const underWay = accessPicks.get(id);
  if (underWay) underWay.access = access;
  else {
    const pick = { access, problem: Promise.resolve<string | null>(null) };
    accessPicks.set(id, pick);
    pick.problem = sendAccess(id, pick);
  }
  showAccess();
}

/**
 * Sends a session's picked level, and again when another was picked meanwhile. One request at a time, so that an earlier
 * pick can never reach the engine after a later one and leave the session on a level the menu does not show. Returns why the
 * engine did not take one, or null.
 */
async function sendAccess(id: string, pick: { access: Session["access"] }): Promise<string | null> {
  try {
    let sent: Session["access"];
    do {
      sent = pick.access;
      await changeSession(id, { access: sent });
    } while (pick.access !== sent);
    return null;
  } catch (error) {
    const why = errorText(error);
    tellProblem(id, `The access level could not be changed. ${why}`, (title) => `The access level of “${title}” could not be changed. ${why}`);
    return why;
  } finally {
    accessPicks.delete(id);
    renderControls();
  }
}

/** Says under the account picked for a new session what is different there, before the first prompt goes out. */
function renderNewAccountNote(): void {
  const status = account(newAccount.value);
  newAccountNote.hidden = !status?.gateway;
  newAccountNote.textContent = status?.gateway
    ? `Prompts and files go through ${status.gateway} to whichever company runs the model.${status.hasAuto ? "" : " There is no Auto there, so the session asks first."}`
    : "";
}

/** Names in the top bar what a session really runs on, when that is not what its account's vendor would run. */
function renderModel(): void {
  const status = account(current?.accountId);
  const shown = current && status && (status.gateway || status.models[current.model ?? ""]);
  modelEl.hidden = !shown;
  if (!shown) return;
  modelEl.textContent = [modelLabel(status, current!.vendor, current!.model ?? ""), status.gateway].filter(Boolean).join(" · ");
  modelEl.title = status.gateway ? `${modelEl.textContent}\nPrompts go through ${status.gateway} to whichever company runs the model.` : modelEl.textContent;
}

/** What an entry of the access menu that takes back an Always allow starts with, before the tool's name. */
const ASK_AGAIN = "ask-again:";

/** Lists the tools always allowed in the open session at the end of its access menu, where a pick has KerfL ask again. */
function showAlwaysAllowed(tools: string[]): void {
  accessSelect.querySelector("optgroup")?.remove();
  if (tools.length === 0) return;
  const group = el("optgroup");
  group.label = "Always allowed here";
  for (const tool of tools) {
    const option = el("option", undefined, `Ask again for ${toolTitle(tool)}`);
    option.value = ASK_AGAIN + tool;
    group.append(option);
  }
  accessSelect.append(group);
}

async function askAgainFor(tool: string): Promise<void> {
  if (!current) return;
  showAccess();
  try {
    await api(`/api/sessions/${current.id}/always-allowed/${encodeURIComponent(tool)}`, "DELETE");
    note(`${toolTitle(tool)} is no longer always allowed here.`);
  } catch (error) {
    note(errorText(error));
  }
}

const contextMeter = $("context-meter");

/** A ring by the model picker showing how close the open session's conversation is to being compacted. */
function renderContext(): void {
  const used = current?.contextUsed ?? null;
  const window = current?.contextWindow ?? null;
  contextMeter.hidden = !used || !window;
  if (!used || !window) return;
  const share = Math.min(used / window, 1);
  const percent = Math.round(share * 100);
  const radius = 6;
  const around = 2 * Math.PI * radius;
  contextMeter.className = `context-meter${share >= 0.9 ? " full" : share >= 0.7 ? " filling" : ""}`;
  contextMeter.innerHTML = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="${radius}" class="track"/><circle cx="8" cy="8" r="${radius}" class="fill" stroke-dasharray="${(share * around).toFixed(2)} ${around.toFixed(2)}" transform="rotate(-90 8 8)"/></svg><span>${percent}%</span>`;
  contextMeter.title = `Context: ${compactTokens(used)} of the ${compactTokens(window)} tokens this conversation can fill before it is compacted. /compact does that now.`;
}

/** What depends on the text in the message box, which is all that typing redraws. */
function renderPrompt(): void {
  const placeholder = !current
    ? "Open or start a session"
    : terminalOpen
      ? "This session is open in the terminal. Type there, or end the terminal."
      : offeredSuggestion() ?? "Ask for something, @ for files, / for commands";
  if (promptEl.placeholder !== placeholder) {
    promptEl.placeholder = placeholder;
    growPrompt();
  }
  const hasInput = Boolean(promptEl.value.trim()) || attachedFiles().length > 0;
  suggestHint.hidden = !offeredSuggestion() || hasInput;
  // Its name shows when it matters most: what is sent now may wait for the agent's step, and this does not.
  const named = running && Boolean(promptEl.value.trim());
  if (quickButton.classList.contains("named") !== named) {
    quickButton.classList.toggle("named", named);
    growPrompt();
  }
  sendButton.hidden = running && !hasInput;
  stopButton.hidden = !running || hasInput;
}

function renderControls(): void {
  renderContext();
  renderRetry();
  titleEl.textContent = current?.title ?? "No session open";
  renderModel();
  renameButton.hidden = !current;
  forkButton.hidden = !current;
  archiveButton.hidden = !current;
  archiveButton.classList.toggle("active", Boolean(current?.archivedAt));
  archiveButton.title = current?.archivedAt ? "Archived. Click to bring it back to the list." : "Archive this session and its sub-sessions";
  terminalToggle.hidden = !current;
  shellToggle.hidden = !current;
  terminalToggle.disabled = running && !terminalOpen;
  terminalToggle.classList.toggle("active", Boolean(terminalPane));
  terminalToggle.title = terminalPane ? "Show the chat" : terminalOpen ? "Show the terminal" : `Open in ${appName()} (terminal)`;
  terminalView.hidden = !terminalPane;
  $("main").classList.toggle("in-terminal", Boolean(terminalPane));
  terminalLabel.textContent = current ? `${appName()} · ${accountLabel(current.accountId)} · ${shortPath(current.cwd)}` : "";
  const usageWait = running ? currentRow()?.usageWait : null;
  statusEl.textContent = !current || !running ? "" : usageWait ? "Waiting for usage" : approvals.length > 0 ? "Waiting for your approval" : compactingSince ? "Summarizing" : backgroundWait > 0 ? "Waiting on background tasks" : "Working";
  promptEl.disabled = !current || terminalOpen;
  renderPrompt();
  sendButton.disabled = !current;
  micButton.disabled = !current;
  attachButton.disabled = !current || terminalOpen;
  quickButton.disabled = !current || terminalOpen;
  accountSelect.disabled = !current || (running && !usageWait) || terminalOpen;
  modelSelect.disabled = !current;
  effortSelect.disabled = !current;
  accessSelect.disabled = !current;
  renderSelects();
  renderAskingReasons();
  renderWorking();
  renderUsageBanner();
  renderQueue();
  renderUnread();
  renderAccountChip();
  renderPanel();
}

function startRename(): void {
  if (!current) return;
  titleEl.hidden = true;
  titleInput.hidden = false;
  titleInput.value = current.title;
  titleInput.focus();
  titleInput.select();
}

async function finishRename(save: boolean): Promise<void> {
  if (titleInput.hidden) return;
  const name = titleInput.value.trim();
  titleInput.hidden = true;
  titleEl.hidden = false;
  if (save && current && name && name !== current.title) await patchSession({ title: name });
}

/** How many of the engine's events for the open session came before `current` was read. */
let currentAsOf = 0;

/** Takes a newer copy of the open session. One of another session, or one from before what the page has, is left out. */
function takeSession(session: Session, asOf: number): void {
  if (session.id !== current?.id || asOf < currentAsOf) return;
  current = session;
  currentAsOf = asOf;
}

async function changeSession(id: string, patch: Partial<Pick<Session, "title" | "model" | "effort" | "access">>): Promise<void> {
  const { eventCount, ...session } = await api<Session & Pick<SessionDetail, "eventCount">>(`/api/sessions/${id}`, "PATCH", patch);
  takeSession(session, eventCount);
}

async function patchSession(patch: Partial<Pick<Session, "title" | "model" | "effort">>): Promise<void> {
  if (!current) return;
  try {
    await changeSession(current.id, patch);
  } catch (error) {
    note(errorText(error));
  }
  renderControls();
}

/* Transcript */

const INLINE = /(`[^`\n]+`)|\*\*(.+?)\*\*|(^|[^\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>)\]]+)|~~([^~\n]+?)~~/g;
const GITHUB_LINK = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)\/?(?:[?#].*)?$/;

/**
 * Renders inline Markdown: code, bold and italics (which may hold links), links and bare URLs.
 * Inside a link's own label `links` is false, since a link cannot hold another.
 */
function inline(target: HTMLElement, text: string, links = true): void {
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, code, bold, before, italic, label, href, bare, struck] = match;
    target.append(text.slice(last, match.index));
    if (code) target.append(el("code", undefined, code.slice(1, -1)));
    else if (struck !== undefined) {
      const del = el("del");
      inline(del, struck, links);
      target.append(del);
    }
    else if (bold !== undefined) {
      const strong = el("strong");
      inline(strong, bold, links);
      target.append(strong);
    } else if (italic !== undefined) {
      const em = el("em");
      inline(em, italic, links);
      target.append(before ?? "", em);
    } else if (!links) target.append(whole);
    else if (href) target.append(linkNode(label ?? href, href));
    else if (bare) {
      const url = bare.replace(/[.,;:!?'"]+$/, "");
      target.append(linkNode(null, url), bare.slice(url.length));
    }
    last = match.index + whole.length;
  }
  target.append(text.slice(last));
}

/** GitHub pull requests and issues become chips, local paths open in VS Code, and web links open in the browser. */
function linkNode(label: string | null, href: string): HTMLElement {
  const github = GITHUB_LINK.exec(href);
  const link = el("a", github ? "gh-chip" : undefined);
  if (github) {
    const [, owner, repo, kind, number] = github;
    link.title = `${owner}/${repo}#${number}`;
    link.append(icon(kind === "pull" ? "pull" : "issue"));
    const text = el("span");
    inline(text, label && label !== href ? label : `${repo}#${number}`, false);
    link.append(text);
  } else if (label && label !== href) inline(link, label, false);
  else link.append(href);
  if (/^[a-z][\w+.-]*:\/\/|^(mailto|tel):/i.test(href)) {
    link.href = href;
    link.target = "_blank";
    link.rel = "noreferrer";
  } else {
    const { absolute, position } = resolvePath(href);
    link.href = vscodeHref(absolute, position);
    link.title = `Open ${href} here (⌘-click for VS Code)`;
    link.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      openFile(absolute);
    });
  }
  return link;
}

/** A path the agent wrote, made absolute against the session's folder, with any :line:column split off. */
function resolvePath(path: string): { absolute: string; position: string } {
  const [, file = path, position = ""] = /^(.*?)((?::\d+){0,2})$/.exec(path) ?? [];
  const home = app.home.replace(/\/$/, "");
  const absolute = file.startsWith("/")
    ? file
    : file.startsWith("~/")
      ? `${home}/${file.slice(2)}`
      : `${(current?.cwd ?? home).replace(/^~(?=\/|$)/, home).replace(/\/$/, "")}/${file.replace(/^\.\//, "")}`;
  return { absolute, position };
}

function vscodeHref(absolute: string, position = ""): string {
  return `vscode://file${encodeURI(absolute)}${position}`;
}

const CODE_HIGHLIGHT_MAX_CHARS = 200_000;

function copyButton(text: () => string, title: string, className: string): HTMLButtonElement {
  const button = iconButton("copy", title, className);
  button.addEventListener("click", () => {
    void navigator.clipboard.writeText(text()).then(() => {
      button.classList.add("copied");
      button.title = "Copied";
      setTimeout(() => {
        button.classList.remove("copied");
        button.title = title;
      }, 1200);
    });
  });
  return button;
}

const AUTO_DETECT_MAX_CHARS = 4000;

/** The languages highlight.js has not compiled for guessing yet. All of them together take it 40 ms or more, once. */
const uncompiled = hljs.listLanguages();
/** Code drawn plain because its language cannot be guessed yet. */
let uncoloured: { node: HTMLElement; code: string }[] = [];

/** Compiles languages for as long as `milliseconds` allows, then colours the code that waited for them. */
function colourWaiting(milliseconds: number): void {
  const first = uncoloured[0];
  if (!first) return;
  const until = performance.now() + milliseconds;
  while (uncompiled.length > 0 && performance.now() < until) hljs.highlight(first.code, { language: uncompiled.pop()!, ignoreIllegals: false });
  if (uncompiled.length > 0) return;
  for (const { node, code } of uncoloured) node.innerHTML = hljs.highlightAuto(code).value;
  uncoloured = [];
}

/** Colours the code that waits, in slices that each follow a painted frame. */
function colourSoon(): void {
  requestAnimationFrame(() =>
    setTimeout(() => {
      colourWaiting(SLICE_MS);
      if (uncoloured.length > 0) colourSoon();
    }),
  );
}

/**
 * A fenced code block, coloured for its language: the one the fence names, else a guess for blocks short
 * enough to guess quickly. The first guess comes after the code is on the screen, since it takes long. highlight.js
 * escapes the code in the markup it returns.
 */
function codeBlock(code: string, language: string): HTMLElement {
  const block = el("div", "codeblock");
  const pre = el("pre");
  const node = el("code", "hljs");
  const known = language && hljs.getLanguage(language) ? language : "";
  try {
    if (known) node.innerHTML = hljs.highlight(code, { language: known, ignoreIllegals: true }).value;
    else if (language || code.length > AUTO_DETECT_MAX_CHARS || !code.includes("\n")) node.textContent = code;
    else if (uncompiled.length === 0) node.innerHTML = hljs.highlightAuto(code).value;
    else {
      node.textContent = code;
      if (uncoloured.push({ node, code }) === 1) colourSoon();
    }
  } catch {
    node.textContent = code;
  }
  pre.append(node);
  if (language) block.append(el("div", "code-language", language));
  block.append(pre, copyButton(() => code, "Copy", "icon-button copy"));
  return block;
}

/** Renders the Markdown agents use most: code fences, headings, nested lists, tables, quotes, bold, italics, inline code and links. */
function renderRichText(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const parts = text.split(/```([^\n]*)\n?/);
  for (let index = 0; index < parts.length; index += 4) {
    renderBlocks(fragment, parts[index]!.split("\n"));
    const code = parts[index + 2];
    if (code !== undefined) fragment.append(codeBlock(code.replace(/\n$/, ""), parts[index + 1]!.trim().split(/\s+/)[0]!.toLowerCase()));
  }
  return fragment;
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .replace(/\\\|/g, "\u0000")
    .split("|")
    .map((cell) => cell.replace(/\u0000/g, "|").trim());
}

function tableNode(header: string, rule: string, rows: string[]): HTMLElement {
  const aligns = tableCells(rule).map((cell) => (/^:-+:$/.test(cell) ? "center" : /-:$/.test(cell) ? "right" : ""));
  const row = (line: string, tag: "th" | "td") => {
    const tr = el("tr");
    tableCells(line).forEach((cell, index) => {
      const node = el(tag);
      if (aligns[index]) node.style.textAlign = aligns[index]!;
      inline(node, cell);
      tr.append(node);
    });
    return tr;
  };
  const head = el("thead");
  head.append(row(header, "th"));
  const body = el("tbody");
  body.append(...rows.map((line) => row(line, "td")));
  const table = el("table");
  table.append(head, body);
  const wrap = el("div", "table-wrap");
  wrap.append(table);
  return wrap;
}

function renderBlocks(target: ParentNode, lines: string[]): void {
  let paragraph: string[] = [];
  let lists: { node: HTMLElement; indent: number }[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    const p = el("p");
    inline(p, paragraph.join("\n"));
    target.append(p);
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[index + 1] ?? "")) {
      flush();
      lists = [];
      let end = index + 2;
      while (end < lines.length && TABLE_ROW.test(lines[end]!)) end++;
      target.append(tableNode(line, lines[index + 1]!, lines.slice(index + 2, end)));
      index = end - 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      lists = [];
      let end = index;
      while (end < lines.length && /^\s*>/.test(lines[end]!)) end++;
      const quote = el("blockquote");
      renderBlocks(quote, lines.slice(index, end).map((quoted) => quoted.replace(/^\s*>\s?/, "")));
      target.append(quote);
      index = end - 1;
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item && !/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flush();
      const indent = item[1]!.length;
      const tag = /\d/.test(item[2]!) ? "ol" : "ul";
      while (lists.length > 0 && lists.at(-1)!.indent > indent) lists.pop();
      const top = lists.at(-1);
      if (!top || indent > top.indent || top.node.tagName.toLowerCase() !== tag) {
        if (top && indent <= top.indent) lists.pop();
        const list = el(tag);
        const holder = lists.at(-1)?.node.lastElementChild ?? lists.at(-1)?.node;
        (holder ?? target).append(list);
        lists.push({ node: list, indent });
      }
      const li = el("li");
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]!);
      if (task) {
        const box = el("input") as HTMLInputElement;
        box.type = "checkbox";
        box.checked = task[1] !== " ";
        box.disabled = true;
        li.className = "task";
        li.append(box);
        inline(li, task[2]!);
      } else inline(li, item[3]!);
      lists.at(-1)!.node.append(li);
      continue;
    }
    const lastItem = lists.at(-1)?.node.lastElementChild as HTMLElement | null | undefined;
    if (lastItem && /^\s+\S/.test(line)) {
      lastItem.append(el("br"));
      inline(lastItem, line.trim());
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      lists = [];
      const h = el(`h${Math.min(heading[1]!.length + 1, 5)}`);
      inline(h, heading[2]!);
      target.append(h);
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      lists = [];
      target.append(el("hr"));
    } else if (!line.trim()) {
      flush();
    } else {
      lists = [];
      paragraph.push(line);
    }
  }
  flush();
}

const sentMessages = new WeakMap<Element, Message>();
const LONG_MESSAGE_LINES = 12;
const LONG_MESSAGE_CHARS = 1200;
/** How far back Up has gone through the open session's sent messages; -1 while not recalling. */
let recallAt = -1;

/** Up in an empty box brings back the messages sent in this session, newest first; Down goes forward again. */
function recallKey(event: KeyboardEvent): boolean {
  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return false;
  const up = event.key === "ArrowUp";
  if (!up && event.key !== "ArrowDown") return false;
  if (recallAt === -1 && (!up || promptEl.value !== "")) return false;
  const caret = promptEl.selectionStart ?? 0;
  if (up ? promptEl.value.slice(0, caret).includes("\n") : promptEl.value.slice(caret).includes("\n")) return false;
  drawEarlier();
  const sent = [...transcript.querySelectorAll(".msg.user")].map((node) => sentMessages.get(node)?.text).filter((text): text is string => Boolean(text)).reverse();
  const next = recallAt + (up ? 1 : -1);
  if (next >= sent.length) return up;
  recallAt = next;
  promptEl.value = next === -1 ? "" : sent[next]!;
  const end = up ? 0 : promptEl.value.length;
  promptEl.setSelectionRange(end, end);
  growPrompt();
  renderControls();
  return true;
}

async function retryTurn(button: HTMLButtonElement): Promise<void> {
  if (!current) return;
  button.disabled = true;
  const { id } = current;
  try {
    await setToWork(id, "retry");
  } catch (error) {
    button.disabled = false;
    note(errorText(error));
  }
}

const retryButtons = transcript.getElementsByClassName("retry");

/** Only the newest message, while the session is idle, offers to retry a failed turn. */
function renderRetry(): void {
  if (retryButtons.length === 0) return;
  const newest = [...transcript.querySelectorAll<HTMLElement>(".msg[data-seq]")].at(-1);
  transcript.querySelectorAll<HTMLButtonElement>(".msg.error .retry").forEach((button) => {
    button.hidden = running || button.closest(".msg") !== newest;
    button.disabled = false;
  });
}

/** Who a note that did not come from the user is from, by how the engine opens it. */
function noteSource(text: string): string {
  if (text.startsWith("[From KerfL:") || text.startsWith(FINISH_LINE_NOTE)) return "From KerfL";
  if (text.startsWith(REVIEW_NOTE)) return "From the reviewer";
  return text.startsWith("[Your own wake-up") ? "Its own wake-up" : "From another session";
}

/** Folds a long message in its bubble, and returns the button that opens and folds it again. */
function foldToggle(bubble: HTMLElement): HTMLElement {
  bubble.classList.add("folded");
  const more = el("button", "link fold-toggle", "Show more");
  more.type = "button";
  more.addEventListener("click", () => {
    const folded = bubble.classList.toggle("folded");
    more.textContent = folded ? "Show more" : "Show less";
  });
  return more;
}

function messageNode(message: Message): HTMLElement {
  const node = el("div", `msg ${message.role}`);
  if (message.role === "assistant") node.append(renderRichText(message.text));
  else if (message.role === "note") node.append(el("div", "who", noteSource(message.text)), renderRichText(message.text));
  else if (message.error) {
    node.classList.add("error");
    const retry = el("button", "retry link");
    retry.type = "button";
    retry.append(icon("retry"), el("span", undefined, "Retry"));
    retry.addEventListener("click", () => void retryTurn(retry));
    node.append(icon("alert"), el("span", "grow", message.text), retry);
  } else if (message.role === "user") {
    sentMessages.set(node, message);
    const bubble = el("div", "bubble", message.text);
    if (message.attachments?.length) bubble.prepend(attachmentStrip(message.attachments));
    node.append(bubble);
    if (message.text.split("\n").length > LONG_MESSAGE_LINES || message.text.length > LONG_MESSAGE_CHARS) node.append(foldToggle(bubble));
  } else node.textContent = message.text;
  if (message.attachments?.length && message.role !== "user") node.prepend(attachmentStrip(message.attachments));
  node.dataset.seq = String(message.seq);
  const at = new Date(message.createdAt);
  if (message.role === "user") {
    const bar = el("div", "msg-actions");
    const time = el("span", "msg-time", at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    time.title = at.toLocaleString();
    bar.append(time, copyButton(() => message.text, "Copy message", "icon-button small"));
    node.append(bar);
    markUnread(node, message);
  } else if (message.role === "assistant" || message.role === "note") {
    const bar = el("div", "msg-actions");
    const time = el("span", "msg-time", at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    time.title = at.toLocaleString();
    bar.append(copyButton(() => message.text, "Copy reply", "icon-button small"), time);
    node.append(bar);
  } else node.title = at.toLocaleString();
  return node;
}

/** How long a message has to wait before the page says so: the agent often reads one at once. */
const WAITING_SIGN_AFTER_MS = 700;

/** Says below a message of the user's that the agent has not read it yet, when it will, and what can be done instead. */
function markUnread(node: HTMLElement, message: Message): void {
  const shown = node.querySelector<HTMLElement>(".waiting-sign");
  if (!running || !unread.includes(message.seq)) return shown?.remove();
  const early = message.createdAt + WAITING_SIGN_AFTER_MS - Date.now();
  if (early > 0) {
    setTimeout(renderUnread, early);
    return;
  }
  const usageWait = Boolean(currentRow()?.usageWait);
  const until = usageWait
    ? "once there is usage again"
    : compactingSince
      ? "once the conversation is summarized"
      : approvals.length > 0
        ? "once you have answered what it asks below"
        : "when its current step ends";
  const state = [until, message.seq].join();
  if (shown?.dataset.state === state) return;
  const sign = el("div", "waiting-sign");
  sign.dataset.state = state;
  const offers = el("span", "offers");
  sign.append(icon("clock"), el("span", undefined, `Waiting. The agent reads this ${until}.`), offers);
  const offer = (words: string, title: string, act: () => Promise<void>) => {
    const button = el("button", "link", words);
    button.type = "button";
    button.title = title;
    button.addEventListener("click", () => {
      sign.querySelectorAll("button").forEach((other) => (other.disabled = true));
      void act();
    });
    offers.append(button);
  };
  if (!usageWait && !compactingSince) {
    offer("Stop the step and read it now", "Cuts off what the agent is doing, such as a command that runs, and has it read this next.", () => readNow(message, sign));
  }
  if (!usageWait && !message.attachments?.length && isQuestion(message.text)) {
    offer("Ask it as a quick question", `${QUICK_QUESTION_IS} The agent does not get this message then.`, () => askInstead(message));
  }
  if (shown) shown.replaceWith(sign);
  else node.querySelector(".msg-actions")!.before(sign);
  followIfPinned();
}

/** Marks the messages that wait, and takes the sign off those that were read. */
function renderUnread(): void {
  for (const node of transcript.querySelectorAll<HTMLElement>(".msg.user")) {
    const message = sentMessages.get(node);
    if (message && (unread.includes(message.seq) || node.querySelector(".waiting-sign"))) markUnread(node, message);
  }
}

async function readNow(message: Message, sign: HTMLElement): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/unread/${message.seq}`, "POST");
  } catch (error) {
    sign.querySelectorAll("button").forEach((button) => (button.disabled = false));
    note(errorText(error));
  }
}

/** Asks a message that waits as a quick question instead. When the agent has just read it, it answers it as well. */
async function askInstead(message: Message): Promise<void> {
  if (!current) return;
  const { id } = current;
  await api(`/api/sessions/${id}/unread/${message.seq}`, "DELETE").catch(() => {});
  if (current?.id === id) await askOnTheSide(message.text);
}

/** A path as the user would say it: relative to the session's folder when inside it, else from the home folder. */
function shortPath(path: string): string {
  const cwd = current?.cwd;
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path.replace(/^\/Users\/[^/]+\//, "~/");
}

/** How a tool call reads in a sentence, as the Claude app words it: a verb, then what it acted on. */
function stepWords(name: string, summary: string, title: string | null): { verb: string; object?: string; code?: boolean } {
  if (name === "Bash") return title ? { verb: title } : { verb: "Ran", object: summary, code: true };
  if (name === "Read") return { verb: "Read", object: shortPath(summary), code: true };
  if (name === "Edit" || name === "MultiEdit" || name === "NotebookEdit") return { verb: "Edited", object: shortPath(summary), code: true };
  if (name === "Write") return { verb: "Wrote", object: shortPath(summary), code: true };
  if (name === "Grep") return { verb: "Searched for", object: summary, code: true };
  if (name === "Glob") return { verb: "Listed", object: summary, code: true };
  if (name === "WebFetch") return { verb: "Fetched", object: summary };
  if (name === "WebSearch") return { verb: "Searched the web for", object: summary };
  if (name === "TodoWrite") return { verb: "Updated the to-do list" };
  if (name === "AskUserQuestion") return { verb: "Asked", object: summary };
  if (name === "ExitPlanMode") return { verb: "Presented a plan" };
  if (name === "Skill") return { verb: "Used the skill", object: summary, code: true };
  if (name === "ToolSearch") return { verb: "Loaded tools" };
  if (name === "BashOutput" || name === "TaskOutput") return { verb: "Checked on a background command" };
  if (name === "KillShell" || name === "KillBash" || name === "TaskStop") return { verb: "Stopped a background task" };
  if (name === "LS") return { verb: "Listed", object: shortPath(summary), code: true };
  const mcp = mcpTool(name);
  if (mcp) return { verb: `${mcp.action} (${mcp.server})`, object: summary };
  return { verb: name, object: summary };
}

/** An MCP tool's server and action in words: "mcp__claude_ai_Vercel__list_teams" is Vercel, "list teams". */
function mcpTool(name: string): { server: string; action: string } | null {
  const parts = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!parts) return null;
  const server = parts[1]!.replace(/^claude_ai_/, "").replace(/^plugin_[^_]+_/, "").replace(/_/g, " ");
  return { server: server.charAt(0).toUpperCase() + server.slice(1), action: parts[2]!.replace(/_/g, " ") };
}

/** A tool's name as an approval card shows it. */
function toolTitle(name: string): string {
  const mcp = mcpTool(name);
  return mcp ? `${mcp.server}: ${mcp.action}` : name;
}

const ASKING_MODES: Partial<Record<Session["access"], string>> = { ask: "Ask first", edit: "Edit freely" };

function changeView(change: string): { view: HTMLElement; added: number; removed: number } {
  const view = el("div", "diff");
  let added = 0;
  let removed = 0;
  for (const line of change.split("\n")) {
    const sign = line[0];
    if (sign === "+") added++;
    if (sign === "-") removed++;
    view.append(el("div", sign === "+" ? "add" : sign === "-" ? "del" : "same", line.slice(1) || " "));
  }
  return { view, added, removed };
}

function toolNode(name: string, summary: string, title: string | null = null, change: string | null = null): HTMLDetailsElement {
  if (SUBAGENT_TOOLS.has(name)) return agentNode(summary);
  const node = el("details", "tool");
  node.dataset.tool = name;
  const head = el("summary");
  const words = stepWords(name, summary, title);
  node.dataset.label = words.object ? `${words.verb} ${words.object}` : words.verb;
  head.append(el("b", undefined, words.verb));
  if (words.object) head.append(" ", words.code ? el("code", undefined, words.object) : words.object);
  const body: HTMLElement[] = [];
  if (name === "Bash" && title) body.push(el("pre", "command", summary));
  if (change) {
    const { view, added, removed } = changeView(change);
    const counts = el("span", "counts");
    if (added) counts.append(el("span", "plus", `+${added}`));
    if (removed) counts.append(el("span", "minus", `−${removed}`));
    head.append(counts);
    body.push(view);
    node.classList.add("has-change");
  }
  for (const path of previewablePaths(name, summary)) {
    const open = el("button", "open-file", "Open");
    open.type = "button";
    open.title = `Show ${path} in the side panel`;
    open.addEventListener("click", (event) => {
      event.preventDefault();
      openFile(path);
    });
    head.append(open);
  }
  node.append(head, ...body, el("pre", "result"));
  return node;
}

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PREVIEWABLE = /(?:^|[\s,])([^\s,]+\.(?:html?|md|markdown|png|jpe?g|gif|webp|svg|pdf))(?=$|[\s,])/gi;

/** The previewable files a file-writing tool call names, as absolute paths. */
function previewablePaths(name: string, summary: string): string[] {
  if (!FILE_TOOLS.has(name)) return [];
  const paths = [...summary.matchAll(PREVIEWABLE)].map((match) => match[1]!);
  return paths.map((path) => (path.startsWith("/") ? path : `${current?.cwd ?? ""}/${path.replace(/^\.\//, "")}`));
}

function noteMadeFiles(name: string, summary: string): void {
  for (const path of previewablePaths(name, summary)) {
    madeFiles = [path, ...madeFiles.filter((known) => known !== path)];
  }
}

function noteSentFiles(item: SessionItem): void {
  if (item.kind !== "files") return;
  for (const { path } of item.files) madeFiles = [path, ...madeFiles.filter((known) => known !== path)];
}

function fileUrl(sessionId: string, path: string): string {
  return `/api/sessions/${sessionId}/files${path.split("/").map(encodeURIComponent).join("/")}`;
}

const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav"]);

/** Shows a file from the session in a tab of the side panel: pages, Markdown, images, PDFs and media as themselves, other text as coloured code. */
function openFile(path: string): void {
  if (!current) return;
  const sessionId = current.id;
  const name = path.split("/").at(-1) ?? path;
  const body = el("div", "panel-doc file-view");
  const head = el("div", "file-head");
  const reload = el("button", "link", "Reload");
  reload.type = "button";
  const editor = el("a", "link", "VS Code") as HTMLAnchorElement;
  editor.href = vscodeHref(path);
  editor.title = "Open in VS Code";
  const where = el("span", "path", shortPath(path));
  where.title = path;
  head.append(where, editor, reload);
  const view = el("div", "file-body");
  body.append(head, view);
  const show = () => {
    const removed = current?.id === sessionId ? folderRemoved(path) : null;
    if (removed) return view.replaceChildren(el("p", "panel-empty", removed));
    const url = `${fileUrl(sessionId, path)}?t=${Date.now()}`;
    const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
    if (extension === "md" || extension === "markdown") {
      view.textContent = "Loading…";
      void fetch(url)
        .then(async (response) => {
          if (!response.ok) throw new Error((await response.json()).error ?? "Could not open the file.");
          view.replaceChildren(renderRichText(await response.text()));
        })
        .catch((error) => (view.textContent = errorText(error)));
    } else if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(extension)) {
      const image = el("img");
      image.src = url;
      image.alt = name;
      view.replaceChildren(image);
    } else if (VIDEO_EXTENSIONS.has(extension) || AUDIO_EXTENSIONS.has(extension)) {
      const player = el(VIDEO_EXTENSIONS.has(extension) ? "video" : "audio") as HTMLMediaElement;
      player.controls = true;
      player.preload = "metadata";
      player.src = url;
      player.addEventListener("error", () => (view.textContent = "KerfL could not play this file. It may be too large, or in a format the window cannot play."));
      view.replaceChildren(player);
    } else if (!["html", "htm", "pdf"].includes(extension)) {
      view.textContent = "Loading…";
      void fetch(url)
        .then(async (response) => {
          if (!response.ok) throw new Error((await response.json()).error ?? "Could not open the file.");
          const text = await response.text();
          const language = hljs.getLanguage(extension)?.name?.toLowerCase().split(/[ ,]/)[0] ?? "";
          view.replaceChildren(codeBlock(text, text.length <= CODE_HIGHLIGHT_MAX_CHARS ? language : "plaintext"));
        })
        .catch((error) => (view.textContent = errorText(error)));
    } else {
      const frame = el("iframe");
      if (extension !== "pdf") frame.setAttribute("sandbox", "allow-scripts");
      frame.src = url;
      frame.title = name;
      view.replaceChildren(frame);
    }
  };
  reload.addEventListener("click", show);
  show();
  openPanelTab({ id: `file:${path}`, title: name, body });
}

function filesSection(): HTMLElement | null {
  if (madeFiles.length === 0) return null;
  return panelSection(
    "Files",
    ...madeFiles.slice(0, 8).map((path) => {
      const row = el("button", "panel-row");
      row.type = "button";
      row.title = path;
      row.append(icon("file"), el("span", "grow", path.split("/").at(-1) ?? path));
      row.addEventListener("click", () => openFile(path));
      return row;
    }),
  );
}

/** A subagent's card: its steps and words go inside, its final report at the bottom. */
function agentNode(summary: string): HTMLDetailsElement {
  const node = el("details", "tool agent running");
  node.dataset.tool = "Task";
  const head = el("summary");
  head.append(icon("agent"), el("b", undefined, "Subagent"), el("span", "agent-title", summary), el("span", "agent-status"));
  node.append(head, el("div", "steps"), el("pre", "result"));
  refreshAgent(node);
  return node;
}

function refreshAgent(card: HTMLElement): void {
  const steps = card.querySelectorAll(":scope > .steps .tool:not(.tool-group)").length;
  const state = card.classList.contains("running")
    ? "Working"
    : card.classList.contains("failed")
      ? "Failed"
      : card.classList.contains("unfinished")
        ? "Unfinished"
        : "Done";
  card.querySelector(":scope > summary > .agent-status")!.textContent = steps > 0 ? `${state} · ${steps} step${steps === 1 ? "" : "s"}` : state;
}

const STEP_KINDS: [RegExp, string, string][] = [
  [/^Bash$/, "ran", "command"],
  [/^Read$/, "read", "file"],
  [/^(Edit|MultiEdit|Write|NotebookEdit)$/, "edited", "file"],
  [/^(Grep|Glob|ToolSearch|LS)$/, "searched", "time"],
  [/^(WebSearch|WebFetch)$/, "searched the web", "time"],
];

/** "Ran 3 commands, read 2 files": what a run of tool calls did, in the order the kinds first appear. */
function groupSummary(rows: HTMLElement[]): string {
  const counts = new Map<string, [string, number]>();
  for (const row of rows) {
    const kind = STEP_KINDS.find(([pattern]) => pattern.test(row.dataset.tool ?? ""));
    const key = kind ? `${kind[1]}|${kind[2]}` : "used|other tool";
    const [, count] = counts.get(key) ?? [key, 0];
    counts.set(key, [key, count + 1]);
  }
  return [...counts.values()]
    .map(([key, count]) => {
      const [verb, noun] = key.split("|") as [string, string];
      return `${verb} ${count} ${noun}${count === 1 ? "" : "s"}`;
    })
    .join(", ");
}

function toolGroup(): HTMLDetailsElement {
  const group = el("details", "tool tool-group");
  const head = el("summary");
  head.append(el("b"), el("span", "latest"));
  group.append(head, el("div", "steps"));
  return group;
}

const staleGroups = new Set<HTMLElement>();
let groupsFrame = 0;

/** Has a group's summary written anew before the next frame, once however many of its steps change until then. */
function refreshGroup(group: HTMLElement): void {
  staleGroups.add(group);
  groupsFrame ||= requestAnimationFrame(summarizeGroups);
}

function summarizeGroups(): void {
  cancelAnimationFrame(groupsFrame);
  groupsFrame = 0;
  staleGroups.forEach(summarizeGroup);
  staleGroups.clear();
}

function summarizeGroup(group: HTMLElement): void {
  const rows = [...group.querySelectorAll<HTMLElement>(":scope > .steps > .tool")];
  const failed = rows.filter((row) => row.classList.contains("failed")).length;
  group.querySelector(":scope > summary > b")!.textContent = capital(groupSummary(rows)) + (failed > 0 ? ` · ${failed} failed` : "");
  const latest = rows.at(-1)?.dataset.label ?? "";
  group.querySelector(":scope > summary > .latest")!.textContent = latest ? ` · ${latest}` : "";
}

function setToolResult(node: HTMLElement, ok: boolean | null, result: string | null): void {
  node.classList.remove("running");
  if (ok === false) node.classList.add("failed");
  if (ok === null) node.classList.add("unfinished");
  node.querySelector(":scope > pre.result")!.textContent = result || (ok === null ? "No result was recorded." : "(no output)");
  if (node.classList.contains("agent")) refreshAgent(node);
  const group = node.parentElement?.closest<HTMLElement>(".tool-group");
  if (group) refreshGroup(group);
}

/** The last element of `container`, not counting the working line. */
function tailOf(container: HTMLElement): HTMLElement | null {
  return (container === transcript && workingEl.isConnected ? workingEl.previousElementSibling : container.lastElementChild) as HTMLElement | null;
}

function placeIn(container: HTMLElement, node: HTMLElement): void {
  if (container === transcript) addNode(node);
  else {
    container.append(node);
    followIfPinned();
  }
}

/** Adds a tool row to `container`, folding it into one collapsed group with the tool rows right before it. */
function appendTool(container: HTMLElement, row: HTMLElement): void {
  const tail = tailOf(container);
  if (tail && !row.classList.contains("agent") && tail.matches(".tool:not(.agent)")) {
    let group = tail;
    if (!tail.classList.contains("tool-group")) {
      group = toolGroup();
      tail.replaceWith(group);
      group.querySelector(":scope > .steps")!.append(tail);
    }
    group.querySelector(":scope > .steps")!.append(row);
    refreshGroup(group);
    followIfPinned();
  } else placeIn(container, row);
  const card = container.closest<HTMLElement>(".agent");
  if (card) refreshAgent(card);
}

/** Where a subagent's events go: inside its card, or the transcript when the card is not on screen. */
function containerFor(parent: string | undefined): HTMLElement {
  return (parent && toolRows.get(parent)?.querySelector<HTMLElement>(":scope > .steps")) || transcript;
}

let pinned = true;

let followFrame = 0;

/** Keeps the newest output in view, unless the user has scrolled up to read. Measured once per frame, however much was added. */
function followIfPinned(): void {
  followFrame ||= requestAnimationFrame(followNow);
}

/** For what is drawn in a frame of its own, which must be followed in that same frame. */
function followNow(): void {
  cancelAnimationFrame(followFrame);
  followFrame = 0;
  summarizeGroups();
  growReserve();
  if (pinned) scroller.scrollTop = scroller.scrollHeight;
}

function toBottom(): void {
  pinned = true;
  scroller.scrollTop = scroller.scrollHeight;
  jumpButton.hidden = true;
}

/** The part of the open conversation that is older than what the transcript shows, not drawn yet; null when all of it is drawn. */
let earlier: Conversation | null = null;
/** How long one slice may build older messages for, in ms. Laying them out takes about as long again. */
const SLICE_MS = 4;

/** A run of stored steps as one row: the step itself, or a group when there are more. */
function stepsNode(steps: ToolCall[], inside: Conversation["inside"]): HTMLElement {
  const rows = steps.map((call) => {
    const row = toolNode(call.name, call.summary, call.title, call.change);
    const taken = call.callId ? inside.get(call.callId) : undefined;
    if (taken) row.querySelector(":scope > .steps")?.append(...stepRuns(taken).map((run) => stepsNode(run, inside)));
    setToolResult(row, call.ok, call.result);
    return row;
  });
  if (rows.length === 1) return rows[0]!;
  const group = toolGroup();
  group.querySelector(":scope > .steps")!.append(...rows);
  summarizeGroup(group);
  return group;
}

function blockNode(block: Block, inside: Conversation["inside"]): HTMLElement | null {
  if ("message" in block) return messageNode(block.message);
  return "item" in block ? itemNode(block.item) : stepsNode(block.steps, inside);
}

/** Builds what is older than the transcript's first message, the newest of it first, for as long as `milliseconds` allows. */
function earlierNodes(milliseconds: number): HTMLElement[] {
  if (!earlier) return [];
  const { blocks, inside } = earlier;
  const until = performance.now() + milliseconds;
  const nodes: HTMLElement[] = [];
  while (blocks.length > 0 && (nodes.length === 0 || performance.now() < until)) {
    const node = blockNode(blocks.pop()!, inside);
    if (node) nodes.push(node);
  }
  if (blocks.length === 0) earlier = null;
  return nodes.reverse();
}

/**
 * While not everything is drawn, the transcript is kept `height` tall, more than the `content` in it needs. The content
 * sits at its end, and the room above stands in for the rest. Nothing moves in it, so the browser must not hold the view
 * by itself.
 */
let reserved: { height: number; content: number } | null = null;

function reserve(height: number | null): void {
  reserved = height === null ? null : { height, content: contentHeight() };
  transcript.style.minHeight = height === null ? "" : `${height}px`;
  scroller.style.setProperty("overflow-anchor", height === null ? "" : "none");
}

function contentHeight(): number {
  return transcript.lastElementChild!.getBoundingClientRect().bottom - transcript.firstElementChild!.getBoundingClientRect().top;
}

/** Adds what came in at the end to the room kept, so that it does not push what is above it up. */
function growReserve(): void {
  if (reserved) reserve(reserved.height + contentHeight() - reserved.content);
}

function scrollToTop(top: number): void {
  scroller.scrollTop = top;
  lastScrollTop = scroller.scrollTop;
}

/** How much room a block takes, next to other blocks. */
function roughSize(block: Block): number {
  return "message" in block ? 300 + Math.min(block.message.text.length, block.message.role === "user" ? LONG_MESSAGE_CHARS : Number.POSITIVE_INFINITY) : 150;
}

/** Keeps room for what is not drawn yet, judged by the height of the `drawn` blocks and rather too much. */
function reserveEarlier(drawn: Block[]): void {
  if (!earlier) return;
  const size = (blocks: Block[]) => blocks.reduce((total, block) => total + roughSize(block), 0);
  const { offsetHeight } = transcript;
  reserve(Math.round(offsetHeight + (1.5 * offsetHeight * size(earlier.blocks)) / size(drawn)));
}

/**
 * Draws more of the older messages into the room kept for them, so nothing the user sees moves and the scroll position is
 * not written: WebKit scrolls on a thread of its own, and a written position undoes what the user scrolls meanwhile.
 * Without `milliseconds` it draws all of them and gives up the room left, for whatever needs the whole conversation.
 */
function drawEarlier(milliseconds?: number): void {
  if (earlier) {
    growReserve();
    const { scrollTop, scrollHeight } = scroller;
    transcript.prepend(...earlierNodes(milliseconds ?? Number.POSITIVE_INFINITY));
    renderRetry();
    const beyond = scroller.scrollHeight - scrollHeight;
    if (beyond > 0) scrollToTop(scrollTop + beyond);
    if (reserved) reserved.content = contentHeight();
  }
  if (milliseconds === undefined) endReserve();
}

/** Gives up the room left once everything is drawn, holding the view where it is. */
function endReserve(): void {
  if (!reserved) return;
  const { scrollTop, scrollHeight } = scroller;
  reserve(null);
  scrollToTop(scrollTop - (scrollHeight - scroller.scrollHeight));
}

const SCROLL_REST_MS = 200;

/** Draws the rest of a conversation a slice at a time, each after a frame is painted, for as long as it stays open. */
function drawRest(opening: number): void {
  requestAnimationFrame(() =>
    setTimeout(() => {
      if (opening !== openCount || (!earlier && !reserved)) return;
      if (earlier) drawEarlier(SLICE_MS);
      else if (Date.now() - scrollInputAt > SCROLL_REST_MS) endReserve();
      drawRest(opening);
    }),
  );
}

/** Keeps a screen of drawn messages above what the user sees, however fast they scroll up. */
function drawAhead(): void {
  const view = scroller.getBoundingClientRect();
  const top = () => transcript.firstElementChild!.getBoundingClientRect().top - view.top;
  while (earlier && top() > -view.height) drawEarlier(SLICE_MS);
  if (!earlier && top() > 0) endReserve();
}

/** Adds a node at the end of the transcript, above the working line while a turn is running. */
function addNode(node: HTMLElement): void {
  if (workingEl.isConnected) transcript.insertBefore(node, workingEl);
  else transcript.append(node);
  if (node.dataset.seq) renderRetry();
  followIfPinned();
}

function note(text: string): void {
  addNode(el("div", "msg system", text));
}

/** Something for a session's conversation. It `lasts` when it still holds after the user did something else there that went out. */
interface LateNote {
  text: string;
  lasts: boolean;
}

/** What sessions have to say that were not in view when it came up, shown when they are next. */
const notesForLater = new Map<string, LateNote[]>();

/** Shows in the open session's conversation what it has to say from before, unless the report covers it. */
function showNotesForLater(): void {
  if (!current || !reportView.hidden) return;
  const notes = notesForLater.get(current.id) ?? [];
  notesForLater.delete(current.id);
  notes.forEach(({ text }) => note(text));
}

/**
 * Says what went wrong with something the user did in a session: in its conversation, once that is in view. When it is not,
 * the user hears it where they are too, in the report or in another conversation, `named` for that session. In the report
 * it stays until they act there again or put it away. Once something they do in that session goes out, its conversation is
 * not told any more, unless the problem `lasts`.
 */
function tellProblem(sessionId: string, problem: string, named = (title: string) => `“${title}”: ${problem}`, lasts = false): void {
  if (reportView.hidden && current?.id === sessionId) return note(problem);
  notesForLater.set(sessionId, [...(notesForLater.get(sessionId) ?? []), { text: problem, lasts }]);
  const title = app.sessions.find((session) => session.id === sessionId)?.title;
  const words = title ? named(title) : problem;
  if (reportView.hidden) return note(words);
  const close = iconButton("close", "Dismiss");
  close.addEventListener("click", () => (reportProblem.hidden = true));
  reportProblem.replaceChildren(icon("alert"), el("span", "words", words), close);
  reportProblem.hidden = false;
}

const SUMMARY_TAKES = "This often takes a minute or more.";

/** Whether what the user sent last is `/compact`, so that no answer is to come after the summary. */
const askedToCompact = () => /^\/compact\b/.test(sentMessages.get([...transcript.querySelectorAll(".msg.user")].at(-1)!)?.text ?? "");
const summarizingWords = () => (askedToCompact() ? "Summarizing the conversation" : "Summarizing the conversation first, because it got long");

function renderWorking(): void {
  if (!running || currentRow()?.usageWait) {
    workingEl.remove();
    clearInterval(workingTimer);
    workingTimer = undefined;
    workingSince = 0;
    return;
  }
  if (!workingSince) workingSince = Date.now();
  const summarizing = compactingSince > 0 && approvals.length === 0;
  const seconds = Math.max(0, Math.floor((Date.now() - (summarizing ? compactingSince : workingSince)) / 1000));
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const dots = el("span", "dots");
  dots.append(el("i"), el("i"), el("i"));
  const waiting = backgroundWait === 1 ? "Waiting on a background task" : `Waiting on ${backgroundWait} background tasks`;
  const doing = approvals.length > 0 ? "Waiting for your approval" : summarizing ? summarizingWords() : backgroundWait > 0 ? waiting : thinking ? "Thinking" : "Working";
  const words = el("span", undefined, `${doing} · ${elapsed}`);
  if (summarizing) words.append(el("span", "after", askedToCompact() ? SUMMARY_TAKES : `${SUMMARY_TAKES} The answer comes after it.`));
  workingEl.replaceChildren(dots, words);
  if (!workingEl.isConnected) transcript.append(workingEl);
  workingTimer ??= setInterval(renderWorking, 1000);
}

/* Approvals and notices */

/** Claude's AskUserQuestion as a card: a button per option, a box for another answer, sent once all are answered. */
function questionCard(request: ApprovalRequest, questions: AgentQuestion[]): HTMLElement {
  const card = el("div", "approval asking");
  const chosen = new Map<string, Set<string>>();
  const other = new Map<string, string>();
  const send = el("button", "button primary", questions.length > 1 ? "Send answers" : "Send");
  send.type = "button";
  const answers = () =>
    Object.fromEntries(
      questions.map((question) => [question.question, [...(chosen.get(question.question) ?? []), other.get(question.question)?.trim() ?? ""].filter(Boolean).join(", ")]),
    );
  const refresh = () => {
    send.disabled = Object.values(answers()).some((answer) => !answer);
  };
  for (const question of questions) {
    const block = el("div", "question");
    const title = el("p");
    if (question.header) title.append(el("span", "chip", question.header));
    title.append(question.question);
    const options = el("div", "options");
    const picked = new Set<string>();
    chosen.set(question.question, picked);
    for (const option of question.options) {
      const button = el("button", "option");
      button.type = "button";
      button.append(el("strong", undefined, option.label));
      if (option.description) button.append(el("span", undefined, option.description));
      button.addEventListener("click", () => {
        if (!question.multiSelect) {
          picked.clear();
          options.querySelectorAll(".option").forEach((node) => node.classList.remove("picked"));
        }
        if (picked.has(option.label)) picked.delete(option.label);
        else picked.add(option.label);
        button.classList.toggle("picked", picked.has(option.label));
        refresh();
        if (questions.length === 1 && !question.multiSelect && !other.get(question.question)) void answerApproval(request, "allow", { answers: answers() });
      });
      options.append(button);
    }
    const own = el("input", "other") as HTMLInputElement;
    own.placeholder = question.multiSelect ? "Something else (added to your picks)" : "Something else";
    own.addEventListener("input", () => {
      other.set(question.question, own.value);
      if (own.value.trim() && !question.multiSelect) {
        picked.clear();
        options.querySelectorAll(".option").forEach((node) => node.classList.remove("picked"));
      }
      refresh();
    });
    own.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !send.disabled) send.click();
    });
    block.append(title, options, own);
    card.append(block);
  }
  send.addEventListener("click", () => void answerApproval(request, "allow", { answers: answers() }));
  const skip = el("button", "button", "Skip");
  skip.type = "button";
  skip.addEventListener("click", () => void answerApproval(request, "deny"));
  const choices = el("div", "choices");
  choices.append(send, skip);
  card.append(choices);
  refresh();
  return card;
}

/** Claude's plan from plan mode, to approve or send back with what to change. */
function planCard(request: ApprovalRequest, plan: string): HTMLElement {
  const card = el("div", "approval planning");
  const body = el("div", "plan");
  body.append(renderRichText(plan));
  const feedback = el("input", "other") as HTMLInputElement;
  feedback.placeholder = "What to change (optional)";
  const approve = el("button", "button primary", "Approve plan");
  approve.type = "button";
  approve.addEventListener("click", () => void answerApproval(request, "allow"));
  const keep = el("button", "button", "Keep planning");
  keep.type = "button";
  keep.addEventListener("click", () => void answerApproval(request, "deny", { message: feedback.value }));
  feedback.addEventListener("keydown", (event) => {
    if (event.key === "Enter") keep.click();
  });
  const choices = el("div", "choices");
  choices.append(approve, keep);
  card.append(el("p", undefined, "Claude's plan"), body, feedback, choices);
  return card;
}

/** What waits for the user's answer, as a card that gives it: a question, a plan, or a step to allow. */
function approvalCard(request: ApprovalRequest): HTMLElement {
  if (request.questions) return questionCard(request, request.questions);
  if (request.plan !== undefined) return planCard(request, request.plan);
  const card = el("div", "approval");
  const question = el("p");
  question.append("Allow ", el("b", undefined, toolTitle(request.tool)), "?");
  const choices = el("div", "choices");
  const choice = (label: string, decision: ApprovalDecision, className: string) => {
    const button = el("button", className, label);
    button.type = "button";
    button.addEventListener("click", () => void answerApproval(request, decision));
    choices.append(button);
  };
  choice(request.allowLabel ?? "Allow", "allow", "button primary");
  if (request.canAlwaysAllow) choice(request.alwaysLabel ?? `Always allow ${toolTitle(request.tool)} here`, "allow_always", "button");
  choice("Deny", "deny", "button");
  // KerfL writes its own questions so that every line counts, and one that is scrolled out of sight could go unseen.
  card.append(question, el("pre", request.allowLabel ? "whole" : undefined, request.detail), choices);
  return card;
}

function renderApprovals(): void {
  renderTodos();
  approvalsEl.hidden = approvals.length === 0;
  approvalsEl.replaceChildren(
    ...approvals.map((request) => {
      const card = approvalCard(request);
      card.dataset.approval = request.id;
      return card;
    }),
  );
  renderControls();
}

/**
 * Says on each step that waits for a yes why the session asks at all, by the level it is on now. Only that line is drawn
 * again when the level or the account changes, so that an answer being typed on a card beside it stays.
 */
function renderAskingReasons(): void {
  for (const request of approvals) {
    const card = approvalsEl.querySelector<HTMLElement>(`[data-approval="${request.id}"]`);
    if (!card || request.questions || request.plan !== undefined || request.allowLabel) continue;
    const shown = card.querySelector(".approval-why");
    const reason = askingReason();
    if (reason && shown?.isEqualNode(reason)) continue;
    shown?.remove();
    if (reason) card.append(reason);
  }
}

/** The line that says which level has the open session ask, with a way to Auto where its account has that; null on any other level. */
function askingReason(): HTMLElement | null {
  const mode = current ? ASKING_MODES[current.access] : undefined;
  if (!mode) return null;
  const why = el("p", "approval-why", `This session is in ${mode} mode, so it asks before steps like this. `);
  if (account(current!.accountId)?.hasAuto === false) return why;
  const useAuto = el("button", "link-button", "Use Auto mode");
  useAuto.type = "button";
  useAuto.title = "Let safe steps run without asking, from now on in this session. Auto still asks before production changes or spending money.";
  useAuto.addEventListener("click", () => pickAccess("auto"));
  why.append(useAuto);
  return why;
}

async function answerApproval(request: ApprovalRequest, decision: ApprovalDecision, extra: { answers?: Record<string, string>; message?: string } = {}): Promise<void> {
  try {
    await setToWork(request.sessionId, `approvals/${request.id}`, { decision, ...extra });
  } catch (error) {
    tellProblem(request.sessionId, errorText(error));
  }
  if (!reportView.hidden) void readReport();
}

function showSwitchBanner(detail: string, options: AccountStatus[]): void {
  const choices = el("div", "choices");
  if (options.length === 0) choices.append(el("span", "subtle", "No other model is set up yet."));
  for (const option of options) {
    const button = el("button", "button primary", `Continue on ${option.label}`);
    button.type = "button";
    button.addEventListener("click", () => void switchAccount(option, true));
    choices.append(button);
  }
  banner.replaceChildren(el("p", undefined, detail), choices);
  banner.hidden = false;
}

/** Says above the message box when a session out of usage carries on, or warns that its account is close to, or past, a limit. */
function renderUsageBanner(): void {
  const waiting = running ? usageWaitText(currentRow()) : null;
  if (waiting) {
    const pooled = account(current?.accountId)?.inPool;
    const others = app.accounts.filter(
      (other) => other.id !== current?.accountId && (other.vendor !== current?.vendor || !other.inPool || !pooled) && other.availability === "ok" && app.vendors.includes(other.vendor),
    );
    const choices = others.map((other) => {
      const button = el("button", "link-button", `Continue now on ${other.label}`);
      button.type = "button";
      button.addEventListener("click", () => void switchAccount(other, true));
      return button;
    });
    usageBanner.replaceChildren(icon("clock"), el("span", "usage-text", waiting), ...choices);
    usageBanner.hidden = false;
    return;
  }
  const status = account(current?.accountId);
  const used = status?.usage?.utilization ?? null;
  const limited = status?.availability === "limited";
  const key = status ? `${status.id}:${status.usage?.window}:${status.usage?.resetsAt}:${limited}` : "";
  if (!status || dismissedUsage.has(key) || !(limited || (used !== null && used >= USAGE_WARNING))) {
    usageBanner.hidden = true;
    return;
  }
  const headline = limited
    ? `${status.label} is out of usage`
    : `${Math.round(used! * 100)}% of your ${windowName(status.usage!.window)} limit used`;
  const resets = limited ? status.limitedUntil : status.usage?.resetsAt ? status.usage.resetsAt * 1000 : null;
  const close = iconButton("close", "Dismiss");
  close.addEventListener("click", () => {
    dismissedUsage.add(key);
    renderUsageBanner();
  });
  const detail = [limited ? null : status.label, resets ? `Resets ${when(resets)}` : null].filter(Boolean).join(" · ");
  const text = el("span", "usage-text");
  text.append(el("strong", undefined, headline), detail ? ` ${detail}` : "");
  usageBanner.replaceChildren(icon("clock"), text, close);
  usageBanner.hidden = false;
}

/* Right panel */

function panelSection(title: string | HTMLElement, ...rows: HTMLElement[]): HTMLElement {
  const section = el("section", "panel-section");
  section.append(typeof title === "string" ? el("h2", undefined, title) : title, ...rows);
  return section;
}

function ago(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return minutes < 60 * 24 ? `${Math.round(minutes / 60)} h ago` : when(ms);
}

let checkingUsage = false;

/** Takes a fresh usage reading on every account; each one costs a single small request on that account. */
async function checkUsage(): Promise<void> {
  if (checkingUsage) return;
  checkingUsage = true;
  renderPanel();
  try {
    app.accounts = (await api<{ accounts: AccountStatus[] }>("/api/usage", "POST")).accounts;
  } catch (error) {
    note(error instanceof Error ? error.message : String(error));
  } finally {
    checkingUsage = false;
    renderControls();
  }
}

function accountsHeading(): HTMLElement {
  const heading = el("h2", "with-action", "Accounts");
  const button = el("button", "link", checkingUsage ? "Checking…" : "Check usage") as HTMLButtonElement;
  button.type = "button";
  button.disabled = checkingUsage;
  button.title = "Reads how much of each account's plan is used. Sends one small request per account.";
  button.addEventListener("click", () => void checkUsage());
  heading.append(button);
  return heading;
}

function panelRow(iconName: string, text: string, tail?: HTMLElement | string): HTMLElement {
  const row = el("div", "panel-row");
  row.append(icon(iconName), el("span", "grow", text));
  if (tail) row.append(tail);
  return row;
}

function accountCard(status: AccountStatus): HTMLElement {
  const card = el("div", `account${status.id === current?.accountId ? " current" : ""}`);
  const line = el("div", "line");
  line.append(
    el("span", undefined, [capital(status.vendor), status.plan ? capital(status.plan) : null, status.label === status.folder ? null : status.folder].filter(Boolean).join(" · ")),
    el("span", status.availability, usageText(status)),
  );
  card.append(el("div", "name", status.label), line);
  const used = status.availability === "limited" ? 1 : status.usage?.utilization;
  if (used != null) {
    const meter = el("div", "meter");
    const fill = el("span", used >= 1 ? "full" : used >= USAGE_WARNING ? "high" : "");
    fill.style.width = `${Math.min(100, Math.round(used * 100))}%`;
    meter.append(fill);
    card.append(meter);
  }
  if (status.usage) {
    const resets = status.usage.resetsAt ? `Resets ${when(status.usage.resetsAt * 1000)}` : null;
    card.append(el("div", "checked", [resets, `checked ${ago(status.usage.checkedAt)}`].filter(Boolean).join(" · ")));
  }
  const facts = [
    status.gateway ? `Goes through ${status.gateway}` : null,
    status.inPool ? null : "Only you put sessions here; none come or go by themselves",
    status.hasAuto ? null : "No Auto: sessions ask first",
    status.smallModel && Object.keys(status.models).length > 0 ? `Titles, suggested messages and finish lines: ${status.smallModel}` : null,
  ];
  for (const fact of facts) if (fact) card.append(el("div", "checked", fact));
  if (status.runsAs) card.append(wrongLogin(status));
  return card;
}

/** Warns that a folder's saved login belongs to another account, and gives the command that logs it in again. */
function wrongLogin(status: AccountStatus): HTMLElement {
  const box = el("div", "wrong-login");
  box.append(
    el(
      "p",
      undefined,
      `This folder's saved login is for ${status.runsAs}, so turns and usage here are ${status.runsAs === "another account" ? "that account's" : "theirs"}. In a terminal, log it in again as ${status.email ?? "the right account"}:`,
    ),
  );
  const command = [
    status.folder && status.folder !== "~/.claude" ? `CLAUDE_CONFIG_DIR=${status.folder}` : null,
    "claude auth login",
    status.email ? `--email ${status.email}` : null,
  ]
    .filter(Boolean)
    .join(" ");
  const line = el("div", "command");
  line.append(el("code", undefined, command), copyButton(() => command, "Copy command", "icon-button"));
  box.append(line);
  return box;
}

interface AttentionItem {
  /** The main session the row is listed under. */
  session: SessionRow;
  /** The session to open: the main session, or the sub-session where the user has to act. */
  open: string;
  /** The item on that session's to-do list to open with it, by its words. */
  todo?: string;
  reason: string;
  tone: "amber" | "red" | "blue" | "waiting_for_usage";
  rank: number;
  at: number;
}

/** The main session a sub-session works for, however deep, or the session itself. */
function mainSessionOf(session: SessionRow, byId: Map<string, SessionRow>): SessionRow {
  let main = session;
  for (let parent = byId.get(main.parentId ?? ""); parent && parent.id !== session.id; parent = byId.get(parent.parentId ?? "")) main = parent;
  return main;
}

/**
 * What waits on the user, listed under main sessions: an approval, a model choice, a failed turn, what a to-do list has
 * for them to do, or a reply they have not read. A sub-session's reply goes to its main session, which answers in turn,
 * so only what the user must act on in a sub-session is listed, under its main session's name. A family that waits for
 * usage carries on by itself, so it comes last, in one row.
 */
function attentionItems(): AttentionItem[] {
  const items: AttentionItem[] = [];
  const byId = new Map(app.sessions.map((row) => [row.id, row]));
  const waitingFamilies = new Map<SessionRow, SessionRow[]>();
  for (const session of app.sessions) {
    if (session.archivedAt) continue;
    const main = mainSessionOf(session, byId);
    const sub = main.id === session.id ? null : `Its sub-session “${session.title}”`;
    const lastSeen = Math.max(seen[session.id] ?? 0, session.importedUntil ?? 0);
    const add = (reason: string, tone: AttentionItem["tone"], rank: number, at: number, todo?: string) => items.push({ session: main, open: session.id, todo, reason, tone, rank, at });
    if (session.activity === "waiting_for_approval") {
      const tool = session.approval ? toolTitle(session.approval) : "a tool";
      add(sub ? `${sub} wants to run ${tool}.` : `Wants to run ${tool}`, "amber", 0, session.updatedAt);
    } else if (session.usageWait) {
      waitingFamilies.set(main, [...(waitingFamilies.get(main) ?? []), session]);
    } else if (session.activity === "waiting_for_model_choice") {
      add(sub ? `${sub} is out of usage. Pick another model there.` : "Out of usage. Pick another model to continue.", "amber", 1, session.updatedAt);
    } else if (session.failedAt && session.failedAt > lastSeen) {
      add(sub ? `${sub} failed its last turn.` : "Its last turn failed.", "red", 2, session.failedAt);
    } else {
      const replied = !sub && session.activity === "idle" && session.id !== current?.id && session.repliedAt && session.repliedAt > lastSeen;
      const forUser = forUserWords(session.forUser);
      if (forUser) add(`${replied ? "New reply. " : ""}${sub ? `${sub} needs` : "Needs"} you: ${forUser}`, "amber", 3, session.updatedAt, session.forUser[0]);
      else if (replied) add("New reply.", "blue", 4, session.repliedAt!);
    }
  }
  for (const [main, waiting] of waitingFamilies) {
    const next = waiting.includes(main) ? main : waiting.reduce((soonest, session) => (session.usageWait!.until < soonest.usageWait!.until ? session : soonest));
    const text = usageWaitText(next)!;
    const whose = next === main ? "" : waiting.length === 1 ? `Its sub-session “${next.title}”: ` : `${waiting.length} of its sub-sessions: `;
    items.push({ session: main, open: next.id, reason: whose + text, tone: "waiting_for_usage", rank: 5, at: next.updatedAt });
  }
  return items.sort((a, b) => a.rank - b.rank || b.at - a.at);
}

function attentionSection(): HTMLElement {
  const items = attentionItems();
  if (items.length === 0) return panelSection("Needs attention", el("div", "panel-empty", "Nothing is waiting on you."));
  return panelSection(
    "Needs attention",
    ...items.map((item) => {
      const row = el("button", "attention-row");
      row.type = "button";
      row.dataset.session = item.open;
      const words = el("span", "grow");
      words.append(el("span", "title", item.session.title), el("span", "reason", item.reason));
      row.append(el("span", `dot ${item.tone}`), words);
      row.addEventListener("click", () => void (item.todo === undefined ? openSession(item.open) : openTodo(item.open, item.todo)));
      return row;
    }),
  );
}

const itemNodes = new Map<number, HTMLElement>();

/** What an agent added to its conversation, drawn where it belongs in the transcript; null for what is drawn elsewhere. */
function itemNode(item: SessionItem): HTMLElement | null {
  let node: HTMLElement | null = null;
  if (item.kind === "files") node = sentFilesNode(item.files, item.caption);
  if (item.kind === "proposal" && current) node = proposalNode(item, current.id);
  if (item.kind === "chapter") {
    node = el("div", "chapter-divider");
    node.append(el("span", undefined, item.title));
    if (item.summary) node.title = item.summary;
  }
  if (node) {
    node.dataset.item = String(item.id);
    itemNodes.set(item.id, node);
  }
  return node;
}

const PROPOSAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** A task the agent of `sessionId` proposed: the user starts it as a sub-session or dismisses it. */
function proposalNode(item: Extract<SessionItem, { kind: "proposal" }>, sessionId: string): HTMLElement {
  const card = el("div", `proposal ${item.status}`);
  const head = el("div", "proposal-head");
  head.append(icon("task"), el("span", "label", "Proposed task"), el("span", "grow title", item.title));
  const brief = el("details", "brief");
  brief.append(el("summary", undefined, "Brief"), renderRichText(item.prompt));
  const foot = el("div", "choices");
  const expired = Date.now() - item.createdAt > PROPOSAL_LIFETIME_MS;
  if (item.status === "open" && !expired) {
    const answer = (action: "start" | "dismiss") => async () => {
      foot.querySelectorAll("button").forEach((button) => (button.disabled = true));
      try {
        await setToWork(sessionId, `items/${item.id}`, { action });
      } catch (error) {
        foot.querySelectorAll("button").forEach((button) => (button.disabled = false));
        tellProblem(sessionId, errorText(error));
      }
      if (!reportView.hidden) void readReport();
    };
    const start = el("button", "button primary", "Start");
    start.type = "button";
    start.title = item.worktree ? "Start it as a sub-session in its own worktree" : "Start it as a sub-session";
    start.addEventListener("click", () => void answer("start")());
    const dismiss = el("button", "button", "Dismiss");
    dismiss.type = "button";
    dismiss.addEventListener("click", () => void answer("dismiss")());
    foot.append(start, dismiss);
  } else if (item.status === "started" && item.childId) {
    const childId = item.childId;
    const open = el("button", "link-button", "Started · open it");
    open.type = "button";
    open.addEventListener("click", () => void openSession(childId));
    foot.append(open);
  } else foot.append(el("span", "muted", item.status === "dismissed" ? "Dismissed" : "Expired"));
  card.append(head, brief, foot);
  return card;
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A file the agent showed the user in the session `sessionId`: images, pages, PDFs and media inline, anything else as a card that opens in the side panel. */
function sentFileNode(sessionId: string, file: SentFile): HTMLElement {
  const url = fileUrl(sessionId, file.path);
  const head = el("button", "sent-file-head");
  head.type = "button";
  head.title = `Open ${file.path} in the side panel`;
  head.append(icon("file"), el("span", "grow name", file.name), el("span", "size", sizeText(file.size)));
  head.addEventListener("click", () => openFile(file.path));
  const type = file.contentType;
  const card = el("div", "sent-file");
  card.append(head);
  // A file in a worktree folder that KerfL removed says so in place of a broken picture or player.
  const broken = async (event: Event) => {
    if (current?.id !== sessionId) return;
    if (folder === undefined) await refreshFolder().catch(() => {});
    const removed = folderRemoved(file.path);
    if (removed) (event.target as HTMLElement).replaceWith(el("p", "panel-empty", removed));
  };
  if (type.startsWith("image/")) {
    const image = el("img");
    image.src = url;
    image.alt = file.name;
    image.loading = "lazy";
    image.addEventListener("click", () => openFile(file.path));
    image.addEventListener("error", broken);
    card.append(image);
  } else if (type.startsWith("video/") || type.startsWith("audio/")) {
    const player = el(type.startsWith("video/") ? "video" : "audio") as HTMLMediaElement;
    player.controls = true;
    player.preload = "metadata";
    player.src = url;
    player.addEventListener("error", broken);
    card.append(player);
  } else if (type.startsWith("text/html") || type === "application/pdf") {
    const frame = el("iframe");
    if (type.startsWith("text/html")) frame.setAttribute("sandbox", "allow-scripts");
    frame.src = url;
    frame.title = file.name;
    frame.loading = "lazy";
    card.append(frame);
  } else card.classList.add("only-head");
  return card;
}

function sentFilesNode(files: SentFile[], caption: string | null): HTMLElement {
  const node = el("div", "sent-files");
  if (caption) node.append(el("p", "caption", caption));
  if (current) node.append(...files.map((file) => sentFileNode(current!.id, file)));
  return node;
}

/** Whether someone works on the open session's task right now: its own agent, or that of a sub-session. One that waits for the user or for usage does not. */
function isAtWork(): boolean {
  const row = currentRow();
  if (running && approvals.length === 0 && !row?.usageWait) return true;
  return row !== undefined && familyOf(row).some((member) => member !== row && member.activity === "working");
}

/** The folds of to-do lists that the user opened or closed, by session and fold. The others are as the list has them. */
const todoFolds = new Map<string, boolean>();

/** A part of the open session's to-do list that folds, and stays as the user left it when the list is drawn again. */
function todoFold(name: string, className: string, open: boolean, summary: HTMLElement): HTMLDetailsElement {
  const key = `${current?.id} ${name}`;
  const fold = el("details", className);
  fold.open = todoFolds.get(key) ?? open;
  // The summary may have moved into the fold that was shown before.
  summary.addEventListener("click", () => todoFolds.set(key, !(summary.parentElement as HTMLDetailsElement).open));
  fold.append(summary);
  return fold;
}

/** The items that need the user which they opened, by session and words. */
const openTodos = new Set<string>();
const todoKey = (sessionId: string, text: string) => `${sessionId} ${text}`;
/** What the user answered with a button of an item, by all that the answer was to: an item the agent asks anew has its buttons again. */
const todoAnswers = new Map<string, string>();
const askedKey = (sessionId: string, { text, detail, answers, askedAfter }: TodoItem) => JSON.stringify([sessionId, askedAfter, text, detail, answers]);
/** Files of opened items that were no longer there when the item was opened, by address. */
const goneFiles = new Set<string>();
/** The words of the item opened last, and when: it stays in view while its pictures and videos load. */
let revealed: { text: string; at: number } | null = null;
const REVEAL_MS = 5000;

/** The line of an item that needs the user. It is a button: in the session it opens the item, and elsewhere it leads there. */
function todoLine(item: TodoItem, run: () => void): HTMLButtonElement {
  const line = el("button", "todo-line");
  line.type = "button";
  line.append(el("span", "text", item.text), ...ageOf(item), icon("chevron"));
  line.addEventListener("click", run);
  return line;
}

/** A link an agent gave, as its words and the site it really leads to; null when it does not lead to a web page. */
function todoLink({ label, url }: TodoLink): HTMLElement | null {
  const address = webAddress(url);
  if (!address) return null;
  const link = el("a", "todo-link");
  link.href = address.href;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.title = address.href;
  link.append(el("span", "words", label), " ", el("span", "site", address.host));
  return link;
}

/** An item of the open session that needs the user: its line, and once opened all the agent gave with it. */
function forUserRow(sessionId: string, item: TodoItem): HTMLElement {
  const row = el("li", "needs_user");
  row.dataset.part = `item ${item.text}`;
  const open = openTodos.has(todoKey(sessionId, item.text));
  const line = todoLine(item, () => toggleTodo(sessionId, item.text));
  line.dataset.part = "line";
  line.setAttribute("aria-expanded", String(open));
  row.append(line);
  if (open) row.append(todoAbout(sessionId, item));
  return row;
}

/** The missing permissions whose explanation the user folded away. They start open, as they hold the session up. */
const foldedPermissions = new Set<string>();
/** The permissions whose repair is under way, whose buttons wait for it. */
const repairing = new Set<string>();
/** What stood in the way of a repair, by permission. */
const repairProblems = new Map<string, string>();
/** One that is missing again later is another one, so folding it once does not fold it then. */
const permissionKey = ({ permission, since }: PermissionView) => `${permission} ${since}`;

const permissionItem = ({ text, since }: PermissionView): TodoItem => ({ text, since, status: "needs_user" });

function redrawPermissions(): void {
  renderTodos();
  if (!reportView.hidden) renderReport();
}

/** A macOS permission that is missing, as an item that needs the user. It is KerfL's own, so the agent cannot take it off the list. */
function permissionRow(view: PermissionView): HTMLElement {
  const key = permissionKey(view);
  const row = el("li", "needs_user");
  row.dataset.part = `item ${view.text}`;
  const line = todoLine(permissionItem(view), () => {
    if (!foldedPermissions.delete(key)) foldedPermissions.add(key);
    redrawPermissions();
  });
  line.dataset.part = `line ${key}`;
  line.setAttribute("aria-expanded", String(!foldedPermissions.has(key)));
  row.append(line);
  if (!foldedPermissions.has(key)) row.append(permissionAbout(view));
  return row;
}

/** Why a permission is missing, and the buttons that repair it. */
function permissionAbout(view: PermissionView): HTMLElement {
  const about = el("div", "todo-about");
  about.dataset.part = `about ${permissionKey(view)}`;
  const problem = repairProblems.get(permissionKey(view));
  const choices = answerButtons(view.buttons.map(({ label }) => label), (label) => {
    const { action } = view.buttons.find((button) => button.label === label)!;
    void seeToPermission(view, action);
  });
  for (const button of choices.querySelectorAll("button")) button.disabled = repairing.has(view.permission);
  about.append(el("p", "detail", view.detail), ...(problem ? [el("p", "detail problem", problem)] : []), choices);
  return about;
}

async function seeToPermission(view: PermissionView, action: PermissionAction): Promise<void> {
  const key = permissionKey(view);
  repairing.add(view.permission);
  repairProblems.delete(key);
  redrawPermissions();
  try {
    await api(`/api/permissions/${view.permission}`, "POST", { action });
  } catch (error) {
    repairProblems.set(key, errorText(error));
  }
  repairing.delete(view.permission);
  await refresh().catch(() => {});
  redrawPermissions();
}

/** What an opened item shows: the explanation, the files, the links, the ready answers, and the way to where it was asked. */
function todoAbout(sessionId: string, item: TodoItem): HTMLElement {
  const { detail, files = [], links = [], answers = [], askedAfter = 0 } = item;
  const about = el("div", "todo-about");
  about.dataset.part = `about ${askedAfter}`;
  if (detail) about.append(el("p", "detail", detail));
  else if (files.length + links.length + answers.length === 0) about.append(el("p", "detail none", "Its agent wrote no more than this line."));
  if (files.length > 0) {
    const shown = el("div", "sent-files");
    shown.append(...files.map((file) => (goneFiles.has(fileUrl(sessionId, file.path)) ? goneFileNode(file) : sentFileNode(sessionId, file))));
    about.append(shown);
  }
  const addresses = present(links.map(todoLink));
  if (addresses.length > 0) {
    const list = el("div", "todo-links");
    list.append(...addresses);
    about.append(list);
  }
  const answered = todoAnswers.get(askedKey(sessionId, item));
  if (answered !== undefined) about.append(el("p", "answered", `You answered “${answered}”.`));
  else if (answers.length > 0) about.append(answerButtons(answers, (label) => void answerTodo(sessionId, item.text, label)));
  const asked = el("button", "link-button asked", "Show where this was asked");
  asked.type = "button";
  asked.addEventListener("click", () => showAsked(askedAfter));
  about.append(asked);
  return about;
}

function goneFileNode({ name, path }: SentFile): HTMLElement {
  const node = el("div", "sent-file gone");
  node.title = path;
  node.append(icon("alert"), el("span", undefined, `${name} is no longer there. It was moved or deleted after the agent put it here, so ask the agent for it again.`));
  return node;
}

function toggleTodo(sessionId: string, text: string): void {
  const key = todoKey(sessionId, text);
  if (openTodos.delete(key)) return renderTodos();
  openTodos.add(key);
  renderTodos();
  revealTodo(text);
  void checkTodoFiles();
}

/** Opens a session with one item of its to-do list opened, for the places outside it that name the item. */
async function openTodo(sessionId: string, text: string): Promise<void> {
  openTodos.add(todoKey(sessionId, text));
  for (const permission of app.permissions) if (permission.text === text) foldedPermissions.delete(permissionKey(permission));
  todoFolds.set(`${sessionId} list`, true);
  await openSession(sessionId);
  if (current?.id === sessionId) revealTodo(text);
}

/** Brings an opened item into view, from its line on when it is higher than the view. */
function revealTodo(text: string, at = Date.now()): void {
  revealed = { text, at };
  const row = [...turnFooter.querySelectorAll<HTMLElement>(".todos > .needs_user")].find(({ dataset }) => dataset.part === `item ${text}`);
  if (!row) return;
  followNow();
  row.scrollIntoView({ block: "nearest" });
  pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  jumpButton.hidden = pinned;
}

for (const loaded of ["load", "loadedmetadata"]) {
  turnFooter.addEventListener(
    loaded,
    () => {
      if (revealed && Date.now() - revealed.at < REVEAL_MS && scrollInputAt < revealed.at) revealTodo(revealed.text, revealed.at);
    },
    true,
  );
}

/** Looks whether the files of the opened items are still there: many are in temp folders, which macOS empties. */
async function checkTodoFiles(): Promise<void> {
  const sessionId = current?.id;
  if (!sessionId) return;
  const files = todos.filter((item) => item.status === "needs_user" && openTodos.has(todoKey(sessionId, item.text))).flatMap((item) => item.files ?? []);
  await Promise.all(
    files.map(async ({ path }) => {
      const url = fileUrl(sessionId, path);
      const { status } = await fetch(url, { method: "HEAD" }).catch(() => ({ status: 0 }));
      if (status === 404) goneFiles.add(url);
      else if (status !== 0) goneFiles.delete(url);
    }),
  );
  if (files.length > 0 && current?.id === sessionId) renderTodos();
}

/** Sends one of an item's ready answers, which then stands in their place, so that it is not sent twice. */
async function answerTodo(sessionId: string, text: string, label: string): Promise<void> {
  // The item as it reads now: its buttons stay where they are when the agent rewrites only its explanation.
  const item = todos.find((entry) => entry.status === "needs_user" && entry.text === text);
  if (!item) return;
  const key = askedKey(sessionId, item);
  todoAnswers.set(key, label);
  renderTodos();
  if (await sendAnswer(sessionId, label)) return;
  todoAnswers.delete(key);
  renderTodos();
}

const ASKED_MARK_MS = 2500;

/**
 * Shows where an item came to need the user, after message `askedAfter`, and marks it for a moment. An agent updates its
 * list and then writes the reply that asks, so that reply is the place; without one it is what was said last before.
 */
function showAsked(askedAfter: number): void {
  drawEarlier();
  const messages = [...transcript.querySelectorAll<HTMLElement>(":scope > .msg[data-seq]:not(.system)")];
  const next = messages.findIndex(({ dataset }) => Number(dataset.seq) > askedAfter);
  const place = next !== -1 && (messages[next]!.matches(".assistant") || next === 0) ? messages[next] : messages.at(next === -1 ? -1 : next - 1);
  if (!place) return;
  pinned = false;
  place.scrollIntoView({ block: "start" });
  jumpButton.hidden = false;
  place.classList.remove("asked-here");
  void place.offsetWidth;
  place.classList.add("asked-here");
  setTimeout(() => place.classList.remove("asked-here"), ASKED_MARK_MS);
}

/** Says when an open item has stood for days, or nothing. */
function ageOf(item: TodoItem): HTMLElement[] {
  const age = item.status === "done" ? null : standsFor(item, Date.now());
  if (!age) return [];
  const node = el("span", "age", age);
  node.title = `Unchanged since ${when(item.since)}`;
  return [node];
}

/** Items of the open session's to-do list. One in progress looks so only while someone is `working`, and each open one says when it has stood for days. */
function todoList(items: TodoItem[], working: boolean): HTMLElement {
  const list = el("ol", "todos");
  for (const item of items) {
    if (item.status === "needs_user" && current) {
      list.append(forUserRow(current.id, item));
      continue;
    }
    const { status } = item;
    const left = status === "in_progress" && !working;
    const row = el("li", left ? "left" : status);
    if (status === "waiting") row.append(icon("clock"));
    row.append(el("span", "text", item.text));
    if (status === "waiting") row.append(el("span", "why", waitWords(item)));
    if (left) row.append(el("span", "why", "started, not running"));
    row.append(...ageOf(item));
    list.append(row);
  }
  return list;
}

/**
 * The agent's to-do list, under the latest message, by what each item means for the user: what needs them, the steps of
 * the work, and what waits for someone else. What is for later or done folds into a line each, and the whole list folds
 * once nothing on it is open.
 */
function todoCard(): HTMLElement | null {
  const permissions = app.permissions.filter(({ sessions }) => current && sessions.includes(current.id));
  if (todos.length + permissions.length === 0) return null;
  const working = isAtWork();
  const having = (...statuses: TodoItem["status"][]) => statuses.flatMap((status) => todos.filter((item) => item.status === status));
  const [forUser, steps, waiting, later, done] = [having("needs_user"), having("in_progress", "pending"), having("waiting"), having("later"), having("done")];

  const summary = el("summary");
  const counts = el("span", "count");
  todoCounts([...permissions.map(permissionItem), ...todos], working).forEach((count, index) => counts.append(index > 0 ? " · " : "", el("span", count.forUser ? "for-user" : undefined, count.words)));
  summary.append(el("span", "grow", "Tasks"), counts);
  const card = todoFold("list", "todo-card tasks", permissions.length + forUser.length + steps.length + waiting.length > 0, summary);
  card.dataset.part = `list ${current?.id}`;

  const group = (name: string, heading: string, items: TodoItem[], first: HTMLElement[] = []) => {
    if (items.length + first.length === 0) return;
    const node = el("div", `todo-group ${name}`);
    const list = todoList(items, working);
    list.prepend(...first);
    node.dataset.part = name;
    list.dataset.part = "items";
    node.append(el("p", "label", heading), list);
    card.append(node);
  };
  group("for-user", "Needs you", forUser, permissions.map(permissionRow));
  if (steps.length > 0) card.append(todoList(steps, working));
  group("waiting", "Waiting", waiting);
  for (const [name, words, items] of [["later", "for later", later], ["done", "done", done]] as const) {
    if (items.length === 0) continue;
    const line = el("summary");
    line.append(icon("chevron"), el("span", undefined, `${items.length} ${words}`));
    const fold = todoFold(name, "todo-fold", false, line);
    fold.append(todoList(items, working));
    card.append(fold);
  }
  return card;
}

/**
 * Draws the to-do list again when it reads differently by now: the user opened something on it, someone started or stopped
 * working on it, a day went by, or macOS came to hold something up. What stays as it is stays in place, such as a video that plays.
 */
function renderTodos(): void {
  const shown = turnFooter.querySelector<HTMLElement>(".todo-card.tasks");
  const card = todoCard();
  if (!card || !shown) {
    if (card || shown) renderFooter();
    return;
  }
  if (shown.isEqualNode(card)) return;
  if (shown.dataset.part === card.dataset.part) updateParts(shown, card);
  else shown.replaceWith(card);
  followIfPinned();
}

const FINISH_STATES: Record<FinishLine["state"], (line: FinishLine) => string> = {
  open: (line) => `Not met yet, ${line.rounds} of ${line.maxRounds} rounds used`,
  met: (line) => `Met after ${line.rounds} ${line.rounds === 1 ? "round" : "rounds"}`,
  gave_up: (line) => `Gave up after ${line.rounds} ${line.rounds === 1 ? "round" : "rounds"}`,
  unchecked: () => "Could not be checked",
};

/** What its lead said a sub-session must reach before it is done, and where that stands. */
function finishLineCard(): HTMLElement | null {
  const line = current?.finishLine;
  if (!line) return null;
  const card = el("details", `todo-card finish-line ${line.state}`);
  card.open = line.state !== "met";
  const summary = el("summary");
  summary.append(el("span", "grow", "Finish line"), el("span", "count", FINISH_STATES[line.state](line)));
  card.append(summary);
  if (line.condition) card.append(el("p", undefined, line.condition));
  if (line.command) {
    const command = el("p", undefined, "This command passes: ");
    command.append(el("code", undefined, line.command));
    card.append(command);
  }
  if (line.missing) card.append(el("p", "missing", `Still missing: ${line.missing}`));
  return card;
}

function reviewState(review: Review): string {
  const open = review.findings.filter(matters).length;
  const findings = `${open} ${open === 1 ? "finding" : "findings"}`;
  const rounds = `${review.rounds} ${review.rounds === 1 ? "round" : "rounds"}`;
  if (review.state === "waiting") return "Starts when the work is done";
  if (review.state === "reviewing") return `Looking, round ${review.rounds + 1} of ${REVIEW_ROUNDS}`;
  if (review.state === "fixing") return `${findings} to answer, round ${review.rounds} of ${REVIEW_ROUNDS}`;
  if (review.state === "passed") return `Passed after ${rounds}`;
  return review.state === "findings" ? `${findings} still open after ${rounds}` : "Could not be done";
}

/** Where the review of a sub-session's work stands, what it found, and the way to the reviewer's own session. */
function reviewCard(): HTMLElement | null {
  const review = current?.review;
  if (!review) return null;
  const card = el("details", `todo-card finish-line ${review.state}`);
  card.open = review.findings.length > 0 || review.state === "failed";
  const summary = el("summary");
  summary.append(el("span", "grow", "Review"), el("span", "count", reviewState(review)));
  card.append(summary);
  if (review.failure) card.append(el("p", "missing", review.failure));
  for (const { severity, where, problem } of review.findings) {
    const finding = el("p", undefined, `${severity[0]!.toUpperCase()}${severity.slice(1)}: ${problem}`);
    if (where) finding.append(" ", el("code", undefined, where));
    card.append(finding);
  }
  const { reviewerId } = review;
  if (reviewerId) {
    const open = el("button", "link-button", "Open the reviewer's session");
    open.type = "button";
    open.addEventListener("click", () => void openSession(reviewerId));
    card.append(open);
  }
  return card;
}

/** The box under the last reply of a finished turn: the agent's recap, and its question with buttons that answer it. */
function nextStepBox(): HTMLElement | null {
  if (running || !current) return null;
  const step = items.findLast((item) => item.kind === "next_step");
  if (!step || step.kind !== "next_step" || lastUserSeq > step.afterSeq) return null;
  const box = el("div", "next-step");
  box.append(el("p", "recap", step.recap));
  if (step.ask) {
    box.append(el("p", "ask", step.ask));
    if (step.actions.length > 0) box.append(nextStepButtons(current.id, step.actions));
  }
  return box;
}

/** The answers an agent offers, as buttons that `send` them. */
function answerButtons(labels: string[], send: (label: string, choices: HTMLElement) => void): HTMLElement {
  const choices = el("div", "choices");
  labels.forEach((label, index) => {
    const button = el("button", index === 0 ? "button primary" : "button", label);
    button.type = "button";
    button.addEventListener("click", () => send(label, choices));
    choices.append(button);
  });
  return choices;
}

function nextStepButtons(sessionId: string, labels: string[]): HTMLElement {
  return answerButtons(labels, (label, choices) => void answerNextStep(sessionId, label, choices));
}

/** Sends the user's answer to a session's question; `box` holds what gives answers, which works once. */
async function answerNextStep(sessionId: string, text: string, box: HTMLElement): Promise<void> {
  const controls = box.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input");
  controls.forEach((control) => (control.disabled = true));
  if (!(await sendAnswer(sessionId, text))) controls.forEach((control) => (control.disabled = false));
  if (!reportView.hidden) void readReport();
}

/** Sends a message of the user's that they did not type, and returns whether it went out. */
async function sendAnswer(sessionId: string, text: string): Promise<boolean> {
  if (sessionId === current?.id) toBottom();
  try {
    await setToWork(sessionId, "messages", { text, attachments: [] });
    return true;
  } catch (error) {
    tellProblem(sessionId, errorText(error));
    return false;
  }
}

/** Redraws what sits under the conversation (the finish line, the review, the to-do list and the end-of-turn box) and the chapters button. */
function renderFooter(): void {
  const above = present([finishLineCard(), reviewCard()]);
  const below = present([nextStepBox()]);
  const card = todoCard();
  const shown = turnFooter.querySelector<HTMLElement>(".todo-card.tasks");
  if (card && shown?.dataset.part === card.dataset.part) {
    updateParts(shown!, card);
    for (const node of [...turnFooter.children]) if (node !== shown) node.remove();
    shown!.before(...above);
    shown!.after(...below);
  } else turnFooter.replaceChildren(...above, ...present([card]), ...below);
  chaptersButton.hidden = !items.some((item) => item.kind === "chapter");
  followIfPinned();
}

chaptersButton.addEventListener("click", () => {
  const box = chaptersButton.getBoundingClientRect();
  const chapters = items.filter((item) => item.kind === "chapter");
  showContextMenu(
    box.right - 220,
    box.bottom + 4,
    chapters.map((item) => ({
      label: item.kind === "chapter" ? item.title : "",
      run: () => {
        drawEarlier();
        itemNodes.get(item.id)?.scrollIntoView({ block: "start", behavior: "smooth" });
        pinned = false;
      },
    })),
  );
});

interface PanelTab {
  id: string;
  title: string;
  body: HTMLElement;
  /** Called when the user closes the tab. */
  onClose?: () => void;
}

const panelTabs = new Map<string, PanelTab[]>();
const activePanelTab = new Map<string, string>();

function tabsFor(sessionId: string): PanelTab[] {
  let tabs = panelTabs.get(sessionId);
  if (!tabs) panelTabs.set(sessionId, (tabs = []));
  return tabs;
}

/** Opens a tab in the side panel for the open session, replacing a tab with the same id, and shows the panel. */
function openPanelTab(tab: PanelTab): void {
  if (!current) return;
  const tabs = tabsFor(current.id);
  const index = tabs.findIndex((candidate) => candidate.id === tab.id);
  if (index >= 0) tabs[index] = tab;
  else tabs.push(tab);
  activePanelTab.set(current.id, tab.id);
  togglePanel(true);
  renderPanel();
}

function closePanelTab(id: string): void {
  if (!current) return;
  tabsFor(current.id)
    .find((tab) => tab.id === id)
    ?.onClose?.();
  panelTabs.set(current.id, tabsFor(current.id).filter((tab) => tab.id !== id));
  if (activePanelTab.get(current.id) === id) activePanelTab.delete(current.id);
  renderPanel();
}

function panelTabBar(tabs: PanelTab[], active: string): HTMLElement {
  const bar = el("div", "panel-tabs");
  const choose = (id: string) => {
    if (!current) return;
    activePanelTab.set(current.id, id);
    renderPanel();
  };
  const overview = el("button", `panel-tab${active === "overview" ? " active" : ""}`, "Overview");
  overview.type = "button";
  overview.addEventListener("click", () => choose("overview"));
  bar.append(overview);
  for (const tab of tabs) {
    const button = el("button", `panel-tab${active === tab.id ? " active" : ""}`);
    button.type = "button";
    button.dataset.tab = tab.id;
    button.title = tab.title;
    const close = el("span", "close", "×");
    close.title = "Close";
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      closePanelTab(tab.id);
    });
    button.append(el("span", "label", tab.title), close);
    button.addEventListener("click", () => choose(tab.id));
    bar.append(button);
  }
  return bar;
}

/**
 * What to say in place of the open session's folder, or of the file at `path` in it, while KerfL has the worktree folder
 * removed; null when the folder is there, or the file is not in it.
 */
function folderRemoved(path?: string): string | null {
  if (!current || !folder?.removed || (path !== undefined && !path.startsWith(`${current.cwd.replace(/\/$/, "")}/`))) return null;
  const back = current.archivedAt ? "It comes back when you unarchive the session or send it a message." : "It is made again when the session next works, or when you open its shell.";
  return `KerfL removed this worktree folder when the session was archived. ${back}`;
}

function environmentLine(session: Session): HTMLElement {
  const line = el("div", "env-line");
  const where = el("span", "where");
  const branch = folder?.branch ?? session.branch;
  where.append(icon("folder"), el("span", "path", shortPath(session.cwd)));
  if (branch) where.append(icon("branch"), el("span", "path", branch));
  where.title = [session.cwd, branch].filter(Boolean).join(" · ");
  const work = el("span", "work");
  line.append(where, work);
  const base = folder?.base;
  if (folder && folder.filesChanged > 0) {
    const changes = el("button", "changes");
    changes.type = "button";
    changes.title = "Show the uncommitted changes";
    changes.append(
      el("span", undefined, `${folder.filesChanged} file${folder.filesChanged === 1 ? "" : "s"}`),
      el("span", "added", `+${folder.linesAdded}`),
      el("span", "removed", `−${folder.linesRemoved}`),
    );
    changes.addEventListener("click", () => void showChanges());
    work.append(changes);
  } else {
    work.append(el("span", "clean", folder === undefined ? "Reading the folder…" : !folder ? "Not a git repo" : base?.commits ? "All committed" : "No changes"));
  }
  if (base && base.commits > 0) {
    const ahead = el("button", "changes", base.ahead > 0 ? `${commitCount(base.ahead)} ahead of ${base.name}` : `${commitCount(base.commits)}, merged into ${base.name}`);
    ahead.type = "button";
    ahead.title = `Show everything done on this branch ${sinceText(base)}`;
    ahead.addEventListener("click", () => void showChanges("branch"));
    work.append(ahead);
  }
  return line;
}

function commitCount(count: number): string {
  return `${count} commit${count === 1 ? "" : "s"}`;
}

/** Where the branch's work starts, such as "since main at abc1234". */
function sinceText(base: BranchBase): string {
  return `since ${base.name} at ${base.commit.slice(0, 7)}`;
}

interface DiffLine {
  kind: "add" | "del" | "same" | "hunk";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

interface DiffFile {
  path: string;
  status: "added" | "deleted" | "renamed" | "changed";
  binary: boolean;
  added: number;
  removed: number;
  lines: DiffLine[];
}

const LARGE_DIFF_LINES = 400;

/** Splits `git diff` output into one entry per file, numbering each line on both sides. */
function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      file = { path: header[2]!, status: "changed", binary: false, added: 0, removed: 0, lines: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      file.lines.push({ kind: "hunk", text: hunk[3]!.trim(), oldNo: null, newNo: null });
    } else if (file.lines.length === 0) {
      if (line.startsWith("new file")) file.status = "added";
      else if (line.startsWith("deleted file")) file.status = "deleted";
      else if (line.startsWith("rename from")) file.status = "renamed";
      else if (line.startsWith("Binary files")) file.binary = true;
    } else if (line.startsWith("+")) {
      file.added++;
      file.lines.push({ kind: "add", text: line.slice(1), oldNo: null, newNo: newNo++ });
    } else if (line.startsWith("-")) {
      file.removed++;
      file.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++, newNo: null });
    } else if (line.startsWith(" ")) {
      file.lines.push({ kind: "same", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return files;
}

/**
 * One changed file: a folding header with its name and counts, over its lines numbered on both sides. `cwd` is the folder
 * to open the file from, or null when KerfL removed it.
 */
function diffFileNode(file: DiffFile, cwd: string | null): HTMLDetailsElement {
  const node = el("details", "diff-file");
  node.open = file.lines.length <= LARGE_DIFF_LINES;
  const head = el("summary");
  const slash = file.path.lastIndexOf("/");
  const name = el("span", "diff-name");
  if (slash >= 0) name.append(el("span", "diff-dir", file.path.slice(0, slash + 1)));
  name.append(el("b", undefined, file.path.slice(slash + 1)));
  head.append(icon("chevron"), name);
  if (file.status !== "changed") head.append(el("span", "diff-status", file.status));
  const counts = el("span", "counts");
  if (file.added) counts.append(el("span", "plus", `+${file.added}`));
  if (file.removed) counts.append(el("span", "minus", `−${file.removed}`));
  head.append(counts);
  if (file.status !== "deleted" && cwd !== null) {
    const open = el("button", "link diff-open", "Open");
    open.type = "button";
    open.addEventListener("click", (event) => {
      event.preventDefault();
      openFile(`${cwd.replace(/\/$/, "")}/${file.path}`);
    });
    head.append(open);
  }
  const body = el("div", "diff-lines");
  if (file.binary) body.append(el("div", "diff-note", "Binary file changed."));
  for (const line of file.lines) {
    const row = el("div", `diff-line ${line.kind}`);
    if (line.kind === "hunk") row.append(el("span", "code", line.text ? `⋯ ${line.text}` : "⋯"));
    else row.append(el("span", "no", line.oldNo === null ? "" : String(line.oldNo)), el("span", "no", line.newNo === null ? "" : String(line.newNo)), el("span", "code", line.text || " "));
    body.append(row);
  }
  node.append(head, body);
  return node;
}

/** A diff's totals, then its files one by one. */
function diffNodes(data: FolderDiff, cwd: string | null): HTMLElement[] {
  const files = parseDiff(data.diff);
  const nodes: HTMLElement[] = [];
  const count = data.filesChanged + data.untracked.length;
  if (count > 0) {
    const summary = el("div", "diff-summary", `${count} ${count === 1 ? "file" : "files"} changed`);
    const counts = el("span", "counts");
    counts.append(el("span", "plus", `+${data.linesAdded}`), el("span", "minus", `−${data.linesRemoved}`));
    summary.append(counts);
    nodes.push(summary);
  }
  nodes.push(...files.map((file) => diffFileNode(file, cwd)));
  for (const path of data.untracked) {
    const row = el("div", "diff-file untracked-file");
    const name = el("span", "diff-name");
    const slash = path.lastIndexOf("/");
    if (slash >= 0) name.append(el("span", "diff-dir", path.slice(0, slash + 1)));
    name.append(el("b", undefined, path.slice(slash + 1)));
    const open = el("button", "link diff-open", "Open");
    open.type = "button";
    open.addEventListener("click", () => openFile(`${cwd.replace(/\/$/, "")}/${path}`));
    row.append(icon("file"), name, el("span", "diff-status", "new, not tracked"), open);
    nodes.push(row);
  }
  if (data.truncated) nodes.push(el("p", "panel-empty", `The diff is too long to show in full. It is cut off in file ${files.length} of ${data.filesChanged}.`));
  return nodes;
}

/** The buttons that switch the diff tab between its views; a folder without a branch to review has only one view. */
function changesBar(data: FolderChanges): HTMLElement[] {
  const { base, filesChanged } = data.folder;
  if (!base) return [];
  const shown = data.view === "commit" ? "commits" : data.view;
  const bar = el("div", "diff-views");
  for (const [view, label, count] of [["uncommitted", "Uncommitted", filesChanged], ["branch", "Branch", 0], ["commits", "Commits", base.commits]] as const) {
    const button = el("button", view === shown ? "active" : undefined, label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(view === shown));
    if (count > 0) button.append(el("span", "count", String(count)));
    button.addEventListener("click", () => void showChanges(view));
    bar.append(button);
  }
  if (shown === "uncommitted") return [bar];
  const merged = base.commits > 0 && base.ahead === 0 ? `, merged into ${base.name}` : "";
  return [bar, el("p", "diff-since", `${capital(sinceText(base))}${merged}`)];
}

function changesNodes(data: FolderChanges, session: Session | null): HTMLElement[] {
  if (data.view === "commits") {
    if (data.commits.length === 0) return [el("p", "panel-empty", "No commits on this branch yet.")];
    const rows = data.commits.map((commit) => {
      const row = el("button", "panel-row commit-row");
      row.type = "button";
      row.title = commit.subject;
      row.append(el("span", "hash", commit.hash.slice(0, 7)), el("span", "grow", commit.subject), el("span", "time", ago(commit.committedAt)));
      row.addEventListener("click", () => void showChanges(commit.hash));
      return row;
    });
    const total = data.folder.base?.commits ?? 0;
    return total > rows.length ? [...rows, el("p", "panel-empty", `The newest ${rows.length} of ${total} commits.`)] : rows;
  }
  const nodes = diffNodes(data.diff, data.folder.removed ? null : (session?.cwd ?? ""));
  if (data.view === "commit") {
    const { commit } = data;
    const head = el("div", "commit-head");
    head.append(el("h3", undefined, commit.subject), el("p", "about", `${commit.hash.slice(0, 7)} · ${when(commit.committedAt)}`));
    if (commit.body) head.append(el("p", "body", commit.body));
    return [head, ...(nodes.length > 0 ? nodes : [el("p", "panel-empty", "This commit changes no files.")])];
  }
  if (nodes.length > 0) return nodes;
  if (data.view === "branch") return [el("p", "panel-empty", "Nothing changed on this branch.")];
  return [el("p", "panel-empty", data.folder.removed ? "Everything was committed when KerfL removed this worktree folder." : "No uncommitted changes.")];
}

/**
 * Shows the folder's changes in the diff tab: `view` is "uncommitted", "branch", "commits" or a commit's hash. Without
 * it KerfL picks the uncommitted changes, or the branch when nothing is uncommitted.
 */
async function showChanges(view?: string): Promise<void> {
  if (!current) return;
  const sessionId = current.id;
  const body = tabsFor(sessionId).find((tab) => tab.id === "changes")?.body ?? el("div", "panel-doc", "Loading…");
  const asked = crypto.randomUUID();
  body.dataset.asked = asked;
  openPanelTab({ id: "changes", title: "Changes", body });
  try {
    const data = await api<FolderChanges>(`/api/sessions/${sessionId}/diff${view ? `?view=${view}` : ""}`);
    if (body.dataset.asked !== asked) return;
    folders.set(sessionId, data.folder);
    if (current?.id === sessionId) folder = data.folder;
    const session = app.sessions.find((candidate) => candidate.id === sessionId) ?? current;
    body.replaceChildren(...changesBar(data), ...changesNodes(data, session));
    if (body.isConnected) panel.scrollTop = 0;
  } catch (error) {
    if (body.dataset.asked === asked) body.textContent = errorText(error);
  }
}

function overviewSections(): HTMLElement[] {
  const sections: HTMLElement[] = [];
  if (current) {
    const session = current;
    const top = el("section", "panel-section env");
    top.append(environmentLine(session));
    const removed = folderRemoved();
    if (removed) top.append(el("p", "folder-removed", removed));
    const parent = app.sessions.find((candidate) => candidate.id === session.parentId);
    if (parent) {
      const link = el("button", "panel-row");
      link.type = "button";
      link.dataset.session = parent.id;
      link.append(icon("task"), el("span", "grow", `${session.reviewOf ? "Reviews the work of" : "Sub-session of"} ${parent.title}`));
      link.addEventListener("click", () => void openSession(parent.id));
      top.append(link);
    }
    sections.push(top);
  }
  sections.push(attentionSection());
  const files = filesSection();
  if (files) sections.push(files);
  if (current) {
    const session = current;
    const children = app.sessions.filter((candidate) => candidate.parentId === session.id);
    if (children.length > 0) {
      sections.push(
        panelSection(
          "Sub-sessions",
          ...children.map((child) => {
            const row = el("button", "panel-row");
            row.type = "button";
            row.dataset.session = child.id;
            row.append(icon("task"), el("span", "grow", child.title));
            if (child.activity !== "idle") row.append(el("span", `dot ${child.activity}`));
            row.addEventListener("click", () => void openSession(child.id));
            return row;
          }),
        ),
      );
    }
  }
  return sections;
}

/** Fills the accounts pop-up above the account chip, when it is open. */
function renderAccounts(): void {
  if (accountsPopover.hidden) return;
  accountsPopover.replaceChildren(panelSection(accountsHeading(), ...app.accounts.map(accountCard)));
}

function toggleAccounts(show = accountsPopover.hidden): void {
  accountsPopover.hidden = !show;
  accountChip.setAttribute("aria-expanded", String(show));
  renderAccounts();
}

function renderPanel(): void {
  const tabs = current ? tabsFor(current.id) : [];
  const wanted = current ? activePanelTab.get(current.id) : undefined;
  const tab = tabs.find((candidate) => candidate.id === wanted);
  const bar = tabs.length > 0 ? panelTabBar(tabs, tab?.id ?? "overview") : null;
  if (!tab) showRows(panel, [...(bar ? [bar] : []), ...overviewSections()]);
  else if (tab.body.parentElement === panel) {
    for (const child of [...panel.children]) if (child !== tab.body) child.remove();
    if (bar) panel.insertBefore(bar, tab.body);
  } else panel.replaceChildren(...(bar ? [bar] : []), tab.body);
  renderAccounts();
}

/* Live events */

function ensureLiveText(): HTMLElement {
  if (!liveText) {
    liveText = el("div", "msg assistant");
    addNode(liveText);
  }
  return liveText;
}

/** Draws what the draft gained since the last frame, leaving its settled part as it is. */
function drawDraft(draft: { node: HTMLElement; text: string; settled: number; kept: number }): void {
  const { node, text } = draft;
  const end = settledEnd(text, draft.settled);
  while (node.childNodes.length > draft.kept) node.lastChild!.remove();
  if (end > draft.settled) {
    node.append(renderRichText(text.slice(draft.settled, end)));
    draft.settled = end;
    draft.kept = node.childNodes.length;
  }
  node.append(renderRichText(text.slice(end)));
}

function dropDraft(): void {
  if (!draft) return;
  cancelAnimationFrame(draft.frame);
  draft.node.remove();
  draft = null;
}

/** When the agent began to summarize the conversation, in ms; 0 while it does not. */
let compactingSince = 0;
/** Background tasks the agent waits on after answering everything; zero while it is doing anything else. */
let backgroundWait = 0;

function setThinking(value: boolean): void {
  if (thinking === value) return;
  thinking = value;
  if (running) renderWorking();
}

function onAgentEvent(event: AgentEvent): void {
  if (event.type === "context") {
    if (current) current = { ...current, contextUsed: event.used, contextWindow: event.window ?? current.contextWindow };
    renderContext();
    return;
  }
  if (event.type === "compacting") {
    compactingSince = event.since ?? 0;
    renderControls();
    return;
  }
  if (event.type === "background") {
    backgroundWait = event.idle ? event.tasks : 0;
    if (running) renderWorking();
    return;
  }
  if (event.type !== "usage" && event.type !== "notice" && backgroundWait > 0) {
    backgroundWait = 0;
    if (running) renderWorking();
  }
  if (event.type !== "thinking") setThinking(false);
  if (event.type === "thinking") {
    setThinking(true);
  } else if (event.type === "text_delta") {
    if (!draft) {
      draft = { node: el("div", "draft"), text: "", frame: 0, settled: 0, kept: 0 };
      ensureLiveText().append(draft.node);
    }
    draft.text += event.text;
    draft.frame ||= requestAnimationFrame(() => {
      if (!draft) return;
      draft.frame = 0;
      drawDraft(draft);
      followNow();
    });
  } else if (event.type === "text" && event.parent) {
    const words = el("div", "agent-text");
    words.append(renderRichText(event.text));
    placeIn(containerFor(event.parent), words);
  } else if (event.type === "text") {
    dropDraft();
    ensureLiveText().append(renderRichText(event.text));
    followIfPinned();
  } else if (event.type === "tool") {
    if (!event.parent) {
      dropDraft();
      liveText = null;
    }
    const row = toolNode(event.name, event.summary, event.title ?? null, event.change ?? null);
    const before = madeFiles.length;
    noteMadeFiles(event.name, event.summary);
    if (madeFiles.length !== before) renderPanel();
    toolRows.set(event.id, row);
    appendTool(containerFor(event.parent), row);
  } else if (event.type === "tool_result") {
    const row = toolRows.get(event.id);
    if (row) setToolResult(row, event.ok, event.summary);
  } else if (event.type === "notice") {
    note(event.text);
  }
}

function onUiEvent(event: UiEvent): void {
  if (event.kind === "agent") {
    onAgentEvent(event.event);
  } else if (event.kind === "message") {
    const writing = event.message.role === "assistant" ? (draft?.node ?? null) : null;
    if (event.message.role === "assistant") transcript.querySelectorAll(".msg.assistant:not([data-seq])").forEach((node) => node.remove());
    liveText = null;
    addNode(messageNode(event.message));
    if (writing) ensureLiveText().append(writing);
    if (event.message.role === "user") {
      lastUserSeq = Math.max(lastUserSeq, event.message.seq);
      renderFooter();
    }
  } else if (event.kind === "state") {
    const finished = running && !event.running;
    takeSession(event.session, event.n ?? currentAsOf);
    running = event.running;
    if (event.since) workingSince = event.since;
    if (event.terminal !== undefined) terminalOpen = event.terminal;
    if (running) banner.hidden = true;
    else {
      dropDraft();
      thinking = false;
      compactingSince = 0;
      backgroundWait = 0;
      unread = [];
    }
    renderControls();
    renderFooter();
    if (finished) {
      void refreshFolder().catch(() => {});
      prepareReply();
    }
  } else if (event.kind === "accounts") {
    app.accounts = event.accounts;
    renderControls();
  } else if (event.kind === "approval") {
    approvals = [...approvals.filter((request) => request.id !== event.request.id), event.request];
    renderApprovals();
  } else if (event.kind === "approval_resolved") {
    approvals = approvals.filter((request) => request.id !== event.id);
    renderApprovals();
  } else if (event.kind === "always_allowed") {
    showAlwaysAllowed(event.tools);
  } else if (event.kind === "needs_switch") {
    showSwitchBanner(event.detail, event.options);
  } else if (event.kind === "queue") {
    queued = event.messages;
    renderQueue();
  } else if (event.kind === "unread") {
    unread = event.seqs;
    renderUnread();
  } else if (event.kind === "taken_back") {
    unread = unread.filter((seq) => seq !== event.seq);
    transcript.querySelector(`.msg.user[data-seq="${event.seq}"]`)?.remove();
  } else if (event.kind === "todos") {
    todos = event.items;
    renderFooter();
    void checkTodoFiles();
  } else if (event.kind === "shell") {
    openShellTab();
  } else if (event.kind === "folder") {
    if (current) folderFiles.delete(current.id);
    void refreshFolder().catch(() => {});
  } else if (event.kind === "item") {
    const index = items.findIndex((item) => item.id === event.item.id);
    if (index >= 0) items[index] = event.item;
    else items.push(event.item);
    drawEarlier();
    noteSentFiles(event.item);
    const node = itemNode(event.item);
    const shown = itemNodes.get(event.item.id);
    if (node && shown?.isConnected) shown.replaceWith(node);
    else if (node) addNode(node);
    renderFooter();
  }
}

/** The wake-ups whose whole note the user opened, by id. */
const openWakeUps = new Set<number>();

/**
 * A row above the message box for a note the session asked to be sent later: when, and what for in the session's own few
 * words, or the start of the note when it gave none. The whole note shows on hover, and under that line after a click.
 */
function wakeUpRow(sessionId: string, wakeUp: SessionRow["wakeUps"][number]): HTMLElement {
  const row = el("div", "queued wake-up");
  row.dataset.wakeUp = String(wakeUp.id);
  const line = el("button", "wake-up-line");
  line.type = "button";
  line.title = wakeUp.note;
  const what = el("span", "queued-text", wakeUp.label ?? wakeUp.note);
  line.append(icon("chevron"), el("span", "queued-label", `Wakes itself at ${clock(wakeUp.at)}`), what);
  const whole = el("p", "wake-up-note", wakeUp.note);
  const show = (open: boolean) => {
    line.setAttribute("aria-expanded", String(open));
    whole.hidden = !open;
    what.hidden = open && !wakeUp.label;
  };
  show(openWakeUps.has(wakeUp.id));
  line.addEventListener("click", () => {
    const open = !openWakeUps.has(wakeUp.id);
    if (open) openWakeUps.add(wakeUp.id);
    else openWakeUps.delete(wakeUp.id);
    show(open);
    followIfPinned();
  });
  const cancel = iconButton("close", "Cancel this wake-up", "icon-button small");
  cancel.addEventListener("click", () => void api(`/api/sessions/${sessionId}/wake-ups/${wakeUp.id}`, "DELETE").catch((error) => note(errorText(error))));
  row.append(line, cancel, whole);
  return row;
}

/** Sends a queued message of the open session to the agent now, in the middle of its turn. */
async function sendQueuedNow(index: number): Promise<void> {
  if (!current) return;
  const { id } = current;
  const text = queued[index]?.text;
  try {
    await accessHeld(id);
    // Whatever was queued before it may have gone out during the wait, and then another message has its place.
    if (current?.id !== id || queued[index]?.text !== text) return;
    await api(`/api/sessions/${id}/queue/${index}`, "POST", {});
  } catch (error) {
    note(errorText(error));
  }
}

/** Asks a queued message of the open session as a quick question instead. */
async function askQueued(index: number): Promise<void> {
  if (!current) return;
  const { id } = current;
  const { text } = queued[index]!;
  try {
    await api(`/api/sessions/${id}/queue/${index}`, "DELETE");
  } catch (error) {
    return note(errorText(error));
  }
  if (current?.id === id) await askOnTheSide(text);
}

/** Draws what waits above the message box. Rows that read the same stay, so that a note keeps its place and what is selected in it. */
function renderQueue(): void {
  const open = currentRow();
  const wakeUps = open?.wakeUps ?? [];
  queueEl.hidden = queued.length + wakeUps.length === 0;
  const rows = [
    ...wakeUps.map((wakeUp) => wakeUpRow(open!.id, wakeUp)),
    ...queued.map(({ text, attachments }, index) => {
      const row = el("div", "queued");
      const label = el("span", "queued-label", "Queued");
      label.title = open?.usageWait ? "The agent gets this once there is usage again." : "The agent gets this when its turn ends.";
      row.append(label, el("span", "queued-text", text));
      const now = el("button", "queued-now", "Send now");
      now.type = "button";
      now.title = "Send this to Claude now. If it can't take it mid-step, the current step stops and this goes first.";
      now.addEventListener("click", () => void sendQueuedNow(index));
      if (!open?.usageWait) row.append(now);
      if (!open?.usageWait && attachments.length === 0 && isQuestion(text)) {
        const ask = el("button", "queued-now", "Ask as a quick question");
        ask.type = "button";
        ask.title = `${QUICK_QUESTION_IS} The agent does not get this message then.`;
        ask.addEventListener("click", () => void askQueued(index));
        row.append(ask);
      }
      const remove = iconButton("close", "Don't send this", "icon-button small");
      remove.addEventListener("click", () => {
        if (current) void api(`/api/sessions/${current.id}/queue/${index}`, "DELETE").catch((error) => note(errorText(error)));
      });
      row.append(remove);
      return row;
    }),
  ];
  if (rows.length === queueEl.children.length && rows.every((row, index) => row.isEqualNode(queueEl.children[index]!))) return;
  queueEl.replaceChildren(...rows);
}

/** How a notification is shown: `key` replaces an earlier one with the same key; `always` shows it with KerfL in front too. */
interface NotifyOptions {
  key?: string | null;
  always?: boolean;
}

interface KerflApp {
  /** Resolves with why macOS did not take it, and with nothing when it did or the app left it out. */
  notify(title: string, body: string, session: string, key: string, always: boolean): Promise<Refusal | null | undefined>;
  /** Resolves with macOS's word for whether KerfL may notify. An app from before this page has no such call, and does not say what became of a notification. */
  notifyStatus?(): Promise<string>;
}

/** What KerfL's own window offers its page, or undefined in a browser. */
const kerflApp = (window as { kerflApp?: KerflApp }).kerflApp;
const canNotify = () => Boolean(kerflApp) || ("Notification" in window && Notification.permission === "granted");

/**
 * A macOS notification through the KerfL app, or the browser's when KerfL is open in a browser and in the background.
 * Resolves with why macOS did not take it, or null.
 */
async function notify(title: string, body: string, sessionId: string, { key = null, always = false }: NotifyOptions = {}): Promise<Refusal | null> {
  if (kerflApp) return (await kerflApp.notify(title, body, sessionId, key ?? "", always)) ?? null;
  if (!canNotify() || (!always && !document.hidden && document.hasFocus())) return null;
  // Without `renotify`, one that takes the place of another comes without a sound or a banner.
  const shown = new Notification(title, { body, tag: key ?? sessionId, ...(key ? { renotify: true } : {}) });
  shown.onclick = () => {
    window.focus();
    void openSession(sessionId);
  };
  return null;
}

/** Tells the engine what became of the notification `id`, or without one only whether macOS lets KerfL notify. */
const reportNotice = (refusal: Refusal | null, id: number | null = null) => api("/api/notices/report", "POST", { id, refusal, inApp: Boolean(kerflApp) });

/**
 * Shows what agents and their scripts want the user to know. The engine gives each notice to one page only. It shows
 * with KerfL in front too, because what a script reports is nowhere else to be seen. An app that does not say what became
 * of a notice leaves them to the engine.
 */
async function showNotices(): Promise<void> {
  if (!canNotify() || (kerflApp && !kerflApp.notifyStatus)) return;
  const { notices } = await api<{ notices: Notice[] }>("/api/notices/take", "POST");
  await Promise.all(notices.map(async (notice) => reportNotice(await notify(notice.title, notice.text, notice.sessionId, { key: String(notice.id), always: true }), notice.id)));
}

/** Asks macOS whether KerfL may notify. When it does again, the engine has what it kept shown. */
async function checkNotifyStatus(): Promise<void> {
  const status = await kerflApp?.notifyStatus?.();
  if (status === "denied") await reportNotice({ reason: status, allowed: false });
  if (status === "authorized" || status === "provisional") await reportNotice(null);
}

const NOTIFY_TOLD_KEY = "kerfl.notify-told";

/** Says that macOS does not let KerfL notify, until the user closes it or turns notifications on. */
function renderNotifyBanner(): void {
  const blocked = app.notificationsBlocked;
  if (blocked === null) localStorage.removeItem(NOTIFY_TOLD_KEY);
  notifyBanner.hidden = !blocked || localStorage.getItem(NOTIFY_TOLD_KEY) !== null;
  if (notifyBanner.hidden) return;
  const text = el("span", "usage-text");
  text.append(
    el("strong", undefined, "macOS does not let KerfL show notifications."),
    " Turn them on in System Settings → Notifications → KerfL. What your sessions and their scripts sent you is kept, and shows then.",
  );
  const close = iconButton("close", "Don't say this again");
  close.addEventListener("click", () => {
    localStorage.setItem(NOTIFY_TOLD_KEY, "1");
    renderNotifyBanner();
  });
  notifyBanner.title = `macOS says: ${blocked}`;
  notifyBanner.replaceChildren(text, close);
}

const CLOSED_SIGN_INS_KEY = "kerfl.closed-sign-ins";
const closedSignIns = storedSet(CLOSED_SIGN_INS_KEY);
/** One that runs out again is another one, so closing it once does not hide it then. */
const signInKey = ({ id, since }: SignInView) => `${id} ${since}`;

/** Says above every session, and only here, which sign-ins on this Mac have run out. One the user closes stays in the morning report. */
function renderSignIns(): void {
  const keys = new Set(app.signIns.map(signInKey));
  for (const key of [...closedSignIns]) if (!keys.has(key)) toggleStored(closedSignIns, CLOSED_SIGN_INS_KEY, key);
  const open = app.signIns.filter((signIn) => !closedSignIns.has(signInKey(signIn)));
  showRows(
    signInBanner,
    open.map((signIn) => {
      const close = iconButton("close", "Close. It stays in the morning report until the sign-in works again.");
      close.addEventListener("click", () => {
        toggleStored(closedSignIns, CLOSED_SIGN_INS_KEY, signInKey(signIn));
        renderSignIns();
      });
      const row = signInRow(signIn);
      row.append(close);
      return row;
    }),
  );
  signInBanner.hidden = open.length === 0;
}

/** What the button of a notice says for a moment after it copied its command, or could not. */
let copied: { command: string; words: string } | null = null;

/** A sign-in that ran out, with a button that types its command into the open session's shell. With none open it copies it. */
function signInRow(signIn: SignInView): HTMLElement {
  const row = el("div", "notice usage");
  const text = el("span", "usage-text");
  text.append(
    el("strong", undefined, `Your ${signIn.name} sign-in has run out.`),
    `KerfL noticed at ${clock(signIn.since)}. `,
    current ? "The button types " : "Open a session for KerfL to type the command into, or run ",
    el("code", undefined, signIn.command),
    current ? " into your shell here, and you finish in the browser that opens." : " in a terminal yourself.",
  );
  const copyLabel = copied?.command === signIn.command ? copied.words : "Copy command";
  const button = el("button", "button primary", current ? "Sign in again" : copyLabel);
  button.type = "button";
  button.addEventListener("click", async () => {
    if (!current) return copyCommand(signIn.command);
    button.disabled = true;
    await signInAgain(current.id, signIn);
    button.disabled = false;
  });
  row.append(icon("alert"), text, button);
  return row;
}

/** Has the sign-in's command typed into the open session's shell, which then shows in the side panel. */
async function signInAgain(sessionId: string, { id }: SignInView): Promise<void> {
  if (!reportView.hidden) toggleReport();
  try {
    await api(`/api/sessions/${sessionId}/sign-in`, "POST", { signIn: id });
  } catch (error) {
    note(errorText(error));
  }
}

async function copyCommand(command: string): Promise<void> {
  const words = await navigator.clipboard.writeText(command).then(() => "Copied", () => "Could not copy");
  const mine = { command, words };
  const show = (now: typeof copied) => {
    copied = now;
    renderSignIns();
    if (!reportView.hidden) renderReport();
  };
  show(mine);
  setTimeout(() => copied === mine && show(null), 1500);
}

/** What changed in a top-level session that the user would want to hear about when KerfL is not in front. */
function newsFor(before: SessionRow, after: SessionRow): string | null {
  if (after.parentId || after.archivedAt || before.activity === after.activity) return null;
  if (after.activity === "waiting_for_approval") {
    if (after.approval?.startsWith("AskUserQuestion")) return "Has a question for you.";
    if (after.approval?.startsWith("ExitPlanMode")) return "Has a plan for you to approve.";
    return `Wants to run ${after.approval ? toolTitle(after.approval) : "a tool"}.`;
  }
  if (after.activity === "waiting_for_usage") return usageWaitText(after);
  if (after.activity === "waiting_for_model_choice") return "Out of usage. Pick another model to continue.";
  if (after.activity === "failed") return "Its turn failed.";
  if (before.activity === "working" && after.activity === "idle") return "Finished.";
  return null;
}

function notifyChanges(before: SessionRow[], after: SessionRow[]): void {
  const previous = new Map(before.map((session) => [session.id, session]));
  for (const session of after) {
    const was = previous.get(session.id);
    const news = was ? newsFor(was, session) : null;
    const shown = news && besideNotice(news, session.activity === "idle", session.notice, Date.now());
    if (!shown) continue;
    void notify(session.title, shown.body, session.id, { key: shown.replaces })
      .then((refusal) => refusal && reportNotice(refusal))
      .catch(() => {});
  }
}

/** The session a clicked notification is about, which the page opens at its start when the click came before that. */
let clickedSession: string | null = null;
(window as { __kerflOpenSession?: (id: string) => void }).__kerflOpenSession = (id) => {
  clickedSession = id;
  void openSession(id);
};

/* Actions */

async function switchAccount(target: Pick<AccountStatus, "id" | "vendor">, pickUp: boolean): Promise<void> {
  if (!current) return;
  const { id } = current;
  try {
    await setToWork(id, "switch", { vendor: target.vendor, accountId: target.id, pickUp });
    banner.hidden = true;
  } catch (error) {
    note(errorText(error));
    renderSelects();
  }
}

async function refreshFolder(): Promise<void> {
  if (!current) return;
  const id = current.id;
  const data = await api<{ folder: FolderStatus | null; terminal: boolean }>(`/api/sessions/${id}/folder`);
  folders.set(id, data.folder);
  if (current?.id !== id) return;
  folder = data.folder;
  if (terminalOpen !== data.terminal && !terminalPane) {
    terminalOpen = data.terminal;
    renderControls();
  }
  renderPanel();
}

function appName(): string {
  return current ? (VENDOR_APPS[current.vendor] ?? capital(current.vendor)) : "";
}

function hideTerminal(): void {
  terminalPane?.dispose();
  terminalPane = null;
  terminalHost.replaceChildren();
  renderControls();
}

/** Shows the session's terminal, starting the vendor's own app in it when none is running. */
async function showTerminal(): Promise<void> {
  if (!current || terminalPane) return;
  const id = current.id;
  // The app in it starts on the session's level and keeps that. One that runs already is only shown.
  if (!terminalOpen) {
    try {
      await accessHeld(id);
    } catch (error) {
      return note(errorText(error));
    }
    if (current?.id !== id || terminalPane) return;
  }
  terminalOpen = true;
  terminalView.hidden = false;
  $("main").classList.add("in-terminal");
  terminalPane = mountTerminal(terminalHost, id, (problem) => {
    if (current?.id !== id) return;
    hideTerminal();
    scroller.scrollTop = scroller.scrollHeight;
    if (!problem) return;
    note(problem);
    void refreshFolder().catch(() => {});
  });
  renderControls();
  terminalPane.focus();
}

/** Shows the session's own shell in a side panel tab, starting the shell when none is running. Closing the tab leaves it running. */
function openShellTab(): void {
  if (!current) return;
  const sessionId = current.id;
  const open = tabsFor(sessionId).find((tab) => tab.id === "shell");
  if (open) {
    activePanelTab.set(sessionId, "shell");
    togglePanel(true);
    renderPanel();
    return;
  }
  const body = el("div", "panel-doc shell-view");
  const head = el("div", "file-head");
  const end = el("button", "link", "End shell");
  end.type = "button";
  end.title = "Stop the shell and everything running in it";
  head.append(el("span", "path", shortPath(current.cwd)), end);
  const host = el("div", "shell-host");
  body.append(head, host);
  let view: TerminalView | null = null;
  const close = () => {
    view?.dispose();
    view = null;
  };
  end.addEventListener("click", () => void api(`/api/sessions/${sessionId}/shell`, "DELETE", {}).catch((error) => note(errorText(error))));
  openPanelTab({ id: "shell", title: "Shell", body, onClose: close });
  requestAnimationFrame(() => {
    view = mountTerminal(
      host,
      sessionId,
      (problem) => {
        close();
        host.replaceChildren(el("p", "shell-ended", problem ?? "The shell ended. Close this tab, or open a new shell from the header."));
      },
      "shell",
    );
    view.focus();
  });
}

function toggleTerminal(): void {
  if (terminalPane) hideTerminal();
  else void showTerminal();
}

async function endTerminal(): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/terminal`, "DELETE", {});
  } catch (error) {
    note(errorText(error));
  }
}

const DRAFTS_KEY = "kerfl-drafts";
const drafts = new Map<string, string>(Object.entries(JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as Record<string, string>));

/** Keeps what is typed in the message box per session, across switching sessions and reloading the page. */
function saveDraft(): void {
  if (current) keepDraft(current.id, promptEl.value);
}

function keepDraft(sessionId: string, text: string): void {
  if (text) drafts.set(sessionId, text);
  else drafts.delete(sessionId);
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(drafts)));
}

/** Clears what was drawn live for the session shown until now. */
function resetLiveView(): void {
  dropDraft();
  thinking = false;
  compactingSince = 0;
  backgroundWait = 0;
  liveText = null;
  toolRows.clear();
  itemNodes.clear();
  banner.hidden = true;
}

/** Drops what the page keeps for a session that was deleted, and leaves the session when it is the open one. */
function forgetSession(session: SessionRow): void {
  for (const tab of panelTabs.get(session.id) ?? []) tab.onClose?.();
  for (const kept of [panelTabs, activePanelTab, sideThreads, pendingFiles, drafts, notesForLater, folders]) kept.delete(session.id);
  localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(drafts)));
  delete seen[session.id];
  localStorage.setItem(seenKey, JSON.stringify(seen));
  if (collapsedSessions.has(session.id)) toggleStored(collapsedSessions, "kerfl.collapsedSessions", session.id);
  if (current?.id !== session.id) return;

  if (source?.url.endsWith(`/api/sessions/${session.id}/events`)) source.close();
  terminalPane?.dispose();
  terminalPane = null;
  terminalHost.replaceChildren();
  current = null;
  folder = undefined;
  running = false;
  terminalOpen = false;
  approvals = [];
  showAlwaysAllowed([]);
  queued = [];
  unread = [];
  todos = [];
  items = [];
  madeFiles = [];
  resetLiveView();
  promptEl.value = "";
  growPrompt();
  void finishRename(false);
  earlier = null;
  reserve(null);
  transcript.replaceChildren();
  renderAttached();
  renderApprovals();
  renderQueue();
  renderFooter();
  note(`“${session.title}” was deleted.`);
}

let openCount = 0;

/**
 * Shows a session: its stored history, then what its running turn has shown so far, then events as they come.
 * The event stream opens before the session is read, and events the read already covers are skipped, so nothing
 * that happens in between is lost. `resync` reloads the open session after the engine connection came back,
 * keeping the message box, the terminal and, unless it was following the end, the scroll position.
 */
async function openSession(id: string, resync = false): Promise<void> {
  const opening = ++openCount;
  if (!resync) hideReport();
  source?.close();
  const events = new EventSource(`/api/sessions/${id}/events`);
  source = events;
  const early: UiEvent[] = [];
  let covered: number | null = null;
  events.onmessage = (message) => {
    const event = JSON.parse(message.data) as UiEvent;
    if (covered === null) early.push(event);
    else if ((event.n ?? Number.POSITIVE_INFINITY) > covered) onUiEvent(event);
  };
  let connected = false;
  events.onopen = () => {
    if (connected && source === events && current?.id === id) void openSession(id, true);
    connected = true;
  };
  if (!resync) recallAt = -1;
  let data: SessionDetail;
  try {
    data = await api<SessionDetail>(`/api/sessions/${id}`);
  } catch (error) {
    if (opening !== openCount) return;
    if (current && current.id !== id) await openSession(current.id, true);
    note(errorText(error));
    return;
  }
  if (opening !== openCount) return;
  const keepScroll = resync && !pinned;
  const scrollTop = scroller.scrollTop;
  if (!resync) {
    terminalPane?.dispose();
    terminalPane = null;
    terminalHost.replaceChildren();
  }
  current = data.session;
  currentAsOf = data.eventCount;
  if (!resync) {
    promptEl.value = drafts.get(current.id) ?? "";
    growPrompt();
    renderAttached();
  }
  folder = folders.get(id);
  running = data.running;
  terminalOpen = data.terminal;
  workingSince = data.since ?? 0;
  resetLiveView();
  approvals = data.approvals;
  showAlwaysAllowed(data.alwaysAllowed ?? []);
  queued = data.queued ?? [];
  unread = data.unread ?? [];
  todos = data.todos ?? [];
  items = data.items ?? [];
  lastUserSeq = data.messages.findLast((message) => message.role === "user")?.seq ?? 0;
  madeFiles = [];
  for (const call of data.toolCalls) noteMadeFiles(call.name, call.summary);
  items.forEach(noteSentFiles);
  markSeen(id);
  void finishRename(false);
  const liveCalls = new Set(data.live.flatMap((event) => (event.type === "tool" ? [event.id] : [])));
  const conversation = arrange(
    data.messages,
    data.toolCalls.filter((call) => !call.callId || !liveCalls.has(call.callId)),
    items.filter((item) => item.kind !== "next_step"),
  );
  const { blocks } = (earlier = conversation);
  const whole = [...blocks];
  reserve(null);
  transcript.replaceChildren(...earlierNodes(keepScroll ? Number.POSITIVE_INFINITY : SLICE_MS));
  for (const event of data.live) onAgentEvent(event);
  covered = data.eventCount;
  for (const event of early) if ((event.n ?? Number.POSITIVE_INFINITY) > covered) onUiEvent(event);
  showNotesForLater();
  renderApprovals();
  renderQueue();
  renderSessions();
  renderControls();
  renderSignIns();
  renderFooter();
  if (keepScroll) {
    scroller.scrollTop = scrollTop;
    pinned = false;
    jumpButton.hidden = false;
  } else {
    toBottom();
    while (earlier && scroller.scrollHeight < 2 * scroller.clientHeight) drawEarlier(SLICE_MS);
    reserveEarlier(whole.slice(blocks.length));
    toBottom();
    drawRest(opening);
  }
  void refreshFolder().catch(() => {});
  void checkTodoFiles();
  if (resync) return;
  if (terminalOpen) void showTerminal();
  else promptEl.focus();
}

let refreshesAsked = 0;
let newestRefresh = 0;

const readState = () => api<AppState>("/api/state");

/** How long the page waits before it asks an engine again that did not answer. */
const STATE_RETRY_MS = 1000;

/** What the engine says of all sessions. While it does not answer, as when it restarts, it is asked again until it does. */
async function stateOnceBack(): Promise<AppState> {
  for (;;) {
    const latest = await readState().catch(() => null);
    if (latest) return latest;
    await new Promise((again) => setTimeout(again, STATE_RETRY_MS));
  }
}

/**
 * Reads the sessions and accounts again. An answer that arrives after a newer one is left out. What the page does by
 * itself reads with `stateOnceBack`, since nobody is waiting for it who could be told of an error.
 */
async function refresh(read = readState): Promise<void> {
  const asked = ++refreshesAsked;
  const latest = await read();
  if (asked < newestRefresh) return;
  newestRefresh = asked;
  const before = app.sessions;
  app = latest;
  const ids = new Set(app.sessions.map((session) => session.id));
  before.filter((session) => !ids.has(session.id)).forEach(forgetSession);
  notifyChanges(before, app.sessions);
  if (firstVisit && Object.keys(seen).length === 0) app.sessions.forEach((session) => markSeen(session.id));
  if (current && document.visibilityState === "visible" && reportView.hidden) markSeen(current.id);
  const mine = app.sessions.find((session) => session.id === current?.id);
  if (mine && current && titleInput.hidden) current = { ...current, title: mine.title };
  renderSessions();
  renderControls();
  renderTodos();
  renderNotifyBanner();
  renderSignIns();
  renderAwake();
  readReportSoon();
}

async function forkCurrent(): Promise<void> {
  if (!current) return;
  try {
    const copy = await setToWork<Session>(current.id, "fork");
    await refresh();
    await openSession(copy.id);
  } catch (error) {
    note(errorText(error));
  }
}

const sideThreads = new Map<string, HTMLElement>();
/** What a quick question is, said where one can be asked. */
const QUICK_QUESTION_IS = "Answered from this conversation within seconds, also while the agent works. It cannot use tools, and it stays out of the conversation.";
$("quick-is").textContent = QUICK_QUESTION_IS;
/** A side question higher than this folds, so that its answer stays in sight. It is a little more than the fold in styles.css leaves. */
const LONG_SIDE_QUESTION_PX = 160;

/** The Quick questions tab of a session: each question with its answer, and a box to ask another. */
function sideThread(sessionId: string): HTMLElement {
  const existing = sideThreads.get(sessionId);
  if (existing) return existing;
  const thread = el("div", "panel-doc side-thread");
  const form = el("form", "side-ask");
  const input = el("input");
  input.placeholder = "Ask a quick question";
  input.setAttribute("aria-label", "Quick question");
  form.append(input);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const question = input.value.trim();
    input.value = "";
    if (question) void askOnTheSide(question);
  });
  thread.append(el("p", "panel-empty", QUICK_QUESTION_IS), form);
  sideThreads.set(sessionId, thread);
  return thread;
}

function showSideThread(thread: HTMLElement): void {
  openPanelTab({ id: "side", title: "Quick questions", body: thread });
}

/** Asks what is in the message box as a quick question, or shows where to ask one when the box is empty. */
function askQuickly(): void {
  if (!current || terminalOpen) return;
  const question = promptEl.value.trim().replace(/^\/btw(\s+|$)/, "");
  if (!question) {
    const thread = sideThread(current.id);
    showSideThread(thread);
    thread.querySelector("input")!.focus();
    return;
  }
  emptyPrompt();
  if (attachedFiles().length > 0) footNote.textContent = "A quick question cannot take files along, so they are still here.";
  void askOnTheSide(question);
}

/**
 * What ⌘ ⇧ Enter does where the focus is: it asks what is in the panel's own box there, and what is in the message box
 * anywhere else. Over a dialog or the report, where neither is in sight, it does nothing.
 */
function askQuicklyFrom(target: EventTarget | null): void {
  if (!reportView.hidden || document.querySelector("dialog[open]")) return;
  const panelsBox = target instanceof Element ? target.closest<HTMLFormElement>(".side-ask") : null;
  if (panelsBox) panelsBox.requestSubmit();
  else askQuickly();
}

/**
 * Asks a question on the side: the answer shows in the panel's Quick questions tab and is not added to the session. The
 * question looks like the user's messages in the conversation and the answer like the agent's replies.
 */
async function askOnTheSide(question: string): Promise<void> {
  if (!current) return;
  const sessionId = current.id;
  const thread = sideThread(sessionId);
  const entry = el("div", "side-entry");
  const asked = el("div", "msg user");
  const bubble = el("div", "bubble", question);
  const thinking = el("div", "msg system", "Thinking…");
  asked.append(bubble);
  entry.append(asked, thinking);
  thread.insertBefore(entry, thread.querySelector(".side-ask"));
  showSideThread(thread);
  if (bubble.clientHeight > LONG_SIDE_QUESTION_PX) asked.append(foldToggle(bubble));
  entry.scrollIntoView({ block: "nearest" });
  const answer = el("div", "msg assistant");
  try {
    const reply = await setToWork<{ answer: string }>(sessionId, "side-question", { text: question });
    answer.append(renderRichText(reply.answer));
  } catch (error) {
    answer.className = "msg system error";
    answer.append(icon("alert"), el("span", "grow", errorText(error)));
  }
  // Who scrolled away to read something else meanwhile stays there.
  const [at, view] = [thinking.getBoundingClientRect(), panel.getBoundingClientRect()];
  const inView = at.bottom > view.top && at.top < view.bottom;
  thinking.replaceWith(answer);
  if (inView) entry.scrollIntoView({ block: "nearest" });
}

/** Handles the commands KerfL answers itself; returns false for anything that should go to the agent. */
function runCommand(text: string): boolean {
  const [, name, rest = ""] = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
  const argument = rest.trim();
  if (name === "btw" && argument) void askOnTheSide(argument);
  else if (name === "fork") void forkCurrent();
  else if (name === "terminal") void showTerminal();
  else if (name === "stop") stopTurn();
  else if (name === "rename") argument ? void patchSession({ title: argument }) : startRename();
  else if (name === "model") void patchSession({ model: argument || null });
  else if (name === "effort" && (argument === "" || [...effortSelect.options].some((option) => option.value === argument))) {
    void patchSession({ effort: (argument || null) as Session["effort"] });
  } else return false;
  return true;
}

function stopTurn(): void {
  if (current && (running || currentRow()?.wakeUps.length)) void api(`/api/sessions/${current.id}/stop`, "POST").catch((error) => note(errorText(error)));
}

/* The / menu */

interface MenuCommand {
  name: string;
  label: string;
  description: string;
  argumentHint: string;
  source: string;
}

const KERFL_COMMANDS: MenuCommand[] = [
  { name: "btw", argumentHint: "<question>", description: "Ask a quick question; the answer stays out of the conversation" },
  { name: "fork", argumentHint: "", description: "Copy this session into a new one" },
  { name: "terminal", argumentHint: "", description: "Open this session in the app's own terminal view" },
  { name: "rename", argumentHint: "[title]", description: "Rename this session" },
  { name: "model", argumentHint: "<model>", description: "Change this session's model" },
  { name: "effort", argumentHint: "<low | medium | high | xhigh | max>", description: "Change this session's effort" },
  { name: "stop", argumentHint: "", description: "Stop the turn that is running" },
].map((command) => ({ ...command, label: command.name, source: "KerfL" }));
const KERFL_COMMAND_NAMES = new Set(KERFL_COMMANDS.map((command) => command.name));
const COMMAND_RETRY_MS = 30 * 1000;

const commandMenu = $("command-menu");
const vendorCommands = new Map<string, { at: number; items: MenuCommand[] | null }>();
let menuItems: MenuCommand[] = [];
let menuIndex = 0;
let menuLoading = false;
let menuDismissedAt: string | null = null;

/** The app's own commands for this session's account and folder, or null while KerfL is still asking for them. */
function appCommands(session: Session): MenuCommand[] | null {
  const key = `${session.id}\n${session.accountId}\n${session.cwd}`;
  const kept = vendorCommands.get(key);
  if (kept && (kept.items === null || kept.items.length || Date.now() - kept.at < COMMAND_RETRY_MS)) return kept.items;
  vendorCommands.set(key, { at: Date.now(), items: null });
  api<SlashCommand[]>(`/api/sessions/${session.id}/commands`)
    .catch(() => [])
    .then((commands) => {
      const items = commands
        .filter((command) => !KERFL_COMMAND_NAMES.has(command.name))
        .map((command) => ({ name: command.name, label: command.label ?? command.name, description: command.description, argumentHint: command.argumentHint, source: command.source }));
      vendorCommands.set(key, { at: Date.now(), items });
      if (current?.id === session.id) updateCommandMenu();
    });
  return null;
}

/** Commands whose name starts with the query come first, then those whose name contains it, then those whose description does. */
function rankCommands(commands: MenuCommand[], query: string): MenuCommand[] {
  const wanted = query.toLowerCase();
  const rank = (command: MenuCommand): number => {
    const names = [command.name, command.label].map((name) => name.toLowerCase());
    if (names.some((name) => name.startsWith(wanted) || name.slice(name.indexOf(":") + 1).startsWith(wanted))) return 0;
    if (names.some((name) => name.includes(wanted))) return 1;
    return command.description.toLowerCase().includes(wanted) ? 2 : 3;
  };
  return commands
    .map((command) => ({ command, rank: rank(command) }))
    .filter((entry) => entry.rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.command);
}

function hideCommandMenu(): void {
  commandMenu.hidden = true;
  menuItems = [];
  mention = null;
}

const FILES_FRESH_MS = 60_000;
const MENTION_ROWS = 50;
const folderFiles = new Map<string, { at: number; files: string[] | null }>();
/** The @ being typed at the caret, the files that match it, and which one is picked. */
let mention: { start: number; items: string[]; index: number } | null = null;

/** The files in the session's folder, or null while KerfL is still listing them. */
function filesFor(session: Session): string[] | null {
  const kept = folderFiles.get(session.id);
  if (kept && (kept.files === null || Date.now() - kept.at < FILES_FRESH_MS)) return kept.files;
  folderFiles.set(session.id, { at: Date.now(), files: kept?.files ?? null });
  api<string[]>(`/api/sessions/${session.id}/files`)
    .catch(() => [])
    .then((files) => {
      folderFiles.set(session.id, { at: Date.now(), files });
      if (current?.id === session.id) updateCommandMenu();
    });
  return kept?.files ?? null;
}

/** Files whose name starts with the query first, then names containing it, then paths containing it, then paths with its letters in order. */
function rankFiles(files: string[], query: string): string[] {
  const wanted = query.toLowerCase();
  if (!wanted) return files.filter((file) => !file.slice(0, -1).includes("/")).slice(0, MENTION_ROWS);
  const inOrder = (text: string): boolean => {
    let at = 0;
    for (const letter of text) if (letter === wanted[at]) at++;
    return at === wanted.length;
  };
  const rank = (file: string): number => {
    const path = file.toLowerCase();
    const name = path.replace(/\/$/, "").split("/").pop()!;
    if (name.startsWith(wanted)) return 0;
    if (name.includes(wanted)) return 1;
    if (path.includes(wanted)) return 2;
    return inOrder(path) ? 3 : 4;
  };
  return files
    .map((file) => ({ file, rank: rank(file) }))
    .filter((entry) => entry.rank < 4)
    .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length)
    .slice(0, MENTION_ROWS)
    .map((entry) => entry.file);
}

/** Shows the files matching an @ typed at the caret; false when there is none. */
function updateMentionMenu(): boolean {
  const caret = promptEl.selectionStart ?? promptEl.value.length;
  const typed = /(^|\s)@([^\s@]*)$/.exec(promptEl.value.slice(0, caret));
  if (!current || !typed || document.activeElement !== promptEl || promptEl.value === menuDismissedAt) return false;
  const files = filesFor(current);
  const chosen = mention?.items[mention.index];
  const items = rankFiles(files ?? [], typed[2]!);
  mention = { start: caret - typed[2]!.length - 1, items, index: Math.max(0, items.indexOf(chosen ?? "")) };
  commandMenu.replaceChildren();
  items.forEach((file, index) => {
    const row = el("div", index === mention!.index ? "command-item active" : "command-item");
    row.setAttribute("role", "option");
    const isFolder = file.endsWith("/");
    const name = file.replace(/\/$/, "").split("/").pop()!;
    row.append(el("span", "command-name", isFolder ? `${name}/` : name), el("span", "command-description", file), el("span", "command-source", isFolder ? "folder" : "file"));
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      pickMention(file);
    });
    commandMenu.append(row);
  });
  if (files === null) commandMenu.append(el("div", "command-empty", "Listing the files in this folder…"));
  else if (!items.length) commandMenu.append(el("div", "command-empty", "No file matches."));
  commandMenu.hidden = false;
  commandMenu.querySelector(".command-item.active")?.scrollIntoView({ block: "nearest" });
  return true;
}

/** Replaces the @ being typed with the chosen file's path. */
function pickMention(file: string): void {
  if (!mention) return;
  const caret = promptEl.selectionStart ?? promptEl.value.length;
  const insert = `@${file}${file.endsWith("/") ? "" : " "}`;
  promptEl.value = promptEl.value.slice(0, mention.start) + insert + promptEl.value.slice(caret);
  const at = mention.start + insert.length;
  promptEl.setSelectionRange(at, at);
  hideCommandMenu();
  saveDraft();
  growPrompt();
  renderControls();
  if (file.endsWith("/")) updateCommandMenu();
}

function updateCommandMenu(): void {
  if (updateMentionMenu()) return;
  mention = null;
  const match = current && !promptEl.disabled && document.activeElement === promptEl ? /^\/(\S*)$/.exec(promptEl.value) : null;
  if (!current || !match || promptEl.value === menuDismissedAt) return hideCommandMenu();
  const fromApp = appCommands(current);
  const chosen = menuItems[menuIndex]?.name;
  menuItems = rankCommands([...KERFL_COMMANDS, ...(fromApp ?? [])], match[1]!);
  menuIndex = Math.max(0, menuItems.findIndex((command) => command.name === chosen));
  menuLoading = fromApp === null;
  renderCommandMenu();
}

function renderCommandMenu(): void {
  commandMenu.replaceChildren();
  menuItems.forEach((command, index) => {
    const row = el("div", index === menuIndex ? "command-item active" : "command-item");
    row.setAttribute("role", "option");
    const name = el("span", "command-name", `/${command.label}`);
    if (command.argumentHint) name.append(el("span", "command-hint", ` ${command.argumentHint}`));
    row.append(name, el("span", "command-description", command.description), el("span", "command-source", command.source));
    row.title = command.description;
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      pickCommand(command, false);
    });
    row.addEventListener("mousemove", () => {
      if (menuIndex === index) return;
      menuIndex = index;
      commandMenu.querySelectorAll(".command-item").forEach((item, at) => item.classList.toggle("active", at === index));
    });
    commandMenu.append(row);
  });
  if (menuLoading) commandMenu.append(el("div", "command-empty", `Getting ${appName()}'s commands…`));
  else if (!menuItems.length) commandMenu.append(el("div", "command-empty", "No command matches. Enter sends it as typed."));
  commandMenu.hidden = false;
  commandMenu.querySelector(".command-item.active")?.scrollIntoView({ block: "nearest" });
}

/** Fills the command in; with `run`, also sends it when it needs nothing more after its name. */
function pickCommand(command: MenuCommand, run: boolean): void {
  promptEl.value = `/${command.name} `;
  saveDraft();
  hideCommandMenu();
  growPrompt();
  renderControls();
  promptEl.focus();
  const needsMore = /^</.test(command.argumentHint.trim());
  if (run && !needsMore) void submitPrompt();
}

/** Handles a key while the menu is open; true when the key was used. */
function commandMenuKey(event: KeyboardEvent): boolean {
  if (commandMenu.hidden) return false;
  if (event.key === "Escape") {
    menuDismissedAt = promptEl.value;
    hideCommandMenu();
    return true;
  }
  if (mention) {
    if (!mention.items.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      mention.index = (mention.index + (event.key === "ArrowDown" ? 1 : mention.items.length - 1)) % mention.items.length;
      commandMenu.querySelectorAll(".command-item").forEach((item, at) => item.classList.toggle("active", at === mention!.index));
      commandMenu.querySelector(".command-item.active")?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.isComposing)) {
      pickMention(mention.items[mention.index]!);
      return true;
    }
    return false;
  }
  if (!menuItems.length) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    menuIndex = (menuIndex + (event.key === "ArrowDown" ? 1 : menuItems.length - 1)) % menuItems.length;
    renderCommandMenu();
    return true;
  }
  if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.isComposing)) {
    pickCommand(menuItems[menuIndex]!, event.key === "Enter");
    return true;
  }
  return false;
}

/** Sizes the message box to its text, or to the suggestion it shows while empty. */
function growPrompt(): void {
  promptEl.style.height = "auto";
  let height = promptEl.scrollHeight;
  if (!promptEl.value && offeredSuggestion()) {
    promptEl.value = promptEl.placeholder;
    height = promptEl.scrollHeight;
    promptEl.value = "";
  }
  promptEl.style.height = `${Math.min(height, 260)}px`;
}

interface PendingFile {
  name: string;
  mediaType: string;
  data: string;
  url: string;
}

const ATTACHABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);
/** Files waiting in the message box, per session, until the message is sent. */
const pendingFiles = new Map<string, PendingFile[]>();

/** The agent's guess at the next message, while it can be offered: the session is idle and the box is empty. */
function offeredSuggestion(): string | null {
  if (!current?.suggestion || running || terminalOpen || promptEl.value) return null;
  return current.suggestion;
}

function acceptSuggestion(): boolean {
  const suggestion = offeredSuggestion();
  if (!suggestion) return false;
  promptEl.value = suggestion;
  promptEl.focus();
  promptEl.setSelectionRange(suggestion.length, suggestion.length);
  saveDraft();
  growPrompt();
  renderControls();
  return true;
}

function attachedFiles(): PendingFile[] {
  return current ? (pendingFiles.get(current.id) ?? []) : [];
}

async function attachFiles(files: Iterable<File>): Promise<void> {
  if (!current) return;
  const sessionId = current.id;
  const list = [...files];
  const refused = list.filter((file) => !ATTACHABLE.has(file.type));
  for (const file of list.filter((file) => ATTACHABLE.has(file.type))) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    const name = file.name && file.name !== "image.png" ? file.name : `Pasted image ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    pendingFiles.set(sessionId, [...(pendingFiles.get(sessionId) ?? []), { name, mediaType: file.type, data, url: URL.createObjectURL(file) }]);
  }
  if (refused.length > 0) footNote.textContent = `Only images and PDFs can be attached: left out ${refused.map((file) => file.name).join(", ")}.`;
  renderAttached();
}

/** The files waiting in the message box, as removable chips. */
function renderAttached(): void {
  const files = attachedFiles();
  attachedEl.hidden = files.length === 0;
  attachedEl.replaceChildren(
    ...files.map((file, index) => {
      const chip = el("div", "attached-file");
      chip.append(file.mediaType.startsWith("image/") ? Object.assign(el("img") as HTMLImageElement, { src: file.url, alt: "" }) : el("span", "file-kind", "PDF"));
      chip.append(el("span", "attached-name", file.name));
      const remove = el("button", "icon-button small", "×");
      remove.type = "button";
      remove.title = `Remove ${file.name}`;
      remove.addEventListener("click", () => {
        if (!current) return;
        URL.revokeObjectURL(file.url);
        pendingFiles.set(current.id, attachedFiles().filter((_, position) => position !== index));
        renderAttached();
      });
      chip.append(remove);
      return chip;
    }),
  );
  renderControls();
}

/** A sent message's attachments: image thumbnails that open full size, and PDFs by name. */
/** Shows an attached image full size over the window, or an attached PDF in the side panel. */
function previewAttachment(name: string, mediaType: string, url: string): void {
  if (!mediaType.startsWith("image/")) {
    const frame = el("iframe") as HTMLIFrameElement;
    frame.src = url;
    frame.title = name;
    const body = el("div", "panel-doc file-view");
    const view = el("div", "file-body");
    view.append(frame);
    body.append(view);
    openPanelTab({ id: `attachment:${url}`, title: name, body });
    return;
  }
  const dialog = el("dialog", "lightbox") as HTMLDialogElement;
  const image = Object.assign(el("img") as HTMLImageElement, { src: url, alt: name });
  dialog.append(image, el("div", "lightbox-name", name));
  dialog.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function attachmentStrip(attachments: Attachment[]): HTMLElement {
  const strip = el("div", "msg-attachments");
  for (const file of attachments) {
    const link = el("a", "msg-attachment") as HTMLAnchorElement;
    link.href = `/api/attachments/${file.path.split("/").pop()}`;
    link.title = file.name;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      previewAttachment(file.name, file.mediaType, link.href);
    });
    if (file.mediaType.startsWith("image/")) link.append(Object.assign(el("img") as HTMLImageElement, { src: link.href, alt: file.name }));
    else link.append(el("span", "file-kind", "PDF"), el("span", "attached-name", file.name));
    strip.append(link);
  }
  return strip;
}

/** Empties the message box once what was in it is on its way. */
function emptyPrompt(): void {
  recallAt = -1;
  prepared.at = 0;
  promptEl.value = "";
  saveDraft();
  footNote.textContent = "";
  growPrompt();
  renderControls();
}

async function submitPrompt(): Promise<void> {
  const text = promptEl.value.trim();
  const files = attachedFiles();
  if (!current || (!text && files.length === 0)) return;
  const handled = files.length === 0 && runCommand(text);
  if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
  emptyPrompt();
  if (handled) return;
  toBottom();
  const sessionId = current.id;
  pendingFiles.delete(sessionId);
  renderAttached();
  try {
    await setToWork(sessionId, "messages", {
      text,
      attachments: files.map(({ name, mediaType, data }) => ({ name, mediaType, data })),
    });
    files.forEach((file) => URL.revokeObjectURL(file.url));
  } catch (error) {
    takeBack(sessionId, text, files, errorText(error));
  }
}

/**
 * Puts a message that could not be sent back into the box of the session it was written in, before what was typed there
 * since, and says so there, and also where the user is by now.
 */
function takeBack(sessionId: string, text: string, files: PendingFile[], why: string): void {
  const isOpen = current?.id === sessionId;
  const typed = isOpen ? promptEl.value : (drafts.get(sessionId) ?? "");
  const whole = [text, typed].filter((part) => part.trim()).join("\n\n");
  keepDraft(sessionId, whole);
  pendingFiles.set(sessionId, [...files, ...(pendingFiles.get(sessionId) ?? [])]);
  if (isOpen) {
    promptEl.value = whole;
    growPrompt();
    renderAttached();
  }
  const named = (title: string) => `Your message to “${title}” was not sent, and is back in its message box. ${why}`;
  tellProblem(sessionId, `Your message was not sent. ${why}`, named, true);
}

attachButton.addEventListener("click", () => attachInput.click());
attachInput.addEventListener("change", () => {
  void attachFiles(attachInput.files ?? []);
  attachInput.value = "";
});
promptEl.addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.files ?? [])];
  if (files.length === 0) return;
  event.preventDefault();
  void attachFiles(files);
});
for (const target of [$("composer"), transcript]) {
  target.addEventListener("dragover", (event) => {
    if (!current || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    $("composer").classList.add("dropping");
  });
  target.addEventListener("dragleave", () => $("composer").classList.remove("dropping"));
  target.addEventListener("drop", (event) => {
    $("composer").classList.remove("dropping");
    if (!current || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    void attachFiles(event.dataTransfer.files);
  });
}

/* Dictation */

type Recognizer = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
const speech = window as unknown as { SpeechRecognition?: new () => Recognizer; webkitSpeechRecognition?: new () => Recognizer };
const NO_DICTATION = "Dictation is not available in this browser. On a Mac, press the microphone key (or Fn twice) to dictate into the box.";
let recognizer: Recognizer | null = null;

function toggleDictation(): void {
  if (recognizer) {
    recognizer.stop();
    return;
  }
  const Recognition = speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
  if (!Recognition) {
    footNote.textContent = NO_DICTATION;
    return;
  }
  const before = promptEl.value ? `${promptEl.value.replace(/\s+$/, "")} ` : "";
  let spoken = "";
  recognizer = new Recognition();
  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.lang = navigator.language || "en-US";
  recognizer.onresult = (event) => {
    let interim = "";
    for (let index = event.resultIndex; index < event.results.length; index++) {
      const result = event.results[index]!;
      if (result.isFinal) spoken += result[0]!.transcript;
      else interim += result[0]!.transcript;
    }
    promptEl.value = before + spoken + interim;
    saveDraft();
    growPrompt();
    renderPrompt();
    prepareTurn(true);
  };
  recognizer.onerror = (event) => {
    footNote.textContent =
      event.message ??
      (event.error === "not-allowed" ? "Microphone access was refused." : event.error === "no-speech" ? "" : event.error === "aborted" ? "" : NO_DICTATION);
  };
  recognizer.onend = () => {
    recognizer = null;
    micButton.classList.remove("listening");
    if (footNote.textContent?.startsWith("Listening")) footNote.textContent = "";
  };
  recognizer.start();
  micButton.classList.add("listening");
  footNote.textContent = "Listening… click the microphone again to stop.";
}

/* Wiring */

document.querySelectorAll<HTMLElement>("[data-icon]").forEach((node) => node.prepend(icon(node.dataset.icon!)));

/** Loads the Claude app's typeface, which the server reads from the Claude app; the system font stays without it. */
for (const [file, style] of [["sans.ttf", "normal"], ["sans-italic.ttf", "italic"]] as const) {
  new FontFace("Claude App Sans", `url(/fonts/${file})`, { weight: "300 800", style, display: "swap" })
    .load()
    .then((face) => document.fonts.add(face))
    .catch(() => {});
}

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void submitPrompt();
});

const PREPARE_EVERY_MS = 30_000;
let prepared = { sessionId: "", at: 0 };
/** The session whose turn ended while this window was in the background. */
let endedUnseen: string | null = null;

/** Has the engine give the turn that the next message starts a head start. */
function prepareTurn(typing: boolean): void {
  if (!current || running) return;
  if (typing) {
    if (!promptEl.value.trim() || (prepared.sessionId === current.id && Date.now() - prepared.at < PREPARE_EVERY_MS)) return;
    prepared = { sessionId: current.id, at: Date.now() };
  }
  void api(`/api/sessions/${current.id}/prepare`, "POST", { typing }).catch(() => {});
}

/** A reply is likely once the user looks at the turn that just ended: now, or when they come back to this window. */
function prepareReply(): void {
  endedUnseen = document.hasFocus() ? null : (current?.id ?? null);
  if (!endedUnseen) prepareTurn(false);
}
addEventListener("focus", () => {
  if (endedUnseen && endedUnseen === current?.id) prepareReply();
  // The user may come back from turning notifications on.
  if (app.notificationsBlocked) void checkNotifyStatus().catch(() => {});
});
promptEl.addEventListener("pointerdown", () => prepareTurn(false));

promptEl.addEventListener("input", () => {
  recallAt = -1;
  saveDraft();
  growPrompt();
  renderPrompt();
  prepareTurn(true);
  updateCommandMenu();
});
promptEl.addEventListener("focus", updateCommandMenu);
promptEl.addEventListener("click", updateCommandMenu);
promptEl.addEventListener("blur", hideCommandMenu);

promptEl.addEventListener("keydown", (event) => {
  if (commandMenuKey(event) || recallKey(event)) {
    event.preventDefault();
  } else if (event.key === "Tab" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    cycleAccess();
  } else if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && acceptSuggestion()) {
    event.preventDefault();
  } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submitPrompt();
  } else if (event.key === "Escape" && running && !promptEl.value) {
    stopTurn();
  }
});

stopButton.addEventListener("click", stopTurn);
quickButton.addEventListener("click", () => {
  quickButton.classList.add("used");
  askQuickly();
});
quickButton.addEventListener("pointerleave", () => quickButton.classList.remove("used"));
suggestHint.addEventListener("mousedown", (event) => event.preventDefault());
suggestHint.addEventListener("click", () => void acceptSuggestion());
let lastScrollTop = 0;
let scrollInputAt = 0;
let scrollbarHeld = false;
const noteScrollInput = () => (scrollInputAt = Date.now());
scroller.addEventListener(
  "wheel",
  (event) => {
    noteScrollInput();
    if (event.deltaY < 0) pinned = false;
  },
  { passive: true },
);
scroller.addEventListener("touchmove", noteScrollInput, { passive: true });
scroller.addEventListener("pointerdown", (event) => {
  if (event.target === scroller) scrollbarHeld = true;
});
window.addEventListener("pointerup", () => (scrollbarHeld = false));
scroller.addEventListener("keydown", (event) => {
  if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) noteScrollInput();
});
document.addEventListener("keydown", (event) => {
  const typing = event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement;
  if (!typing && ["ArrowUp", "PageUp", "Home"].includes(event.key)) drawEarlier();
});
/** The user scrolling up stops the view following new output; coming back to the bottom starts it again. */
scroller.addEventListener("scroll", () => {
  const top = scroller.scrollTop;
  const byUser = scrollbarHeld || Date.now() - scrollInputAt < 1000;
  if (byUser && top < lastScrollTop - 1) pinned = false;
  else if (scroller.scrollHeight - top - scroller.clientHeight < 40) pinned = true;
  lastScrollTop = top;
  jumpButton.hidden = pinned;
  if (reserved) drawAhead();
});
jumpButton.addEventListener("click", toBottom);
$("keys-close").addEventListener("click", () => keysDialog.close());

/** Whether a key goes to a program in a terminal, where Ctrl with a letter has a meaning of its own. */
function inTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm") !== null;
}

/** Opens the next (1) or previous (-1) session in the sidebar's order. */
function stepSession(direction: 1 | -1): void {
  const items = [...document.querySelectorAll<HTMLButtonElement>("#session-list .session-item")];
  const at = items.findIndex((item) => item.getAttribute("aria-current") === "true");
  items[(at + direction + items.length) % items.length]?.click();
}

document.addEventListener(
  "keydown",
  (event) => {
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    let handled = true;
    if (event.ctrlKey && event.code === "Backquote") {
      if (current) toggleTerminal();
    } else if (mod && event.shiftKey && (event.code === "BracketRight" || event.code === "BracketLeft")) {
      stepSession(event.code === "BracketRight" ? 1 : -1);
    } else if (mod && event.shiftKey && key === "n") {
      showFolderDialog();
    } else if (event.metaKey && event.shiftKey && key === "enter") {
      askQuicklyFrom(event.target);
    } else if (mod && event.shiftKey) {
      handled = false;
    } else if (mod && key === "n") {
      $("new-session").click();
    } else if (mod && key === "k") {
      setPane("no-sidebar", false);
      if (searchInput.hidden) $("search-toggle").click();
      else searchInput.focus();
    } else if (mod && key === "j" && (event.metaKey || !inTerminal(event.target))) {
      toggleReport();
    } else if (mod && key === "f" && !event.altKey) {
      if (reportView.hidden) openFind();
    } else if (mod && key === "b") {
      setPane("no-sidebar", !appEl.classList.contains("no-sidebar"));
    } else if (mod && event.key === "\\") {
      togglePanel();
    } else if (mod && event.key === "/") {
      if (keysDialog.open) keysDialog.close();
      else keysDialog.showModal();
    } else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  },
  true,
);
/** For the menus of the Mac app: a key pressed where the focus is, since a shortcut may go by that. */
(window as { __kerflShortcut?: (key: string, shiftKey?: boolean) => void }).__kerflShortcut = (key, shiftKey = false) =>
  (document.activeElement ?? document).dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, metaKey: true, bubbles: true, cancelable: true }));
micButton.addEventListener("click", toggleDictation);
forkButton.addEventListener("click", () => void forkCurrent());
terminalToggle.addEventListener("click", toggleTerminal);
shellToggle.addEventListener("click", openShellTab);
$("terminal-chat").addEventListener("click", hideTerminal);
$("terminal-end").addEventListener("click", () => void endTerminal());
renameButton.addEventListener("click", startRename);
titleEl.addEventListener("click", startRename);
titleInput.addEventListener("blur", () => void finishRename(true));
titleInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") void finishRename(true);
  else if (event.key === "Escape") void finishRename(false);
});

accountSelect.addEventListener("change", () => {
  const target = account(accountSelect.value);
  if (target) void switchAccount(target, false);
});

modelSelect.addEventListener("change", () => {
  if (modelSelect.value !== OTHER_MODEL) return void patchSession({ model: modelSelect.value || null });
  const name = window.prompt("Model name", current?.model ?? "");
  if (name === null) renderSelects();
  else void patchSession({ model: name.trim() || null });
});

effortSelect.addEventListener("change", () => void patchSession({ effort: (effortSelect.value || null) as Session["effort"] }));
accessSelect.addEventListener("change", () => {
  const picked = accessSelect.value;
  if (picked.startsWith(ASK_AGAIN)) void askAgainFor(picked.slice(ASK_AGAIN.length));
  else pickAccess(picked as Session["access"]);
});

/** The modes ⇧Tab steps through, in Claude Code's order; read-only and full access are picked by hand. */
const ACCESS_CYCLE: Session["access"][] = ["ask", "edit", "plan", "auto"];

function cycleAccess(): void {
  if (!current || accessSelect.disabled) return;
  const cycle = ACCESS_CYCLE.filter((access) => access !== "auto" || account(current?.accountId)?.hasAuto !== false);
  pickAccess(cycle[(cycle.indexOf(shownAccess()!) + 1) % cycle.length]!);
}

const narrowWindow = matchMedia("(max-width: 1100px)");

/** Shows or hides the side panel; in a narrow window it opens over the chat, since there is no room beside it. */
function togglePanel(show?: boolean): void {
  if (narrowWindow.matches) appEl.classList.toggle("panel-over", show ?? !appEl.classList.contains("panel-over"));
  else setPane("no-panel", !(show ?? appEl.classList.contains("no-panel")));
}

function setPane(className: "no-sidebar" | "no-panel", hidden: boolean): void {
  appEl.classList.toggle(className, hidden);
  localStorage.setItem(`kerfl.${className}`, hidden ? "1" : "");
  for (const id of ["show-sidebar", "report-sidebar"]) $(id).hidden = !appEl.classList.contains("no-sidebar");
}
const PANE_WIDTHS = {
  sidebar: { min: 200, max: 560, initial: 300 },
  panel: { min: 260, max: 720, initial: 330 },
} as const;
const MAIN_MIN_WIDTH = 420;
type ResizablePane = keyof typeof PANE_WIDTHS;

function paneWidth(pane: ResizablePane): number {
  const saved = Number(localStorage.getItem(`kerfl.${pane}-width`));
  return saved > 0 ? saved : PANE_WIDTHS[pane].initial;
}

/** Sets a side pane's width, kept within its limits and leaving the conversation at least MAIN_MIN_WIDTH wide. */
function setPaneWidth(pane: ResizablePane, width: number, save = true): void {
  const other: ResizablePane = pane === "sidebar" ? "panel" : "sidebar";
  const room = appEl.clientWidth - $(other).offsetWidth - MAIN_MIN_WIDTH;
  const { min, max } = PANE_WIDTHS[pane];
  const next = Math.round(Math.max(min, Math.min(max, room, width)));
  appEl.style.setProperty(`--${pane}-w`, `${next}px`);
  if (save) localStorage.setItem(`kerfl.${pane}-width`, String(next));
}

function makeResizable(handle: HTMLElement, pane: ResizablePane): void {
  const widthAt = (clientX: number) => {
    const box = appEl.getBoundingClientRect();
    return pane === "sidebar" ? clientX - box.left : box.right - clientX;
  };
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    document.body.classList.add("resizing");
  });
  handle.addEventListener("pointermove", (event) => {
    if (handle.hasPointerCapture(event.pointerId)) setPaneWidth(pane, widthAt(event.clientX), false);
  });
  const finish = (event: PointerEvent) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    handle.releasePointerCapture(event.pointerId);
    handle.classList.remove("dragging");
    document.body.classList.remove("resizing");
    setPaneWidth(pane, widthAt(event.clientX));
  };
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
  handle.addEventListener("dblclick", () => setPaneWidth(pane, PANE_WIDTHS[pane].initial));
  handle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = (event.key === "ArrowRight" ? 16 : -16) * (pane === "sidebar" ? 1 : -1);
    setPaneWidth(pane, paneWidth(pane) + step);
  });
}

makeResizable($("sidebar-resizer"), "sidebar");
makeResizable($("panel-resizer"), "panel");
setPaneWidth("sidebar", paneWidth("sidebar"), false);
setPaneWidth("panel", paneWidth("panel"), false);
window.addEventListener("resize", () => {
  setPaneWidth("sidebar", paneWidth("sidebar"), false);
  setPaneWidth("panel", paneWidth("panel"), false);
});

$("hide-sidebar").addEventListener("click", () => setPane("no-sidebar", true));
for (const id of ["show-sidebar", "report-sidebar"]) $(id).addEventListener("click", () => setPane("no-sidebar", false));
$("toggle-panel").addEventListener("click", () => togglePanel());
accountChip.addEventListener("click", () => toggleAccounts());
document.addEventListener("click", (event) => {
  const target = event.target as Node;
  if (!accountsPopover.hidden && !accountsPopover.contains(target) && !accountChip.contains(target)) toggleAccounts(false);
});
narrowWindow.addEventListener("change", () => appEl.classList.remove("panel-over"));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !accountsPopover.hidden) toggleAccounts(false);
  else if (event.key === "Escape" && appEl.classList.contains("panel-over")) appEl.classList.remove("panel-over");
});
/* Keyboard shortcuts */

const findBar = $("find-bar");
const findInput = $<HTMLInputElement>("find-input");
const findCount = $("find-count");
/**
 * Where each match starts. Only those that are marked become a Range: the browser brings every Range up to date at every
 * change to the page, so thousands of them slow down all else.
 */
let findMatches: { node: Text; at: number }[] = [];
let findLength = 0;
let findIndex = 0;
/** Which of the matches each message or step group holds, so those near the screen are found without measuring them all. */
let findBlocks: { block: Element; from: number; to: number }[] = [];
let findFrame = 0;

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };
const highlights = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
const HighlightClass = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

function matchRange({ node, at }: { node: Text; at: number }): Range {
  const range = new Range();
  range.setStart(node, Math.min(at, node.length));
  range.setEnd(node, Math.min(at + findLength, node.length));
  return range;
}

/** Every case-insensitive match of the find box's text in the open conversation, marked and counted. */
function runFind(): void {
  drawEarlier();
  colourWaiting(Number.POSITIVE_INFINITY);
  const needle = findInput.value.toLowerCase();
  findMatches = [];
  findBlocks = [];
  findLength = needle.length;
  if (needle) {
    for (const block of transcript.children) {
      const from = findMatches.length;
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        const haystack = node.data.toLowerCase();
        for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
          findMatches.push({ node, at });
        }
      }
      if (findMatches.length > from) findBlocks.push({ block, from, to: findMatches.length });
    }
  }
  findIndex = Math.min(findIndex, Math.max(findMatches.length - 1, 0));
  showFindMatch();
}

/**
 * Marks the matches on the screen and up to a screen above and below it. WebKit takes over a second for every paint
 * while thousands are marked, so the rest are marked as they come near.
 */
function markMatches(): void {
  cancelAnimationFrame(findFrame);
  findFrame = 0;
  if (!highlights || !HighlightClass || findBar.hidden) return;
  const view = scroller.getBoundingClientRect();
  const near = (rect: DOMRect) => rect.height > 0 && rect.bottom > view.top - view.height && rect.top < view.bottom + view.height;
  const marked = findBlocks
    .filter(({ block }) => near(block.getBoundingClientRect()))
    .flatMap(({ from, to }) => findMatches.slice(from, to).map(matchRange))
    .filter((match) => near(match.getBoundingClientRect()));
  highlights.set("find", new HighlightClass(...marked));
}

function markMatchesSoon(): void {
  if (findMatches.length > 0) findFrame ||= requestAnimationFrame(markMatches);
}

function showFindMatch(): void {
  findCount.textContent = findInput.value ? (findMatches.length ? `${findIndex + 1} of ${findMatches.length}` : "No matches") : "";
  if (!highlights || !HighlightClass) return;
  markMatches();
  const match = findMatches[findIndex];
  if (!match) {
    highlights.delete("find-current");
    return;
  }
  highlights.set("find-current", new HighlightClass(matchRange(match)));
  for (let node = match.node.parentElement; node && node !== transcript; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement) node.open = true;
    if (node.classList.contains("folded")) {
      node.classList.remove("folded");
      const toggle = node.parentElement?.querySelector(".fold-toggle");
      if (toggle) toggle.textContent = "Show less";
    }
  }
  match.node.parentElement?.scrollIntoView({ block: "center" });
}

function stepFind(by: number): void {
  if (findMatches.length === 0) return;
  findIndex = (findIndex + by + findMatches.length) % findMatches.length;
  showFindMatch();
}

function openFind(): void {
  findBar.hidden = false;
  findInput.focus();
  findInput.select();
  runFind();
}

function closeFind(): void {
  findBar.hidden = true;
  findMatches = [];
  findBlocks = [];
  highlights?.delete("find");
  highlights?.delete("find-current");
  promptEl.focus();
}

findInput.addEventListener("input", () => {
  findIndex = 0;
  runFind();
});
findInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    stepFind(event.shiftKey ? -1 : 1);
  } else if (event.key === "Escape") closeFind();
});
$("find-next").addEventListener("click", () => stepFind(1));
$("find-prev").addEventListener("click", () => stepFind(-1));
$("find-close").addEventListener("click", closeFind);
scroller.addEventListener("scroll", markMatchesSoon, { passive: true });
new ResizeObserver(markMatchesSoon).observe(transcript);

setPane("no-sidebar", localStorage.getItem("kerfl.no-sidebar") === "1");
setPane("no-panel", localStorage.getItem("kerfl.no-panel") === "1");

$("search-toggle").addEventListener("click", () => {
  searchInput.hidden = !searchInput.hidden;
  searchInput.value = "";
  if (!searchInput.hidden) searchInput.focus();
  renderSessions();
});
searchInput.addEventListener("input", renderSessions);
searchInput.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  searchInput.hidden = true;
  renderSessions();
});

/** Starts a session in the home folder on the usual account, so starting one asks nothing. */
async function startSession(): Promise<void> {
  const start = usualAccount();
  try {
    const session = await api<Session>("/api/sessions", "POST", { vendor: start?.vendor, accountId: start?.id });
    await refresh();
    await openSession(session.id);
    prepareTurn(false);
  } catch (error) {
    showFolderDialog();
    newError.textContent = errorText(error);
    newError.hidden = false;
  }
}

function showFolderDialog(): void {
  newError.hidden = true;
  pickNewModel(null);
  newDialog.showModal();
}

deleteCancel.addEventListener("click", () => deleteDialog.close());
deleteConfirm.addEventListener("click", () => void confirmDelete());

archiveButton.addEventListener("click", () => {
  if (current) void setArchived(current.id, !current.archivedAt);
});

$("new-session").addEventListener("click", (event) => {
  if (event.shiftKey) showFolderDialog();
  else void startSession();
});

/** Brings the Claude app's open sessions over and says on the button what happened. */
$("claude-app-import").addEventListener("click", async () => {
  const button = $("claude-app-import") as HTMLButtonElement;
  const label = button.lastChild as Text;
  const original = "From Claude app";
  button.disabled = true;
  label.textContent = "Bringing over…";
  try {
    const result = await api<{ opened: number; updated: number; skipped: { title: string; reason: string }[] }>("/api/import/claude-app", "POST");
    const parts = [result.opened && `${result.opened} opened`, result.updated && `${result.updated} updated`, result.skipped.length && `${result.skipped.length} skipped`].filter(Boolean);
    label.textContent = parts.join(", ") || "Nothing new";
    button.title = result.skipped.map((skip) => `${skip.title}: ${skip.reason}`).join("\n") || button.title;
    await refresh();
  } catch (error) {
    label.textContent = errorText(error);
  } finally {
    button.disabled = false;
    setTimeout(() => (label.textContent = original), 5000);
  }
});
newAccount.addEventListener("change", () => {
  renderNewAccountNote();
  pickNewModel(null);
});
$("new-cancel").addEventListener("click", () => newDialog.close());
$("new-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const start = account(newAccount.value);
  try {
    const session = await api<Session>("/api/sessions", "POST", {
      cwd: newCwd.value,
      vendor: start?.vendor,
      accountId: start?.id,
      ...(start?.gateway && newModelPick !== null ? { model: newModelPick || null } : {}),
    });
    newDialog.close();
    await refresh();
    await openSession(session.id);
    prepareTurn(false);
  } catch (error) {
    newError.textContent = errorText(error);
    newError.hidden = false;
  }
});

/* Morning report */

const PRESENCE_KEY = "kerfl.presence";
/** How often a sign of the user is written down; each one is read again by the page's other windows. */
const PRESENCE_EVERY_MS = 10_000;
/** What the report covers when the user opens it before they were ever away. */
const REPORT_FALLBACK_MS = 12 * 60 * 60 * 1000;
/** The open report is read again this long after something changed, and at least this often, since it tells times. */
const REPORT_SETTLE_MS = 2000;
const REPORT_EVERY_MS = 60_000;
/** A start time typed or picked counts once the field has not changed for this long, on Enter, or when the user leaves it. */
const START_SETTLE_MS = 800;
/** How many cards that held a session up the report names, and what it calls those that ask for no tool. */
const CARDS_SHOWN = 6;
const CARD_KINDS: Record<string, string> = { AskUserQuestion: "Question", ExitPlanMode: "Plan" };
const GROUP_DOTS: Record<ReportGroup, string> = { needs_you: "amber", stuck: "red", finished: "green", working: "working" };

const presence = () => readPresence(localStorage.getItem(PRESENCE_KEY));
const keepPresence = (kept: Presence) => localStorage.setItem(PRESENCE_KEY, JSON.stringify(kept));

let presenceNotedAt = 0;

/** Notes that the user is at KerfL, and offers them the report when they were away before. */
function noteUser(event: Event): void {
  // The pointer also crosses KerfL on its way between other windows.
  if (event.type === "pointermove" && !document.hasFocus()) return;
  const now = Date.now();
  if (now - presenceNotedAt < PRESENCE_EVERY_MS) return;
  presenceNotedAt = now;
  const before = presence();
  keepPresence(noteHere(before, now));
  if (isBack(before, now)) void offerReport(true).catch(() => {});
}

/** Shows a line with what the report on the user's last absence holds, until they open it or put it away. */
async function offerReport(justBack: boolean): Promise<void> {
  const read = async (since: number) => api<MorningReport>(`/api/report?since=${since}`);
  let known = presence();
  if (!known?.offered || known.leftAt === null) return;
  let found = await read(known.leftAt);
  if (justBack) {
    const start = known.leftAt;
    known = noteSent(known, found.lastSentAt);
    keepPresence(known);
    if (known.offered && known.leftAt !== start) found = await read(known.leftAt!);
  }
  const offer = known.offered && found.entries.length > 0 && reportView.hidden;
  awayBanner.hidden = !offer;
  if (!offer) return withdrawOffer();
  const text = el("span", "usage-text");
  text.append(el("strong", undefined, "While you were away"), `since ${clock(known.leftAt!)}: ${countWords(found.entries.map((entry) => entry.group))}.`);
  const open = el("button", "button primary", "Open the report");
  open.type = "button";
  open.addEventListener("click", () => openReport());
  const close = iconButton("close", "Not now. The report stays in the sidebar.");
  close.addEventListener("click", withdrawOffer);
  awayBanner.replaceChildren(icon("sunrise"), text, open, close);
}

function withdrawOffer(): void {
  awayBanner.hidden = true;
  const known = presence();
  if (known?.offered) keepPresence({ ...known, offered: false });
}

let report: MorningReport | null = null;
let reportSince = 0;
let reportReads = 0;
let reportSoon: ReturnType<typeof setTimeout> | undefined;
let reportTimer: ReturnType<typeof setInterval> | undefined;
let startSoon: ReturnType<typeof setTimeout> | undefined;
/** Cards shown in the report, by what they are about. They are kept as it is drawn again, with what the user typed or picked. */
let reportCards = new Map<string, HTMLElement>();
/** Leads whose finished sub-sessions the user unfolded. */
const unfoldedLeads = new Set<string>();

/** Shows the report over the open session, which stays as it is underneath. It starts when the user was last away. */
function openReport(since = presence()?.leftAt ?? Date.now() - REPORT_FALLBACK_MS): void {
  withdrawOffer();
  reportSince = since;
  reportView.hidden = false;
  appEl.classList.add("in-report");
  appEl.classList.remove("panel-over");
  $("main").inert = panel.inert = true;
  reportToggle.setAttribute("aria-pressed", "true");
  reportTimer ??= setInterval(() => void readReport(), REPORT_EVERY_MS);
  reportView.focus({ preventScroll: true });
  void readReport();
}

function hideReport(): void {
  if (reportView.hidden) return;
  reportView.hidden = true;
  appEl.classList.remove("in-report");
  $("main").inert = panel.inert = false;
  reportToggle.setAttribute("aria-pressed", "false");
  clearInterval(reportTimer);
  clearTimeout(reportSoon);
  clearTimeout(startSoon);
  reportTimer = reportSoon = undefined;
  report = null;
  reportCards.clear();
  reportList.replaceChildren();
  reportProblem.hidden = reportUnread.hidden = true;
}

function toggleReport(): void {
  if (reportView.hidden) return openReport();
  hideReport();
  showNotesForLater();
  if (current) markSeen(current.id);
  if (!terminalPane) promptEl.focus();
}

/** Reads the open report again in a moment, once for all that changes until then. */
function readReportSoon(): void {
  if (reportView.hidden) return;
  reportSoon ??= setTimeout(() => {
    reportSoon = undefined;
    void readReport();
  }, REPORT_SETTLE_MS);
}

async function readReport(): Promise<void> {
  const reading = ++reportReads;
  try {
    const latest = await api<MorningReport>(`/api/report?since=${reportSince}`);
    if (reading !== reportReads || reportView.hidden) return;
    report = latest;
    reportUnread.hidden = true;
  } catch (error) {
    if (reading !== reportReads || reportView.hidden) return;
    reportUnread.textContent = errorText(error);
    reportUnread.hidden = false;
    return;
  }
  renderReport();
  await readReportFolders(reading);
}

/** Asks git about the folders of the sessions that changed something, one at a time, as it can take a second in a large repository. */
async function readReportFolders(reading: number): Promise<void> {
  const rows = report!.entries.flatMap(({ lead, subs }) => [lead, ...subs]).filter((row) => row.ownFolder || row.filesEdited > 0);
  for (const { id } of rows) {
    const known = folders.get(id);
    const read = await api<{ folder: FolderStatus | null }>(`/api/sessions/${id}/folder`).catch(() => null);
    if (reading !== reportReads || reportView.hidden) return;
    if (!read) continue;
    folders.set(id, read.folder);
    if (folderWords(read.folder) !== folderWords(known ?? null)) renderReport();
  }
}

function reportCard(cards: Map<string, HTMLElement>, key: string, draw: () => HTMLElement): HTMLElement {
  const card = reportCards.get(key) ?? withoutPaths(draw());
  cards.set(key, card);
  return card;
}

/** Turns links to local files into plain text, since a click would look for the file in the session that is open underneath. */
function withoutPaths(node: HTMLElement): HTMLElement {
  node.querySelectorAll("a:not([target])").forEach((link) => link.replaceWith(...link.childNodes));
  return node;
}

function reportText(text: string): HTMLElement {
  const node = el("div", "msg report-words");
  node.append(renderRichText(text));
  return withoutPaths(node);
}

/** The question a lead ended on, with its answers as buttons and a box for another one. */
function reportAsk(id: string, { text, actions }: NonNullable<ReportSession["ask"]>): HTMLElement {
  const box = el("div", "next-step");
  if (text) box.append(el("p", "ask", text));
  if (actions.length > 0) box.append(nextStepButtons(id, actions));
  const own = el("input", "other");
  own.placeholder = actions.length > 0 ? "Something else" : "Your answer";
  own.setAttribute("aria-label", "Your answer");
  own.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && own.value.trim()) void answerNextStep(id, own.value.trim(), box);
  });
  box.append(own);
  return box;
}

function retryButton(id: string): HTMLElement {
  const choices = el("div", "choices");
  const button = el("button", "button", "Retry");
  button.type = "button";
  button.dataset.retry = id;
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await setToWork(id, "retry");
    } catch (error) {
      tellProblem(id, errorText(error));
    }
    void readReport();
  });
  choices.append(button);
  return choices;
}

/** What the user can do about a session without opening it. */
function reportActions(row: ReportSession, cards: Map<string, HTMLElement>): HTMLElement[] {
  const { id, ask } = row;
  return [
    ...row.approvals.map((request) => reportCard(cards, `approval ${request.id}`, () => approvalCard(request))),
    ...(ask ? [reportCard(cards, `ask ${id} ${JSON.stringify(ask)}`, () => reportAsk(id, ask))] : []),
    ...row.proposals.map((item) => reportCard(cards, `proposal ${item.id}`, () => proposalNode(item, id))),
    ...(row.canRetry ? [retryButton(id)] : []),
  ];
}

function reportTime(row: ReportSession): string {
  if (row.group === "working") return row.runningSince === null ? "" : `for ${duration(report!.until - row.runningSince)}`;
  return row.group === "finished" ? clock(row.at) : `since ${clock(row.at)}`;
}

/** The line that names a session and says where it stands; a click opens the session. */
function reportRow(row: ReportSession): HTMLElement {
  const button = el("button", "report-row");
  button.type = "button";
  button.dataset.session = row.id;
  button.title = "Open this session";
  const words = el("span", "grow");
  words.append(el("span", "title", row.title));
  // That it finished is plain from where it stands and from its dot.
  if (row.group !== "finished" || row.stopped || row.archived) words.append(el("span", "state", row.state));
  const waitsForUsage = row.group === "stuck" && app.sessions.some(({ id, usageWait }) => id === row.id && usageWait);
  const stopIsAll = row.stopped && row.group !== "needs_you";
  button.append(el("span", `dot ${waitsForUsage ? "waiting_for_usage" : stopIsAll ? "stopped" : GROUP_DOTS[row.group]}`), words, el("span", "time", reportTime(row)));
  button.addEventListener("click", () => void openSession(row.id));
  return button;
}

/** How long the work took, what it changed and where it ran, in one line; null when none of it is known. */
function reportFacts(row: ReportSession, workedMs: number, filesEdited: number, home: string | null): HTMLElement | null {
  const accounts = row.accounts.length > 0 ? row.accounts : home === null ? [app.sessions.find(({ id }) => id === row.id)?.accountId ?? ""].filter(Boolean) : [];
  const facts = [
    workedMs >= 60_000 ? `worked ${duration(workedMs)}` : "",
    filesEdited > 0 ? `edited ${filesEdited} ${filesEdited === 1 ? "file" : "files"}` : "",
    row.ownFolder || row.filesEdited > 0 ? folderWords(folders.get(row.id) ?? null) : "",
    accounts.length === 1 && accounts[0] === home ? "" : accountWords(accounts.map(accountLabel)),
  ].filter(Boolean);
  return facts.length > 0 ? el("p", "facts", capital(facts.join(" · "))) : null;
}

function reportChecks(row: ReportSession): HTMLElement[] {
  return row.checks.map(({ text, ok }) => {
    const line = el("p", `check ${ok ? "ok" : "open"}`);
    line.append(icon(ok ? "check" : "alert"), el("span", undefined, text));
    return line;
  });
}

/** What to-do lists have for the user to do, each with its explanation and first link. A click on a line opens it in its session. */
function reportForUser(items: (TodoItem & { sessionId: string })[]): HTMLElement | null {
  if (items.length === 0) return null;
  const list = el("ol", "todos");
  for (const item of items) {
    const row = el("li", "needs_user");
    row.dataset.session = item.sessionId;
    const line = todoLine(item, () => void openTodo(item.sessionId, item.text));
    line.title = "Open this in its session";
    // Without an explanation, what there is to look at says more than the line alone.
    const about = item.detail ?? item.files?.map((file) => file.name).join(", ");
    row.append(line, ...present([about ? el("p", "detail", about) : null, item.links?.[0] ? todoLink(item.links[0]) : null]));
    list.append(row);
  }
  return list;
}

const ownForUser = ({ id, forUser }: ReportSession) => reportForUser(forUser.map((item) => ({ ...item, sessionId: id })));

/** What a session's agent said: its recap, and the end of its last reply where the recap does not cover that. */
function reportSaid({ recap, lastWords }: ReportSession): HTMLElement[] {
  return present([recap ? reportText(recap) : null, recap && lastWords ? el("p", "last-reply", "Its last reply:") : null, lastWords ? reportText(lastWords) : null]);
}

/** A sub-session under its lead: where it stands, what it left open, and what the user can do about it. */
function reportSub(row: ReportSession, lead: ReportSession, cards: Map<string, HTMLElement>): HTMLElement {
  const node = el("div", "report-sub");
  const said = row.group === "finished" ? reportSaid(row) : [];
  const home = lead.accounts.at(-1) ?? app.sessions.find(({ id }) => id === lead.id)?.accountId ?? null;
  node.append(...present([reportRow(row), ownForUser(row), ...said, ...reportChecks(row), ...reportActions(row, cards), reportFacts(row, row.workedMs, row.filesEdited, home)]));
  return node;
}

/** A lead session with what it said, what it left open, what it asks of the user, and its sub-sessions. */
function reportEntry({ group, lead, subs, workedMs, filesEdited }: ReportEntry, cards: Map<string, HTMLElement>): HTMLElement {
  const node = el("article", "report-entry");
  node.dataset.group = group;
  node.append(
    ...present([
      reportRow(lead),
      ownForUser(lead),
      ...reportSaid(lead),
      ...reportChecks(lead),
      ...reportActions(lead, cards),
      reportFacts(lead, workedMs, filesEdited, null),
    ]),
  );
  // One that is done, with nothing left open or put away by its lead since, needs no line of its own.
  const settled = subs.filter((sub) => sub.group === "finished" && !sub.stopped && (sub.archived || sub.checks.every(({ ok }) => ok)));
  node.append(...subs.filter((sub) => !settled.includes(sub)).map((sub) => reportSub(sub, lead, cards)));
  if (settled.length === 0) return node;
  const fold = el("details", "report-fold");
  fold.open = unfoldedLeads.has(lead.id);
  fold.addEventListener("toggle", () => (fold.open ? unfoldedLeads.add(lead.id) : unfoldedLeads.delete(lead.id)));
  const summary = el("summary");
  summary.append(icon("chevron"), el("span", "grow", `${settled.length} sub-session${settled.length === 1 ? "" : "s"} done: ${settled.map((sub) => sub.title).join(", ")}`));
  fold.append(summary, ...settled.map((sub) => reportSub(sub, lead, cards)));
  node.append(fold);
  return node;
}

/** A row under the entries that says one thing about a session and opens it. */
function reportLink(sessionId: string, title: string, reason: string): HTMLElement {
  const row = el("button", "attention-row");
  row.type = "button";
  row.dataset.session = sessionId;
  const words = el("span", "grow");
  words.append(el("span", "title", title), el("span", "reason", reason));
  row.append(el("span", "dot"), words);
  row.addEventListener("click", () => void openSession(sessionId));
  return row;
}

/** What has waited since before the report's start, as rows that open the session, each with what lists have for the user under it. */
function earlierRows(earlier: MorningReport["earlier"]): HTMLElement[] {
  if (earlier.length === 0) return [];
  return [
    el("h2", undefined, "Waiting since before that"),
    ...earlier.flatMap(({ id, title, state, at, forUser }) => present([reportLink(id, title, `${state} Since ${when(at)}.`), reportForUser(forUser)])),
  ];
}

/** The macOS permissions that are missing, as on the lists of the sessions that ran into them. */
function permissionRows(permissions: MorningReport["permissions"]): HTMLElement[] {
  if (permissions.length === 0) return [];
  const list = el("ol", "todos");
  list.append(...permissions.map(permissionRow));
  return [el("h2", undefined, "KerfL is missing a macOS permission"), list];
}

/** The sign-ins that have run out, with the same button as above the sessions. */
function signInRows(signIns: MorningReport["signIns"]): HTMLElement[] {
  return signIns.length === 0 ? [] : [el("h2", undefined, signIns.length === 1 ? "A sign-in ran out" : "Sign-ins that ran out"), ...signIns.map(signInRow)];
}

/** The cards that held a session up, each as a row that opens it. The engine's `/api/cards` lists every card. */
function cardRows(cards: MorningReport["cards"]): HTMLElement[] {
  if (cards.length === 0) return [];
  // The command comes last, since a long one is cut off at the edge.
  const rows = cards.slice(0, CARDS_SHOWN).map((card) => reportLink(card.sessionId, card.title, `${cardWords(card)} Asked ${when(card.askedAt)}. ${CARD_KINDS[card.tool] ?? toolTitle(card.tool)}: ${card.summary}`));
  const more = cards.length - rows.length;
  return [el("h2", undefined, "Held up by a card"), ...rows, ...(more > 0 ? [el("p", "more", `And ${more} more before that.`)] : [])];
}

function renderReport(): void {
  if (!report) return;
  const { entries, earlier } = report;
  const cards = new Map<string, HTMLElement>();
  const focused = reportList.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  const groups = (Object.keys(GROUP_TITLES) as ReportGroup[]).flatMap((group) => {
    const inGroup = entries.filter((entry) => entry.group === group);
    return inGroup.length > 0 ? [el("h2", undefined, GROUP_TITLES[group]), ...inGroup.map((entry) => reportEntry(entry, cards))] : [];
  });
  const nothing = el("p", "empty", "No session did anything in that time. Pick an earlier start to see more.");
  showRows(reportList, [...signInRows(report.signIns), ...permissionRows(report.permissions), ...(entries.length > 0 ? groups : [nothing]), ...cardRows(report.cards), ...earlierRows(earlier)]);
  reportCards = cards;
  // A card that is kept moves into the entry drawn anew, which takes the focus from it.
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  $("report-counts").textContent = countWords(entries.map((entry) => entry.group));
  if (document.activeElement !== reportStart) showStart();
  const leftAt = presence()?.leftAt ?? null;
  reportSinceLeft.hidden = leftAt === null || leftAt === reportSince;
}

/** Puts the report's start in the field. Never while the user types there: a browser then forgets the digits typed so far. */
function showStart(): void {
  reportStart.max = fieldTime(Date.now());
  reportStart.value = fieldTime(reportSince);
}

function startReportAt(since: number): void {
  clearTimeout(startSoon);
  reportSince = since;
  showStart();
  void readReport();
}

/** Reads the report from the start in the field, unless that is not a whole time yet, or the one it has. */
function takeStart(): void {
  clearTimeout(startSoon);
  if (reportView.hidden || !reportStart.validity.valid || reportStart.value === fieldTime(reportSince)) return;
  reportSince = new Date(reportStart.value).getTime();
  void readReport();
}

reportToggle.addEventListener("click", toggleReport);
$("report-close").addEventListener("click", toggleReport);
$("report-range").addEventListener("submit", (event) => event.preventDefault());
$("report-range").querySelectorAll<HTMLButtonElement>("[data-hours]").forEach((button) => {
  button.addEventListener("click", () => startReportAt(Date.now() - Number(button.dataset.hours) * 60 * 60 * 1000));
});
reportSinceLeft.addEventListener("click", () => startReportAt(presence()?.leftAt ?? reportSince));
// Each digit typed makes another valid time, such as the year 20 on the way to 2026.
reportStart.addEventListener("input", () => {
  clearTimeout(startSoon);
  startSoon = setTimeout(takeStart, START_SETTLE_MS);
});
// Browsers send no form on Enter in a field for a time.
reportStart.addEventListener("keydown", (event) => {
  if (event.key === "Enter") takeStart();
});
reportStart.addEventListener("blur", () => {
  takeStart();
  showStart();
});
// Before the page's other listeners, so that Esc closes a menu or a dialog over the report and not both.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || reportView.hidden || contextMenu || !accountsPopover.hidden || document.querySelector("dialog[open]")) return;
    if (event.target instanceof HTMLInputElement && event.target !== reportStart && event.target.value) return;
    event.stopPropagation();
    toggleReport();
  },
  true,
);
for (const sign of ["pointermove", "pointerdown", "keydown", "wheel"]) document.addEventListener(sign, noteUser, { capture: true, passive: true });
addEventListener("focus", noteUser);

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
const engineEvents = new EventSource(`/api/events${kerflApp ? "?app=1" : ""}`);
// Also after the engine restarted, which then knows nothing of it.
engineEvents.onopen = () => void checkNotifyStatus().catch(() => {});
engineEvents.onmessage = (message) => {
  if (message.data === "notices") return void showNotices().catch(() => {});
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(stateOnceBack), 150);
};

void refresh(stateOnceBack).then(() => {
  const first = app.sessions.find((session) => session.id === clickedSession) ?? app.sessions[0];
  if (first) void openSession(first.id);
  void offerReport(false).catch(() => {});
});
