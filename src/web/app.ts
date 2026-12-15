import type { AccountStatus, ApprovalDecision, ApprovalRequest, SessionActivity, UiEvent } from "../server/engine.ts";
import type { FolderStatus } from "../server/git.ts";
import type { AgentEvent, Message, Session, ToolCall } from "../server/types.ts";
import { mountTerminal, type TerminalView } from "./terminal.ts";

interface SessionRow extends Session {
  activity: SessionActivity;
  terminal: boolean;
}

interface AppState {
  accounts: AccountStatus[];
  vendors: string[];
  sessions: SessionRow[];
  home: string;
}

interface SessionDetail {
  session: Session;
  messages: Message[];
  toolCalls: ToolCall[];
  approvals: ApprovalRequest[];
  running: boolean;
  terminal: boolean;
  folder: FolderStatus | null;
}

const ICONS: Record<string, string> = {
  sidebar: '<rect x="3" y="4" width="14" height="12" rx="2.5"/><path d="M8 4v12"/>',
  panel: '<rect x="3" y="4" width="14" height="12" rx="2.5"/><path d="M12 4v12"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  search: '<circle cx="9" cy="9" r="5"/><path d="M13 13l4 4"/>',
  pencil: '<path d="M4 16l1-4 8-8 3 3-8 8-4 1z"/>',
  mic: '<rect x="7.5" y="3" width="5" height="9" rx="2.5"/><path d="M4.5 10a5.5 5.5 0 0011 0M10 15.5V18"/>',
  "arrow-up": '<path d="M10 16V4M5 9l5-5 5 5"/>',
  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="2" fill="currentColor" stroke="none"/>',
  chevron: '<path d="M7 5l5 5-5 5"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 014.5 5H8l2 2h5.5A1.5 1.5 0 0117 8.5v6a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 013 14.5z"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="15" r="2"/><circle cx="14" cy="7" r="2"/><path d="M6 7v6M14 9c0 3-8 1-8 4"/>',
  computer: '<rect x="3" y="4" width="14" height="9" rx="1.5"/><path d="M2 16h16"/>',
  clock: '<circle cx="10" cy="10" r="7"/><path d="M10 6v4l3 2"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  copy: '<rect x="7" y="7" width="9" height="9" rx="2"/><path d="M4 13V5a1 1 0 011-1h8"/>',
  diff: '<rect x="3" y="3" width="14" height="14" rx="2"/><path d="M10 6v5M7.5 8.5h5M7.5 14h5"/>',
  task: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M6 8l2 2-2 2M10 12h4"/>',
  terminal: '<rect x="3" y="4" width="14" height="12" rx="2"/><path d="M6 8l2 2-2 2M10 12h4"/>',
};

const MODELS: Record<string, [string, string][]> = {
  claude: [
    ["", "Default model"],
    ["fable", "Fable"],
    ["opus", "Opus"],
    ["sonnet", "Sonnet"],
    ["haiku", "Haiku"],
  ],
  codex: [["", "Default model"]],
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
const transcript = $("transcript");
const scroller = $("scroll");
const banner = $("banner");
const usageBanner = $("usage-banner");
const approvalsEl = $("approvals");
const titleEl = $("session-title");
const titleInput = $<HTMLInputElement>("title-input");
const renameButton = $<HTMLButtonElement>("rename");
const forkButton = $<HTMLButtonElement>("fork");
const terminalToggle = $<HTMLButtonElement>("terminal-toggle");
const terminalView = $("terminal-view");
const terminalHost = $("terminal-host");
const terminalLabel = $("terminal-label");
const statusEl = $("session-status");
const promptEl = $<HTMLTextAreaElement>("prompt");
const sendButton = $<HTMLButtonElement>("send");
const stopButton = $<HTMLButtonElement>("stop");
const micButton = $<HTMLButtonElement>("mic");
const footNote = $("foot-note");
const accountSelect = $<HTMLSelectElement>("account-select");
const modelSelect = $<HTMLSelectElement>("model-select");
const effortSelect = $<HTMLSelectElement>("effort-select");
const accessSelect = $<HTMLSelectElement>("access-select");
const panel = $("panel");
const newDialog = $<HTMLDialogElement>("new-dialog");
const newCwd = $<HTMLInputElement>("new-cwd");
const newAccount = $<HTMLSelectElement>("new-account");
const newError = $("new-error");

let app: AppState = { accounts: [], vendors: [], sessions: [], home: "" };
let current: Session | null = null;
let folder: FolderStatus | null = null;
let running = false;
let terminalOpen = false;
let terminalPane: TerminalView | null = null;
let source: EventSource | null = null;
let liveText: HTMLElement | null = null;
let approvals: ApprovalRequest[] = [];
let workingSince = 0;
let workingTimer: ReturnType<typeof setInterval> | undefined;
const workingEl = el("div", "working");
const toolRows = new Map<string, HTMLElement>();
const dismissedUsage = new Set<string>();
const collapsedGroups = storedSet("kerfl.collapsedGroups");
const collapsedSessions = storedSet("kerfl.collapsedSessions");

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

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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

function shortPath(path: string): string {
  return app.home && path.startsWith(app.home) ? `~${path.slice(app.home.length)}` : path;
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
  if (status.usage?.utilization != null) return `${Math.round(status.usage.utilization * 100)}% of ${windowName(status.usage.window)} limit`;
  return "ready";
}

/* Sidebar */

function sessionItem(session: SessionRow, depth: number, children: SessionRow[]): HTMLElement {
  const item = el("button", "session-item");
  item.type = "button";
  item.style.paddingLeft = `${10 + depth * 18}px`;
  item.setAttribute("aria-current", String(session.id === current?.id));
  item.append(el("span", "title", session.title));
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
    dot.title = session.activity === "working" ? "Working" : session.activity === "waiting_for_approval" ? "Needs your approval" : "Needs a model choice";
    item.append(dot);
  }
  item.addEventListener("click", () => void openSession(session.id));
  item.addEventListener("dblclick", () => void openSession(session.id).then(startRename));
  return item;
}

function sessionRows(session: SessionRow, depth: number): HTMLElement[] {
  const children = app.sessions.filter((candidate) => candidate.parentId === session.id).sort((a, b) => a.createdAt - b.createdAt);
  const open = !collapsedSessions.has(session.id);
  return [sessionItem(session, depth, children), ...(open ? children.flatMap((child) => sessionRows(child, depth + 1)) : [])];
}

/** Sessions the user started, grouped by working folder; sub-sessions nest under the session that started them. */
function renderSessions(): void {
  const query = searchInput.hidden ? "" : searchInput.value.trim().toLowerCase();
  if (app.sessions.length === 0) {
    sessionList.replaceChildren(el("p", "empty", "No sessions yet."));
    return;
  }
  if (query) {
    const matches = app.sessions.filter((session) => session.title.toLowerCase().includes(query));
    sessionList.replaceChildren(...(matches.length > 0 ? matches.map((session) => sessionItem(session, 0, [])) : [el("p", "empty", "No matches.")]));
    return;
  }
  const ids = new Set(app.sessions.map((session) => session.id));
  const groups = new Map<string, SessionRow[]>();
  for (const root of app.sessions.filter((session) => !session.parentId || !ids.has(session.parentId))) {
    groups.set(root.cwd, [...(groups.get(root.cwd) ?? []), root]);
  }
  const nodes: HTMLElement[] = [];
  for (const [cwd, roots] of groups) {
    const open = !collapsedGroups.has(cwd);
    const head = el("button", "group-head");
    head.type = "button";
    head.title = shortPath(cwd);
    head.setAttribute("aria-expanded", String(open));
    head.append(el("span", undefined, baseName(cwd)), icon("chevron"));
    head.addEventListener("click", () => {
      toggleStored(collapsedGroups, "kerfl.collapsedGroups", cwd);
      renderSessions();
    });
    nodes.push(head);
    if (open) nodes.push(...roots.flatMap((root) => sessionRows(root, 0)));
  }
  sessionList.replaceChildren(...nodes);
}

function renderAccountChip(): void {
  const status = account(current?.accountId) ?? app.accounts[0];
  if (!status) {
    accountChip.replaceChildren();
    return;
  }
  const who = el("span", "who", status.label);
  if (status.plan) who.append(el("span", "plan", ` · ${capital(status.plan)}`));
  accountChip.replaceChildren(el("span", "avatar", status.label[0] ?? "?"), who);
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

function accountOptions(select: HTMLSelectElement, selected: string | null): void {
  const options = app.accounts
    .filter((status) => app.vendors.includes(status.vendor))
    .map((status): [string, string] => [status.id, status.availability === "ok" ? status.label : `${status.label} (${usageText(status)})`]);
  fillSelect(select, options, selected ?? "");
}

function renderSelects(): void {
  accountOptions(accountSelect, current?.accountId ?? null);
  accountOptions(newAccount, newAccount.value || app.accounts[0]?.id || null);
  const models = [...(MODELS[current?.vendor ?? ""] ?? [["", "Default model"]])] as [string, string][];
  if (current?.model && !models.some(([value]) => value === current?.model)) models.push([current.model, current.model]);
  fillSelect(modelSelect, [...models, [OTHER_MODEL, "Other…"]], current?.model ?? "");
  effortSelect.value = current?.effort ?? "";
  if (current) accessSelect.value = current.access;
}

function renderControls(): void {
  titleEl.textContent = current?.title ?? "No session open";
  renameButton.hidden = !current;
  forkButton.hidden = !current;
  terminalToggle.hidden = !current;
  terminalToggle.disabled = running && !terminalOpen;
  terminalToggle.classList.toggle("active", Boolean(terminalPane));
  terminalToggle.title = terminalPane ? "Show the chat" : terminalOpen ? "Show the terminal" : `Open in ${appName()} (terminal)`;
  terminalView.hidden = !terminalPane;
  $("main").classList.toggle("in-terminal", Boolean(terminalPane));
  terminalLabel.textContent = current ? `${appName()} · ${accountLabel(current.accountId)} · ${shortPath(current.cwd)}` : "";
  statusEl.textContent = !current || !running ? "" : approvals.length > 0 ? "Waiting for your approval" : "Working";
  promptEl.disabled = !current || terminalOpen;
  promptEl.placeholder = !current
    ? "Open or start a session"
    : terminalOpen
      ? "This session is open in the terminal. Type there, or end the terminal."
      : running
        ? "Working… type /btw to ask a side question"
        : "Ask for something, or type / for commands";
  sendButton.hidden = running && !promptEl.value.trim();
  stopButton.hidden = !running || Boolean(promptEl.value.trim());
  sendButton.disabled = !current;
  micButton.disabled = !current;
  accountSelect.disabled = !current || running || terminalOpen;
  modelSelect.disabled = !current;
  effortSelect.disabled = !current;
  accessSelect.disabled = !current;
  renderSelects();
  renderWorking();
  renderUsageBanner();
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

async function patchSession(patch: Partial<Pick<Session, "title" | "model" | "effort" | "access">>): Promise<void> {
  if (!current) return;
  try {
    current = await api<Session>(`/api/sessions/${current.id}`, "PATCH", patch);
  } catch (error) {
    note(errorText(error));
  }
  renderControls();
}

/* Transcript */

function inline(target: HTMLElement, text: string): void {
  const pattern = /(`[^`\n]+`)|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]+)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    target.append(text.slice(last, match.index));
    if (match[1]) target.append(el("code", undefined, match[1].slice(1, -1)));
    else if (match[2]) target.append(el("strong", undefined, match[2]));
    else {
      const link = el("a", undefined, match[3] ?? match[5]);
      link.href = match[4] ?? match[5]!;
      link.target = "_blank";
      link.rel = "noreferrer";
      target.append(link);
    }
    last = match.index + match[0].length;
  }
  target.append(text.slice(last));
}

function codeBlock(code: string): HTMLElement {
  const block = el("div", "codeblock");
  const pre = el("pre");
  pre.append(el("code", undefined, code));
  const copy = iconButton("copy", "Copy", "icon-button copy");
  copy.addEventListener("click", () => void navigator.clipboard.writeText(code));
  block.append(pre, copy);
  return block;
}

/** Renders the Markdown agents use most: code fences, headings, lists, bold, inline code and links. */
function renderRichText(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  text.split(/```[^\n]*\n?/).forEach((part, index) => {
    if (index % 2 === 1) {
      fragment.append(codeBlock(part.replace(/\n$/, "")));
      return;
    }
    let paragraph: string[] = [];
    let list: HTMLElement | null = null;
    const flush = () => {
      if (paragraph.length > 0) {
        const p = el("p");
        inline(p, paragraph.join("\n"));
        fragment.append(p);
        paragraph = [];
      }
    };
    for (const line of part.split("\n")) {
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      const item = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(line);
      if (item) {
        flush();
        const tag = /\d/.test(item[1]!) ? "ol" : "ul";
        if (!list || list.tagName.toLowerCase() !== tag) {
          list = el(tag);
          fragment.append(list);
        }
        const li = el("li");
        inline(li, item[2]!);
        list.append(li);
        continue;
      }
      list = null;
      if (heading) {
        flush();
        const h = el(heading[1]!.length <= 2 ? "h3" : "h4");
        inline(h, heading[2]!);
        fragment.append(h);
      } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flush();
        fragment.append(el("hr"));
      } else if (!line.trim()) {
        flush();
      } else {
        paragraph.push(line);
      }
    }
    flush();
  });
  return fragment;
}

function messageNode(message: Message): HTMLElement {
  const node = el("div", `msg ${message.role}`);
  if (message.role === "assistant") node.append(renderRichText(message.text));
  else if (message.role === "note") node.append(el("div", "who", "From another session"), renderRichText(message.text));
  else node.textContent = message.text;
  node.dataset.seq = String(message.seq);
  return node;
}

function toolNode(name: string, summary: string): HTMLDetailsElement {
  const node = el("details", "tool");
  const head = el("summary");
  head.append(el("b", undefined, name), ` ${summary}`);
  node.append(head, el("pre"));
  return node;
}

function setToolResult(node: HTMLElement, ok: boolean | null, result: string | null): void {
  if (ok === false) node.classList.add("failed");
  node.querySelector("pre")!.textContent = result || (ok === null ? "No result was recorded." : "(no output)");
}

/** Adds a node at the end of the transcript, above the working line while a turn is running. */
function addNode(node: HTMLElement): void {
  if (workingEl.isConnected) transcript.insertBefore(node, workingEl);
  else transcript.append(node);
  scroller.scrollTop = scroller.scrollHeight;
}

function note(text: string): void {
  addNode(el("div", "msg system", text));
}

function renderWorking(): void {
  if (!running) {
    workingEl.remove();
    clearInterval(workingTimer);
    workingTimer = undefined;
    workingSince = 0;
    return;
  }
  if (!workingSince) workingSince = Date.now();
  const seconds = Math.floor((Date.now() - workingSince) / 1000);
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const dots = el("span", "dots");
  dots.append(el("i"), el("i"), el("i"));
  workingEl.replaceChildren(dots, el("span", undefined, `${approvals.length > 0 ? "Waiting for your approval" : "Working"} · ${elapsed}`));
  if (!workingEl.isConnected) transcript.append(workingEl);
  workingTimer ??= setInterval(renderWorking, 1000);
}

/* Approvals and notices */

function renderApprovals(): void {
  approvalsEl.hidden = approvals.length === 0;
  approvalsEl.replaceChildren(
    ...approvals.map((request) => {
      const card = el("div", "approval");
      const question = el("p");
      question.append("Allow ", el("b", undefined, request.tool), "?");
      const choices = el("div", "choices");
      const choice = (label: string, decision: ApprovalDecision, className: string) => {
        const button = el("button", className, label);
        button.type = "button";
        button.addEventListener("click", () => void answerApproval(request.id, decision));
        choices.append(button);
      };
      choice("Allow", "allow", "button primary");
      if (request.canAlwaysAllow) choice(`Always allow ${request.tool} here`, "allow_always", "button");
      choice("Deny", "deny", "button");
      card.append(question, el("pre", undefined, request.detail), choices);
      return card;
    }),
  );
  renderControls();
}

async function answerApproval(id: string, decision: ApprovalDecision): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/approvals/${id}`, "POST", { decision });
  } catch (error) {
    note(errorText(error));
  }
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

/** Warns above the message box when the session's account is close to, or past, a usage limit. */
function renderUsageBanner(): void {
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
  usageBanner.replaceChildren(icon("clock"), el("strong", undefined, headline), el("span", undefined, detail), el("span", "spacer"), close);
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
  return card;
}

function renderPanel(): void {
  const sections: HTMLElement[] = [];
  if (current) {
    const session = current;
    const rows = [panelRow("computer", "This computer"), panelRow("folder", shortPath(session.cwd))];
    const branch = folder?.branch ?? session.branch;
    if (branch) rows.push(panelRow("branch", branch));
    const parent = app.sessions.find((candidate) => candidate.id === session.parentId);
    if (parent) {
      const link = el("button", "panel-row");
      link.type = "button";
      link.append(icon("task"), el("span", "grow", `Sub-session of ${parent.title}`));
      link.addEventListener("click", () => void openSession(parent.id));
      rows.push(link);
    }
    sections.push(panelSection("Environment", ...rows));

    if (!folder) {
      sections.push(panelSection("Changes", panelRow("diff", "Not a git repository")));
    } else if (folder.filesChanged === 0) {
      sections.push(panelSection("Changes", panelRow("diff", "No uncommitted changes")));
    } else {
      const tail = el("span");
      tail.append(el("span", "added", `+${folder.linesAdded}`), " ", el("span", "removed", `−${folder.linesRemoved}`));
      sections.push(panelSection("Changes", panelRow("diff", `${folder.filesChanged} file${folder.filesChanged === 1 ? "" : "s"}`, tail)));
    }

    const children = app.sessions.filter((candidate) => candidate.parentId === session.id);
    if (children.length > 0) {
      sections.push(
        panelSection(
          "Sub-sessions",
          ...children.map((child) => {
            const row = el("button", "panel-row");
            row.type = "button";
            row.append(icon("task"), el("span", "grow", child.title));
            if (child.activity !== "idle") row.append(el("span", `dot ${child.activity}`));
            row.addEventListener("click", () => void openSession(child.id));
            return row;
          }),
        ),
      );
    }
  }
  sections.push(panelSection(accountsHeading(), ...app.accounts.map(accountCard)));
  panel.replaceChildren(...sections);
}

/* Live events */

function onAgentEvent(event: AgentEvent): void {
  if (event.type === "text") {
    if (!liveText) {
      liveText = el("div", "msg assistant");
      addNode(liveText);
    }
    liveText.append(renderRichText(event.text));
    scroller.scrollTop = scroller.scrollHeight;
  } else if (event.type === "tool") {
    liveText = null;
    const row = toolNode(event.name, event.summary);
    toolRows.set(event.id, row);
    addNode(row);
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
    if (event.message.role === "assistant") {
      transcript.querySelectorAll(".msg.assistant:not([data-seq])").forEach((node) => node.remove());
      liveText = null;
    }
    addNode(messageNode(event.message));
  } else if (event.kind === "state") {
    const finished = running && !event.running;
    current = event.session;
    running = event.running;
    if (event.terminal !== undefined) terminalOpen = event.terminal;
    if (running) banner.hidden = true;
    renderControls();
    if (finished) void refreshFolder();
  } else if (event.kind === "accounts") {
    app.accounts = event.accounts;
    renderControls();
  } else if (event.kind === "approval") {
    approvals = [...approvals.filter((request) => request.id !== event.request.id), event.request];
    renderApprovals();
  } else if (event.kind === "approval_resolved") {
    approvals = approvals.filter((request) => request.id !== event.id);
    renderApprovals();
  } else if (event.kind === "needs_switch") {
    showSwitchBanner(event.detail, event.options);
  }
}

/* Actions */

async function switchAccount(target: Pick<AccountStatus, "id" | "vendor">, pickUp: boolean): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/switch`, "POST", { vendor: target.vendor, accountId: target.id, pickUp });
    banner.hidden = true;
  } catch (error) {
    note(errorText(error));
    renderSelects();
  }
}

async function refreshFolder(): Promise<void> {
  if (!current) return;
  const id = current.id;
  const data = await api<SessionDetail>(`/api/sessions/${id}`);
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
function showTerminal(): void {
  if (!current || terminalPane) return;
  const id = current.id;
  terminalOpen = true;
  terminalView.hidden = false;
  $("main").classList.add("in-terminal");
  terminalPane = mountTerminal(terminalHost, id, (problem) => {
    if (current?.id !== id) return;
    hideTerminal();
    scroller.scrollTop = scroller.scrollHeight;
    if (!problem) return;
    note(problem);
    void refreshFolder();
  });
  renderControls();
  terminalPane.focus();
}

function toggleTerminal(): void {
  if (terminalPane) hideTerminal();
  else showTerminal();
}

async function endTerminal(): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/terminal`, "DELETE", {});
  } catch (error) {
    note(errorText(error));
  }
}

async function openSession(id: string): Promise<void> {
  source?.close();
  const data = await api<SessionDetail>(`/api/sessions/${id}`);
  terminalPane?.dispose();
  terminalPane = null;
  terminalHost.replaceChildren();
  current = data.session;
  folder = data.folder;
  running = data.running;
  terminalOpen = data.terminal;
  workingSince = 0;
  liveText = null;
  toolRows.clear();
  banner.hidden = true;
  approvals = data.approvals;
  void finishRename(false);
  const nodes: HTMLElement[] = [];
  const calls = [...data.toolCalls];
  const addCallsUpTo = (seq: number) => {
    while (calls.length > 0 && calls[0]!.afterSeq <= seq) {
      const call = calls.shift()!;
      const node = toolNode(call.name, call.summary);
      setToolResult(node, call.ok, call.result);
      nodes.push(node);
    }
  };
  for (const message of data.messages) {
    addCallsUpTo(message.seq - 1);
    nodes.push(messageNode(message));
  }
  addCallsUpTo(Number.POSITIVE_INFINITY);
  transcript.replaceChildren(...nodes);
  renderApprovals();
  source = new EventSource(`/api/sessions/${id}/events`);
  source.onmessage = (message) => onUiEvent(JSON.parse(message.data) as UiEvent);
  renderSessions();
  renderControls();
  scroller.scrollTop = scroller.scrollHeight;
  if (terminalOpen) showTerminal();
  else promptEl.focus();
}

async function refresh(): Promise<void> {
  app = await api<AppState>("/api/state");
  const mine = app.sessions.find((session) => session.id === current?.id);
  if (mine && current && titleInput.hidden) current = { ...current, title: mine.title };
  renderSessions();
  renderControls();
}

async function forkCurrent(): Promise<void> {
  if (!current) return;
  try {
    const copy = await api<Session>(`/api/sessions/${current.id}/fork`, "POST");
    await refresh();
    await openSession(copy.id);
  } catch (error) {
    note(errorText(error));
  }
}

/** Asks a question on the side: the answer shows in a card and is not added to the session. */
async function askOnTheSide(question: string): Promise<void> {
  if (!current) return;
  const card = el("div", "side-answer");
  const close = iconButton("close", "Dismiss", "icon-button close");
  close.addEventListener("click", () => card.remove());
  const body = el("div", "msg", "Thinking…");
  card.append(close, el("div", "who", "Side question · not added to the session"), el("p", "question", question), body);
  addNode(card);
  try {
    const reply = await api<{ answer: string }>(`/api/sessions/${current.id}/side-question`, "POST", { text: question });
    body.replaceChildren(renderRichText(reply.answer));
  } catch (error) {
    body.textContent = errorText(error);
  }
}

/** Handles the commands KerfL answers itself; returns false for anything that should go to the agent. */
function runCommand(text: string): boolean {
  const [, name, rest = ""] = /^\/(\w+)\s*([\s\S]*)$/.exec(text) ?? [];
  const argument = rest.trim();
  if (name === "btw" && argument) void askOnTheSide(argument);
  else if (name === "fork") void forkCurrent();
  else if (name === "terminal") showTerminal();
  else if (name === "stop") stopTurn();
  else if (name === "rename") argument ? void patchSession({ title: argument }) : startRename();
  else if (name === "model") void patchSession({ model: argument || null });
  else if (name === "effort" && (argument === "" || [...effortSelect.options].some((option) => option.value === argument))) {
    void patchSession({ effort: (argument || null) as Session["effort"] });
  } else return false;
  return true;
}

function stopTurn(): void {
  if (current && running) void api(`/api/sessions/${current.id}/stop`, "POST").catch((error) => note(errorText(error)));
}

function growPrompt(): void {
  promptEl.style.height = "auto";
  promptEl.style.height = `${Math.min(promptEl.scrollHeight, 260)}px`;
}

async function submitPrompt(): Promise<void> {
  const text = promptEl.value.trim();
  if (!current || !text) return;
  const handled = runCommand(text);
  if (!handled && running) {
    footNote.textContent = "Still working. Stop the turn first, or start with /btw to ask a side question.";
    return;
  }
  promptEl.value = "";
  footNote.textContent = "";
  growPrompt();
  renderControls();
  if (handled) return;
  try {
    await api(`/api/sessions/${current.id}/messages`, "POST", { text });
  } catch (error) {
    promptEl.value = text;
    note(errorText(error));
  }
}

/* Dictation */

type Recognizer = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
const speech = window as unknown as { SpeechRecognition?: new () => Recognizer; webkitSpeechRecognition?: new () => Recognizer };
/** Set by the KerfL Mac app, whose window hands dictation to macOS instead of the browser's speech service. */
const nativeApp = (window as unknown as { kerflApp?: { dictate(): void } }).kerflApp;
const NO_DICTATION = "Dictation is not available in this browser. On a Mac, press the microphone key (or Fn twice) to dictate into the box.";
let recognizer: Recognizer | null = null;

function toggleDictation(): void {
  if (recognizer) {
    recognizer.stop();
    return;
  }
  if (nativeApp) {
    promptEl.focus();
    nativeApp.dictate();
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
    growPrompt();
    renderControls();
  };
  recognizer.onerror = (event) => {
    footNote.textContent =
      event.error === "not-allowed" ? "Microphone access was refused." : event.error === "no-speech" ? "" : event.error === "aborted" ? "" : NO_DICTATION;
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

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void submitPrompt();
});

promptEl.addEventListener("input", () => {
  growPrompt();
  renderControls();
});

promptEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submitPrompt();
  } else if (event.key === "Escape" && running && !promptEl.value) {
    stopTurn();
  }
});

stopButton.addEventListener("click", stopTurn);
micButton.addEventListener("click", toggleDictation);
forkButton.addEventListener("click", () => void forkCurrent());
terminalToggle.addEventListener("click", toggleTerminal);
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
accessSelect.addEventListener("change", () => void patchSession({ access: accessSelect.value as Session["access"] }));

function setPane(className: "no-sidebar" | "no-panel", hidden: boolean): void {
  appEl.classList.toggle(className, hidden);
  localStorage.setItem(`kerfl.${className}`, hidden ? "1" : "");
  $("show-sidebar").hidden = !appEl.classList.contains("no-sidebar");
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
$("show-sidebar").addEventListener("click", () => setPane("no-sidebar", false));
$("toggle-panel").addEventListener("click", () => setPane("no-panel", !appEl.classList.contains("no-panel")));
accountChip.addEventListener("click", () => setPane("no-panel", false));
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

$("new-session").addEventListener("click", () => {
  newError.hidden = true;
  if (!newCwd.value && current) newCwd.value = shortPath(current.cwd);
  newDialog.showModal();
});
$("new-cancel").addEventListener("click", () => newDialog.close());
$("new-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const start = account(newAccount.value);
  try {
    const session = await api<Session>("/api/sessions", "POST", { cwd: newCwd.value, vendor: start?.vendor, accountId: start?.id });
    newDialog.close();
    await refresh();
    await openSession(session.id);
  } catch (error) {
    newError.textContent = errorText(error);
    newError.hidden = false;
  }
});

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
new EventSource("/api/events").onmessage = () => {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), 150);
};

void refresh().then(() => {
  const first = app.sessions[0];
  if (first) void openSession(first.id);
});
