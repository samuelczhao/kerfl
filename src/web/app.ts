import type { AccountStatus, ApprovalDecision, ApprovalRequest, SessionActivity, UiEvent } from "../server/engine.ts";
import type { AgentEvent, Message, Session, ToolCall } from "../server/types.ts";

interface SessionRow extends Session {
  activity: SessionActivity;
}

interface AppState {
  accounts: AccountStatus[];
  vendors: string[];
  sessions: SessionRow[];
  home: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const sessionList = $("session-list");
const accountsPanel = $("accounts");
const transcript = $("transcript");
const banner = $("banner");
const approvalsEl = $("approvals");
const titleEl = $("session-title");
const cwdEl = $("session-cwd");
const statusEl = $("session-status");
const promptEl = $<HTMLTextAreaElement>("prompt");
const sendButton = $<HTMLButtonElement>("send");
const stopButton = $<HTMLButtonElement>("stop");
const accountSelect = $<HTMLSelectElement>("account-select");
const accessSelect = $<HTMLSelectElement>("access-select");
const newDialog = $<HTMLDialogElement>("new-dialog");
const newCwd = $<HTMLInputElement>("new-cwd");
const newAccount = $<HTMLSelectElement>("new-account");
const newError = $("new-error");

let app: AppState = { accounts: [], vendors: [], sessions: [], home: "" };
let current: Session | null = null;
let running = false;
let source: EventSource | null = null;
let liveText: HTMLElement | null = null;
let approvals: ApprovalRequest[] = [];
const toolRows = new Map<string, HTMLElement>();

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

function accountLabel(accountId: string | null): string {
  return app.accounts.find((account) => account.id === accountId)?.label ?? accountId ?? "";
}

function shortPath(path: string): string {
  return app.home && path.startsWith(app.home) ? `~${path.slice(app.home.length)}` : path;
}

function describeAvailability(account: AccountStatus): string {
  if (account.availability === "logged_out") return "not logged in";
  if (account.availability === "limited") {
    return account.limitedUntil ? `out until ${new Date(account.limitedUntil).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "out of usage";
  }
  if (account.usage?.utilization != null) return `${Math.round(account.usage.utilization * 100)}% of ${account.usage.window.replaceAll("_", " ")} limit`;
  return "ready";
}

function renderAccounts(): void {
  accountsPanel.replaceChildren(
    ...app.accounts.map((account) => {
      const box = el("div", "account");
      const row = el("div", "account-row");
      row.append(el("span", undefined, account.label), el("span", `account-state ${account.availability}`, describeAvailability(account)));
      box.append(row);
      const used = account.availability === "limited" ? 1 : account.usage?.utilization;
      if (used != null) {
        const meter = el("div", "meter");
        const fill = el("span", used >= 1 ? "full" : used >= 0.8 ? "high" : "");
        fill.style.width = `${Math.min(100, Math.round(used * 100))}%`;
        meter.append(fill);
        box.append(meter);
      }
      return box;
    }),
  );
  renderAccountSelect();
}

function accountOptions(select: HTMLSelectElement, selected: string | null): void {
  select.replaceChildren(
    ...app.accounts
      .filter((account) => app.vendors.includes(account.vendor))
      .map((account) => {
        const suffix = account.availability === "ok" ? "" : ` (${describeAvailability(account)})`;
        const option = el("option", undefined, `${account.label}${suffix}`);
        option.value = account.id;
        option.selected = account.id === selected;
        return option;
      }),
  );
}

function renderAccountSelect(): void {
  accountOptions(accountSelect, current?.accountId ?? null);
  accountOptions(newAccount, newAccount.value || app.accounts[0]?.id || null);
}

const ACTIVITY_LABEL: Record<SessionActivity, string> = {
  working: "Working",
  idle: "",
  waiting_for_model_choice: "Needs a model choice",
  waiting_for_approval: "Needs your approval",
};

/** Sessions in sidebar order: each user-started session followed by its sub-sessions, nested by depth. */
function sessionTree(): { session: SessionRow; depth: number }[] {
  const ids = new Set(app.sessions.map((session) => session.id));
  const ordered: { session: SessionRow; depth: number }[] = [];
  const visit = (session: SessionRow, depth: number) => {
    ordered.push({ session, depth });
    app.sessions
      .filter((candidate) => candidate.parentId === session.id)
      .sort((a, b) => a.createdAt - b.createdAt)
      .forEach((child) => visit(child, depth + 1));
  };
  app.sessions.filter((session) => !session.parentId || !ids.has(session.parentId)).forEach((root) => visit(root, 0));
  return ordered;
}

function renderSessions(): void {
  if (app.sessions.length === 0) {
    sessionList.replaceChildren(el("p", "empty", "No sessions yet."));
    return;
  }
  sessionList.replaceChildren(
    ...sessionTree().map(({ session, depth }) => {
      const button = el("button", "session-item");
      button.type = "button";
      button.style.paddingLeft = `${10 + depth * 16}px`;
      button.setAttribute("aria-current", String(session.id === current?.id));
      const title = el("span", "title");
      if (session.activity !== "idle") {
        const dot = el("span", `dot ${session.activity}`);
        dot.title = ACTIVITY_LABEL[session.activity];
        title.append(dot);
      }
      title.append(session.title);
      const where = session.branch ?? shortPath(session.cwd);
      button.append(title, el("span", "meta", `${accountLabel(session.accountId)} · ${where}`));
      button.addEventListener("click", () => void openSession(session.id));
      return button;
    }),
  );
}

function renderHeader(): void {
  titleEl.textContent = current?.title ?? "No session open";
  const parent = current?.parentId ? app.sessions.find((session) => session.id === current?.parentId) : null;
  cwdEl.textContent = current
    ? [shortPath(current.cwd), current.branch, parent ? `sub-session of "${parent.title}"` : null].filter(Boolean).join(" · ")
    : "";
  statusEl.className = running ? "running" : "";
  const doing = approvals.length > 0 ? "is waiting for your approval" : "is working";
  statusEl.textContent = current ? (running ? `${accountLabel(current.accountId)} ${doing}` : accountLabel(current.accountId)) : "";
  const idle = Boolean(current) && !running;
  promptEl.disabled = !current;
  sendButton.disabled = !idle;
  accountSelect.disabled = !idle;
  accessSelect.disabled = !idle;
  stopButton.hidden = !running;
  if (current) accessSelect.value = current.access;
}

/** Renders fenced code blocks and inline code; everything else stays plain text. */
function renderRichText(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  text.split(/```[^\n]*\n?/).forEach((part, index) => {
    if (index % 2 === 1) {
      const pre = el("pre");
      pre.append(el("code", undefined, part.replace(/\n$/, "")));
      fragment.append(pre);
      return;
    }
    for (const paragraph of part.split(/\n{2,}/)) {
      if (!paragraph.trim()) continue;
      const p = el("p");
      paragraph.split(/(`[^`\n]+`)/).forEach((piece) => {
        if (piece.length > 2 && piece.startsWith("`") && piece.endsWith("`")) p.append(el("code", undefined, piece.slice(1, -1)));
        else p.append(piece);
      });
      fragment.append(p);
    }
  });
  return fragment;
}

function messageNode(message: Message): HTMLElement {
  const node = el("div", `msg ${message.role}`);
  if (message.role === "assistant") {
    node.append(el("div", "who", accountLabel(message.accountId)), renderRichText(message.text));
  } else if (message.role === "note") {
    node.append(el("div", "who", "From another session"), renderRichText(message.text));
  } else {
    node.textContent = message.text;
  }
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

function renderApprovals(): void {
  approvalsEl.hidden = approvals.length === 0;
  approvalsEl.replaceChildren(
    ...approvals.map((request) => {
      const card = el("div", "approval");
      const question = el("p");
      question.append(`${accountLabel(current?.accountId ?? null)} wants to use `, el("b", undefined, request.tool));
      const detail = el("pre", undefined, request.detail);
      const choices = el("div", "choices");
      const choice = (label: string, decision: ApprovalDecision, className?: string) => {
        const button = el("button", className, label);
        button.type = "button";
        button.addEventListener("click", () => void answerApproval(request.id, decision));
        choices.append(button);
      };
      choice("Allow", "allow", "primary");
      if (request.canAlwaysAllow) choice(`Always allow ${request.tool} here`, "allow_always");
      choice("Deny", "deny");
      card.append(question, detail, choices);
      return card;
    }),
  );
  renderHeader();
}

async function answerApproval(id: string, decision: ApprovalDecision): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/approvals/${id}`, "POST", { decision });
  } catch (error) {
    transcript.append(el("div", "msg system", String(error instanceof Error ? error.message : error)));
  }
}

function scrollToEnd(): void {
  transcript.scrollTop = transcript.scrollHeight;
}

function onAgentEvent(event: AgentEvent): void {
  if (event.type === "text") {
    if (!liveText) {
      liveText = el("div", "msg assistant");
      transcript.append(liveText);
    }
    liveText.append(renderRichText(event.text));
  } else if (event.type === "tool") {
    liveText = null;
    const row = toolNode(event.name, event.summary);
    toolRows.set(event.id, row);
    transcript.append(row);
  } else if (event.type === "tool_result") {
    const row = toolRows.get(event.id);
    if (row) setToolResult(row, event.ok, event.summary);
  } else if (event.type === "notice") {
    transcript.append(el("div", "msg system", event.text));
  }
  scrollToEnd();
}

function onUiEvent(event: UiEvent): void {
  if (event.kind === "agent") {
    onAgentEvent(event.event);
  } else if (event.kind === "message") {
    if (event.message.role === "assistant") {
      transcript.querySelectorAll(".msg.assistant:not([data-seq])").forEach((node) => node.remove());
      liveText = null;
    }
    const node = messageNode(event.message);
    node.dataset.seq = String(event.message.seq);
    transcript.append(node);
    scrollToEnd();
  } else if (event.kind === "state") {
    current = event.session;
    running = event.running;
    if (running) banner.hidden = true;
    renderHeader();
    renderAccountSelect();
  } else if (event.kind === "accounts") {
    app.accounts = event.accounts;
    renderAccounts();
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

function showSwitchBanner(detail: string, options: AccountStatus[]): void {
  const choices = el("div", "choices");
  if (options.length === 0) choices.append(el("span", "account-state", "No other model is set up yet."));
  for (const option of options) {
    const button = el("button", "primary", `Continue on ${option.label}`);
    button.type = "button";
    button.addEventListener("click", () => void switchAccount(option, true));
    choices.append(button);
  }
  banner.replaceChildren(el("p", undefined, detail), choices);
  banner.hidden = false;
}

async function switchAccount(account: Pick<AccountStatus, "id" | "vendor">, pickUp: boolean): Promise<void> {
  if (!current) return;
  try {
    await api(`/api/sessions/${current.id}/switch`, "POST", { vendor: account.vendor, accountId: account.id, pickUp });
    banner.hidden = true;
  } catch (error) {
    transcript.append(el("div", "msg system", String(error instanceof Error ? error.message : error)));
    renderAccountSelect();
  }
}

async function openSession(id: string): Promise<void> {
  source?.close();
  const data = await api<{ session: Session; messages: Message[]; toolCalls: ToolCall[]; approvals: ApprovalRequest[]; running: boolean }>(
    `/api/sessions/${id}`,
  );
  current = data.session;
  running = data.running;
  liveText = null;
  toolRows.clear();
  banner.hidden = true;
  approvals = data.approvals;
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
    const node = messageNode(message);
    node.dataset.seq = String(message.seq);
    nodes.push(node);
  }
  addCallsUpTo(Number.POSITIVE_INFINITY);
  transcript.replaceChildren(...nodes);
  renderApprovals();
  source = new EventSource(`/api/sessions/${id}/events`);
  source.onmessage = (message) => onUiEvent(JSON.parse(message.data) as UiEvent);
  renderHeader();
  renderSessions();
  renderAccountSelect();
  scrollToEnd();
  promptEl.focus();
}

async function refresh(): Promise<void> {
  app = await api<AppState>("/api/state");
  renderAccounts();
  renderSessions();
}

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = promptEl.value.trim();
  if (!current || running || !text) return;
  promptEl.value = "";
  try {
    await api(`/api/sessions/${current.id}/messages`, "POST", { text });
  } catch (error) {
    promptEl.value = text;
    transcript.append(el("div", "msg system", String(error instanceof Error ? error.message : error)));
  }
});

promptEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $<HTMLFormElement>("composer").requestSubmit();
  }
});

stopButton.addEventListener("click", () => current && void api(`/api/sessions/${current.id}/stop`, "POST"));

accountSelect.addEventListener("change", () => {
  const account = app.accounts.find((candidate) => candidate.id === accountSelect.value);
  if (account) void switchAccount(account, false);
});

accessSelect.addEventListener("change", async () => {
  if (current) current = await api<Session>(`/api/sessions/${current.id}`, "PATCH", { access: accessSelect.value });
});

$("new-session").addEventListener("click", () => {
  newError.hidden = true;
  if (!newCwd.value && current) newCwd.value = shortPath(current.cwd);
  newDialog.showModal();
});
$("new-cancel").addEventListener("click", () => newDialog.close());
$("new-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const account = app.accounts.find((candidate) => candidate.id === newAccount.value);
  try {
    const session = await api<Session>("/api/sessions", "POST", { cwd: newCwd.value, vendor: account?.vendor, accountId: account?.id });
    newDialog.close();
    await refresh();
    await openSession(session.id);
  } catch (error) {
    newError.textContent = error instanceof Error ? error.message : String(error);
    newError.hidden = false;
  }
});

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
new EventSource("/api/events").onmessage = () => {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh().then(renderHeader), 150);
};

void refresh().then(() => {
  const first = app.sessions[0];
  if (first) void openSession(first.id);
});
