import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import index from "../web/index.html";
import { KeepAwake } from "./awake.ts";
import { relay } from "./chrome-relay.ts";
import { ChromeLogins, RELAY_FLAG } from "./chrome.ts";
import { importClaudeAppSessions, listClaudeAppSessions } from "./claude-app.ts";
import { DEFAULT_PORT, loadConfig, kerflHome } from "./config.ts";
import { Computer, ScreenHelper } from "./computer.ts";
import { claudeDriver } from "./drivers/claude.ts";
import { codexDriver } from "./drivers/codex.ts";
import { stopEarly } from "./early.ts";
import { APPROVAL_DECISIONS, Engine, SessionBusyError, type ApprovalDecision, type UiEvent } from "./engine.ts";
import { gatewayOf } from "./gateway.ts";
import { addWorktree, checkpointWorkingFolder, folderChanges, folderStatus, mentionableFiles, removeWorktree, workFolder } from "./git.ts";
import { readIdentity } from "./identity.ts";
import { isMacBusy } from "./mac-load.ts";
import { MacSleep } from "./mac-sleep.ts";
import { ModelLists } from "./model-list.ts";
import { handleMcp, waitingReply, waitsOnUser } from "./mcp.ts";
import { morningReport } from "./morning-report.ts";
import { appProgram, Notices, postThrough, type Refusal } from "./notices.ts";
import { READ_FLAG, readOnePage } from "./page-read.ts";
import { PageReader } from "./page-reader.ts";
import { PERMISSION_ACTIONS, Permissions, permissionViews } from "./permissions.ts";
import { previewFile, previewHeaders } from "./preview.ts";
import { bashHookReply } from "./real-paths.ts";
import { SignIns, signInViews } from "./sign-ins.ts";
import { truncate } from "./spawn.ts";
import { Store } from "./store.ts";
import { clampSize, terminalText, Terminals, type TerminalSize } from "./terminal.ts";
import { TIDY_EVERY_MS, tidySubSessions } from "./tidy.ts";
import { ACCESS_LEVELS, ATTACHMENT_TYPES, EFFORTS, VENDORS, type Access, type Account, type Attachment, type AttachmentType, type Effort, type Vendor } from "./types.ts";
import { FOLDER_REMOVED } from "./worktrees.ts";

// In the app the engine is one compiled file, so it is also what passes a session's browser calls on and
// what reads one web page. Neither returns.
if (process.argv[2] === RELAY_FLAG) await relay(process.argv[3] ?? null);
if (process.argv[2] === READ_FLAG) await readOnePage();

const config = loadConfig();
const store = new Store(join(kerflHome(), "kerfl.sqlite"));
const drivers = { claude: claudeDriver, codex: codexDriver };
const port = Number(process.env.PORT ?? config.port);
if (await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(1000) }).then((reply) => reply.ok, () => false)) {
  console.error(`Another KerfL is already running on port ${port}, so this one is stopping.`);
  process.exit(0);
}
const screenHelper = new ScreenHelper();
const permissions = new Permissions(store, {
  tell: (sessionId, text) => engine.tell(sessionId, text),
  renew: () => screenHelper.renew(),
  changed: () => engine.notifyChanged(),
});
const computer = new Computer(
  screenHelper,
  store,
  (sessionId, tool, ask, signal) => engine.requestApproval(sessionId, tool, {}, signal, { ask }),
  (sessionId) => store.requireSession(sessionId).access,
  permissions,
);
const shells = new Terminals();
const worktreeRoot = join(kerflHome(), "worktrees");
const SHELL_SIZE: TerminalSize = { cols: 120, rows: 32 };

/** Starts the user's login shell for a session, in the session's folder. */
function openShell(sessionId: string, size: TerminalSize): void {
  const session = store.requireSession(sessionId);
  const shell = process.env.SHELL || "/bin/zsh";
  const cwd = existsSync(session.cwd) ? session.cwd : homedir();
  const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" } as Record<string, string>;
  shells.open(sessionId, { cmd: [shell, "-l"], cwd, env }, size, () => {});
}

const program = appProgram();
const notices = new Notices(store, program ? postThrough(program) : null, () => engine.notifyChanged());
const typeInShell = (sessionId: string, command: string) => {
  if (!shells.isOpen(sessionId)) openShell(sessionId, SHELL_SIZE);
  shells.write(sessionId, `${command}\r`);
  engine.showShell(sessionId);
};
const signIns = new SignIns(store, {
  tell: (sessionId, text) => engine.tell(sessionId, text),
  type: typeInShell,
  isShellBusy: (sessionId) => shells.isBusy(sessionId),
  changed: () => engine.notifyChanged(),
});
const engine = new Engine(store, config, drivers, {
  isMacBusy,
  computer,
  pages: new PageReader([port, config.port, DEFAULT_PORT]),
  chrome: new ChromeLogins(config.accounts),
  notices,
  signIns,
  permissions,
  notifyUrl: (sessionId) => `http://127.0.0.1:${port}/api/sessions/${sessionId}/notify`,
  shell: {
    read: (sessionId, lines) => {
      const output = shells.output(sessionId);
      return output ? terminalText(output, lines) : null;
    },
    run: typeInShell,
    close: (sessionId) => shells.close(sessionId),
  },
  checkpoint: checkpointWorkingFolder,
  toolServerUrl: (sessionId, options) => `http://127.0.0.1:${port}/mcp/${sessionId}${options?.refuseCalls ? "?side=1" : ""}`,
  createWorktree: addWorktree,
  removeWorktree,
  worktreeRoot,
  workFolder,
  subSessionsAtOnce: config.subSessionsAtOnce,
  approvalWaitMinutes: config.approvalWaitMinutes,
  identify: readIdentity,
});
void engine.refreshIdentities();
const modelLists = new ModelLists();

/**
 * The models of the gateway an account goes through; with `again` the gateway is asked for them now.
 * @throws {HttpError} when the account goes through none.
 */
async function modelsAt(accountId: string, again: boolean): Promise<Response> {
  const account = config.accounts.find(({ id }) => id === accountId);
  if (!account || !gatewayOf(account)) throw new HttpError(404, "No account of that name goes through a gateway.");
  return json(await modelLists.of(account, again));
}

const terminals = new Terminals();

interface TerminalSocket {
  sessionId: string;
  /** `app` is the vendor's own app on the session's conversation; `shell` is the user's shell in the side panel. */
  kind: "app" | "shell";
  size: TerminalSize;
  detach?: () => void;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

/** Rejects writes that did not come from this app's own page, so another site open in the browser cannot drive an agent. */
function guardWrite(request: Request): void {
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) throw new HttpError(403, "Cross-site request refused.");
  if (!request.headers.get("content-type")?.includes("application/json")) throw new HttpError(415, "Send JSON.");
}

const LOCAL_HOSTS = ["127.0.0.1", "localhost"];

/** KerfL listens only on this Mac, so a request naming any other host name comes from a site rebinding its DNS here. */
function guardHost(request: Request): void {
  if (!LOCAL_HOSTS.includes(new URL(request.url).hostname)) throw new HttpError(403, "Open KerfL at 127.0.0.1.");
}

/** A terminal socket runs commands, so it is refused to any page or host name other than this app's own. */
function guardSocket(request: Request): void {
  guardHost(request);
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== url.host) throw new HttpError(403, "Cross-site request refused.");
}

const TERMINAL_WATCH_MS = 3000;
/** How long a terminal may print nothing and still count as working. */
const TERMINAL_QUIET_MS = 60_000;

/**
 * The typeface the Claude app shows its conversations in, read from the Claude app on this Mac. KerfL does
 * not ship a copy; without the Claude app the page falls back to the system font.
 */
const ATTACHMENTS_DIR = join(kerflHome(), "attachments");
const ATTACHMENT_FILE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp|pdf)$/;
const ATTACHMENT_EXTENSIONS: Record<AttachmentType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
};
const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Writes the files sent with a message into KerfL's attachments folder.
 * @throws {HttpError} for a file of a type KerfL cannot pass on, or one over 20 MB.
 */
async function saveAttachments(raw: unknown): Promise<Attachment[]> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const saved: Attachment[] = [];
  for (const entry of raw as { name?: unknown; mediaType?: unknown; data?: unknown }[]) {
    const mediaType = String(entry?.mediaType ?? "");
    if (!(ATTACHMENT_TYPES as readonly string[]).includes(mediaType)) throw new HttpError(400, `KerfL cannot attach ${mediaType || "that kind of file"}.`);
    const bytes = Buffer.from(String(entry?.data ?? ""), "base64");
    if (bytes.length === 0 || bytes.length > ATTACHMENT_MAX_BYTES) throw new HttpError(400, "An attachment is empty or over 20 MB.");
    const path = join(ATTACHMENTS_DIR, `${crypto.randomUUID()}.${ATTACHMENT_EXTENSIONS[mediaType as AttachmentType]}`);
    await Bun.write(path, bytes);
    saved.push({ name: String(entry?.name ?? "attachment").slice(0, 200), mediaType: mediaType as AttachmentType, path });
  }
  return saved;
}

const CLAUDE_APP_FONTS: Record<string, string> = {
  "sans.ttf": "/Applications/Claude.app/Contents/Resources/fonts/AnthropicSans-Romans-Variable-25x258.ttf",
  "sans-italic.ttf": "/Applications/Claude.app/Contents/Resources/fonts/AnthropicSans-Italics-Variable-25x258.ttf",
};
const movingTerminals = new Set<string>();

/**
 * When the account behind an open terminal has run out of usage or been logged out, ends the app, moves the
 * session to the next account of the same vendor and reopens the app there for whoever is watching.
 */
async function moveTerminalIfAccountIsOut(sessionId: string): Promise<void> {
  if (movingTerminals.has(sessionId)) return;
  const trouble = await engine.terminalTrouble(sessionId);
  if (!trouble) return;
  movingTerminals.add(sessionId);
  try {
    const reason = trouble.status === "limit" ? "This account is out of usage." : "This account is not logged in.";
    const size = await terminals.swapOut(sessionId, `${reason} Moving to the next account…`);
    if (!size) return;
    await engine.terminalClosed(sessionId);
    if (await engine.leaveAccount(sessionId, trouble)) {
      await engine.lookForChrome(sessionId);
      await engine.enterFolder(sessionId);
      startTerminal(sessionId, size, { continueLastRequest: true, account: await engine.readyAccount(sessionId) });
    } else terminals.release(sessionId, 0);
  } catch (error) {
    console.error(`[${sessionId}]`, error);
    terminals.release(sessionId, 1);
  } finally {
    movingTerminals.delete(sessionId);
  }
}

const awake = new KeepAwake(new MacSleep(kerflHome()), config.lidClosed, () => engine.notifyChanged());

function lookAfterMac(): void {
  const { working, waitingOnUser, next } = engine.workload();
  const printing = terminals.printedSince(Date.now() - TERMINAL_QUIET_MS);
  awake.look({ working: working + printing, waitingOnUser, next, quietTerminals: terminals.openKeys().length - printing });
}

let tidiedAt = 0;

setInterval(() => {
  for (const sessionId of terminals.openKeys()) void moveTerminalIfAccountIsOut(sessionId).catch((error) => console.error(`[${sessionId}]`, error));
  try {
    engine.lookAfterSessions();
  } catch (error) {
    console.error("Could not look after the sessions:", error);
  }
  try {
    signIns.look();
  } catch (error) {
    console.error("Could not look after the sign-ins:", error);
  }
  try {
    permissions.look();
  } catch (error) {
    console.error("Could not look after the macOS permissions:", error);
  }
  try {
    if (Date.now() - tidiedAt >= TIDY_EVERY_MS) {
      tidiedAt = Date.now();
      tidySubSessions(store, engine);
    }
  } catch (error) {
    console.error("Could not archive finished sub-sessions:", error);
  }
  try {
    lookAfterMac();
  } catch (error) {
    console.error("Could not look after the Mac's sleep:", error);
  }
}, TERMINAL_WATCH_MS);

/** Starts the session's vendor app in a terminal, handing the session back to the engine when the app exits. */
function startTerminal(sessionId: string, size: TerminalSize, options: { continueLastRequest?: boolean; account: Account }): void {
  const command = engine.openTerminal(sessionId, options);
  const closed = () => void engine.terminalClosed(sessionId).catch((error) => console.error(`[${sessionId}]`, error));
  try {
    terminals.open(sessionId, command, size, closed);
  } catch (error) {
    closed();
    throw error;
  }
}

async function body(request: Request): Promise<Record<string, unknown>> {
  guardWrite(request);
  const parsed = await request.json().catch(() => null);
  if (!parsed || typeof parsed !== "object") throw new HttpError(400, "Body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

/** The time in ms a read starts from, as its `since` says. */
function sinceOf(request: Request): number {
  const since = Number(new URL(request.url).searchParams.get("since") || Number.NaN);
  if (!Number.isFinite(since)) throw new HttpError(400, "since must be a time in ms.");
  return since;
}

function asVendor(value: unknown): Vendor {
  if (typeof value === "string" && (VENDORS as readonly string[]).includes(value)) return value as Vendor;
  throw new HttpError(400, "Unknown vendor.");
}

function asEffort(value: unknown): Effort | null {
  if (value === null || value === "") return null;
  if (typeof value === "string" && (EFFORTS as readonly string[]).includes(value)) return value as Effort;
  throw new HttpError(400, "Unknown effort level.");
}

function asAccess(value: unknown): Access {
  if (typeof value === "string" && (ACCESS_LEVELS as readonly string[]).includes(value)) return value as Access;
  throw new HttpError(400, "Unknown access level.");
}

function isInside(folder: string, path: string): boolean {
  return path.startsWith(`${folder.replace(/\/$/, "")}/`);
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function handle(handler: (request: Bun.BunRequest<any>) => Promise<Response> | Response) {
  return async (request: Bun.BunRequest<any>) => {
    try {
      guardHost(request);
      return await handler(request);
    } catch (error) {
      if (error instanceof HttpError || error instanceof SessionBusyError) return json({ error: error.message }, error.status);
      return json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  };
}

function background(sessionId: string, work: Promise<void>): void {
  work.catch((error) => console.error(`[${sessionId}]`, error));
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0,
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/": index,

    "/api/attachments/:file": (request: Bun.BunRequest<"/api/attachments/:file">) => {
      const file = request.params.file;
      const path = join(ATTACHMENTS_DIR, file);
      if (!ATTACHMENT_FILE.test(file) || !existsSync(path)) return new Response("No such attachment.", { status: 404 });
      return new Response(Bun.file(path), { headers: { "cache-control": "max-age=31536000, immutable" } });
    },

    "/fonts/:name": (request: Bun.BunRequest<"/fonts/:name">) => {
      const path = CLAUDE_APP_FONTS[request.params.name];
      if (!path || !existsSync(path)) return new Response("No such font.", { status: 404 });
      return new Response(Bun.file(path), { headers: { "content-type": "font/ttf", "cache-control": "max-age=86400" } });
    },

    "/api/usage": {
      POST: handle(async (request) => {
        guardWrite(request);
        await engine.checkUsage();
        return json({ accounts: engine.accounts() });
      }),
    },

    "/api/state": {
      GET: handle(() => {
        void engine.refreshIdentities(60_000);
        const replies = store.lastReplyTimes();
        const imported = store.importedUntilTimes();
        const wakeUps = store.listWakeUps();
        const forUser = store.todosForUser();
        const missing = permissionViews(store);
        return json({
          accounts: engine.accounts(),
          vendors: Object.keys(drivers),
          sessions: store.listSessions().map((session) => {
            const approval = engine.pendingApprovals(session.id)[0];
            return {
              ...session,
              activity: engine.activity(session.id),
              terminal: engine.hasTerminal(session.id),
              approval: approval ? `${approval.tool}: ${approval.summary}` : null,
              repliedAt: replies.get(session.id) ?? null,
              importedUntil: imported.get(session.id) ?? null,
              failedAt: engine.failedAt(session.id),
              usageWait: engine.usageWait(session.id),
              wakeUps: wakeUps.filter((wakeUp) => wakeUp.sessionId === session.id),
              notice: notices.latest(session.id),
              forUser: [...missing.filter((notice) => notice.sessions.includes(session.id)), ...(forUser.get(session.id) ?? [])].map((item) => item.text),
            };
          }),
          home: homedir(),
          worktreeRoot,
          notificationsBlocked: notices.blocked,
          signIns: signInViews(store),
          permissions: missing,
          awake: awake.line,
        });
      }),
    },

    /** The models an account's gateway has. GET answers from the list KerfL has kept for up to a day, and POST has it read again. */
    "/api/accounts/:id/models": {
      GET: handle((request) => modelsAt(request.params.id, false)),
      POST: handle((request) => {
        guardWrite(request);
        return modelsAt(request.params.id, true);
      }),
    },

    /** What every session did since a time in ms. */
    "/api/report": {
      GET: handle((request) => {
        return json(morningReport(store, engine, Math.min(sinceOf(request), Date.now())));
      }),
    },

    /**
     * The worktree folders of archived sessions. GET lists which could be removed without losing work, what
     * they take up, and why the others stay; it changes nothing. DELETE removes the removable ones. Both can take minutes.
     */
    "/api/archived-worktrees": {
      GET: handle(async () => json(await engine.archivedWorktrees())),
      DELETE: handle(async (request) => {
        guardWrite(request);
        const removals = await engine.sweepArchivedWorktrees();
        return json({ removed: removals.filter(({ reason }) => reason === null).map(({ path }) => path), kept: removals.filter(({ reason }) => reason !== null) });
      }),
    },

    /**
     * What the buttons of a missing macOS permission do: "repair" sees to it that KerfL Screen is in the list for that
     * permission, switched off, and opens the list; "settings" only opens it.
     */
    "/api/permissions/:permission": {
      POST: handle(async (request) => {
        const { action } = await body(request);
        const { permission } = request.params;
        if (permission !== "screen" && permission !== "accessibility") throw new HttpError(400, "Unknown permission.");
        if (!(PERMISSION_ACTIONS as readonly unknown[]).includes(action)) throw new HttpError(400, "Unknown action.");
        await (action === "repair" ? permissions.repair(permission) : permissions.openSettings(permission));
        return json({ ok: true });
      }),
    },

    /** Every card that waited on the user at some time since a time in ms, with how it ended. */
    "/api/cards": {
      GET: handle((request) => json(store.cardsSince(sinceOf(request)))),
    },

    "/api/import/claude-app": {
      POST: handle(async (request) => {
        guardWrite(request);
        const result = await importClaudeAppSessions(store, config.accounts, await listClaudeAppSessions(), (id) => engine.isRunning(id));
        engine.notifyChanged();
        return json(result);
      }),
    },

    "/api/sessions": {
      POST: handle(async (request) => {
        const input = await body(request);
        const cwd = expandHome(String(input.cwd ?? "").trim() || "~");
        if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new HttpError(400, `Not a folder: ${cwd || "(empty)"}`);
        const vendor = input.vendor ? asVendor(input.vendor) : undefined;
        const session = engine.newSession({
          cwd,
          vendor,
          accountId: input.accountId ? String(input.accountId) : undefined,
          model: input.model === null ? null : typeof input.model === "string" && input.model ? input.model : undefined,
          effort: input.effort === undefined ? undefined : asEffort(input.effort),
          access: input.access ? asAccess(input.access) : undefined,
        });
        if (!session) throw new HttpError(400, `No ${vendor ?? "such"} account configured.`);
        return json(session, 201);
      }),
    },

    "/api/sessions/:id": {
      GET: handle((request) => {
        const session = store.getSession(request.params.id);
        if (!session) throw new HttpError(404, "No such session.");
        return json({
          session,
          messages: store.listMessages(session.id),
          toolCalls: store.listToolCalls(session.id),
          approvals: engine.pendingApprovals(session.id),
          alwaysAllowed: store.alwaysAllowedTools(session.id),
          running: engine.isRunning(session.id),
          since: engine.runningSince(session.id),
          live: engine.liveEvents(session.id),
          eventCount: engine.eventCount(session.id),
          queued: engine.queuedMessages(session.id),
          unread: engine.unreadSeqs(session.id),
          terminal: engine.hasTerminal(session.id),
          todos: store.getTodos(session.id),
          items: store.listItems(session.id),
        });
      }),
      PATCH: handle(async (request) => {
        const input = await body(request);
        const patch: { access?: Access; model?: string | null; effort?: Effort | null; title?: string } = {};
        if (input.access !== undefined) patch.access = asAccess(input.access);
        if (input.model !== undefined) patch.model = typeof input.model === "string" && input.model ? input.model : null;
        if (input.effort !== undefined) patch.effort = asEffort(input.effort);
        if (typeof input.title === "string" && input.title.trim()) patch.title = input.title.trim().slice(0, 200);
        const updated = engine.changeSettings(request.params.id, patch);
        return json({ ...updated, eventCount: engine.eventCount(updated.id) });
      }),
      DELETE: handle(async (request) => {
        guardWrite(request);
        if (!store.getSession(request.params.id)) throw new HttpError(404, "No such session.");
        return json(await engine.deleteSession(request.params.id));
      }),
    },

    "/api/sessions/:id/messages": {
      POST: handle(async (request) => {
        const input = await body(request);
        const text = String(input.text ?? "").trim();
        const attachments = await saveAttachments(input.attachments);
        if (!text && attachments.length === 0) throw new HttpError(400, "Empty message.");
        store.requireSession(request.params.id);
        const queued = engine.isRunning(request.params.id);
        background(request.params.id, engine.send(request.params.id, text, attachments));
        return json({ ok: true, queued }, 202);
      }),
    },

    "/api/sessions/:id/queue/:index": {
      POST: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        return json({ result: engine.sendQueuedNow(request.params.id, Number(request.params.index)) });
      }),
      DELETE: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        engine.unqueue(request.params.id, Number(request.params.index));
        return json({ ok: true });
      }),
    },

    /** A message of the user's that the agent at work has not read yet: POST has it read now, DELETE takes it back. */
    "/api/sessions/:id/unread/:seq": {
      POST: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        return json({ done: engine.readNow(request.params.id, Number(request.params.seq)) });
      }),
      DELETE: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        return json({ done: await engine.takeBack(request.params.id, Number(request.params.seq)) });
      }),
    },

    "/api/sessions/:id/always-allowed/:tool": {
      DELETE: handle(async (request) => {
        guardWrite(request);
        engine.askAgainFor(request.params.id, request.params.tool);
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/wake-ups/:wakeUp": {
      DELETE: handle(async (request) => {
        guardWrite(request);
        engine.cancelWakeUp(request.params.id, Number(request.params.wakeUp));
        return json({ ok: true });
      }),
    },

    /** For the scripts an agent leaves running: the request's body is the message, as it is, so a shell needs no quoting. */
    "/api/sessions/:id/notify": {
      POST: handle(async (request) => {
        // Plain text is a request another site's page could send unasked, but a browser always says where it is from.
        if (request.headers.has("origin")) throw new HttpError(403, "Only scripts on this Mac send notifications here.");
        if (!store.getSession(request.params.id)) throw new HttpError(404, "No such session.");
        return json({ result: await notices.add(request.params.id, await request.text(), "script") });
      }),
    },

    /** Hands the waiting notifications to the page that asks, which shows them and reports on each. */
    "/api/notices/take": {
      POST: handle((request) => {
        guardWrite(request);
        return json({ notices: notices.take() });
      }),
    },

    /** What became of a notification a page took, or with no `id` only whether KerfL's window may notify. */
    "/api/notices/report": {
      POST: handle(async (request) => {
        const { id = null, refusal = null, inApp } = await body(request);
        if (id !== null && typeof id !== "number") throw new HttpError(400, "id must be a number.");
        const { reason, allowed } = (refusal ?? {}) as Partial<Refusal>;
        if (refusal !== null && typeof reason !== "string") throw new HttpError(400, "refusal needs a reason.");
        notices.report(id, refusal === null ? null : { reason: truncate(reason!, 200), allowed: allowed === true }, inApp === true);
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/switch": {
      POST: handle(async (request) => {
        const input = await body(request);
        const waiting = [request.params.id, ...store.listDescendants(request.params.id).map((member) => member.id)].filter((id) =>
          engine.isWaitingForModelChoice(id),
        );
        const { session, moved } = await engine.switchTo(
          request.params.id,
          asVendor(input.vendor),
          typeof input.accountId === "string" ? input.accountId : undefined,
        );
        if (input.pickUp === true) {
          const movedIds = new Set([session.id, ...moved.map((member) => member.id)]);
          for (const id of new Set([session.id, ...waiting])) {
            if (movedIds.has(id) && !engine.isRunning(id)) background(id, engine.pickUp(id));
          }
        }
        return json(session);
      }),
    },

    "/api/sessions/:id/approvals/:approvalId": {
      POST: handle(async (request) => {
        const input = await body(request);
        const decision = input.decision;
        if (typeof decision !== "string" || !(APPROVAL_DECISIONS as readonly string[]).includes(decision)) throw new HttpError(400, "Unknown decision.");
        const answers =
          input.answers && typeof input.answers === "object"
            ? Object.fromEntries(Object.entries(input.answers as Record<string, unknown>).map(([question, answer]) => [question, String(answer)]))
            : undefined;
        const message = typeof input.message === "string" ? input.message : undefined;
        engine.resolveApproval(request.params.id, request.params.approvalId, decision as ApprovalDecision, { answers, message });
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/items/:item": {
      POST: handle(async (request) => {
        guardWrite(request);
        const input = await body(request);
        if (input.action !== "start" && input.action !== "dismiss") throw new HttpError(400, "action is start or dismiss.");
        return json(await engine.answerProposal(request.params.id, Number(request.params.item), input.action === "start"));
      }),
    },

    "/api/sessions/:id/archive": {
      POST: handle(async (request) => {
        const input = await body(request);
        if (input.archived === false) engine.bringBack(request.params.id);
        else engine.archiveSession(request.params.id);
        return json(store.requireSession(request.params.id));
      }),
    },

    "/api/sessions/:id/fork": {
      POST: handle((request) => {
        guardWrite(request);
        return json(engine.fork(request.params.id), 201);
      }),
    },

    "/api/sessions/:id/diff": {
      GET: handle(async (request) => {
        const session = store.getSession(request.params.id);
        if (!session) throw new HttpError(404, "No such session.");
        const changes = await folderChanges(session.cwd, new URL(request.url).searchParams.get("view"), engine.removedFolder(session.id));
        if (!changes) throw new HttpError(404, "This folder is not a git repository with that commit.");
        return json(changes);
      }),
    },

    /** Apart from the session itself, because git can take a second or more in a large repository. */
    "/api/sessions/:id/folder": {
      GET: handle(async (request) => {
        const folder = await folderStatus(store.requireSession(request.params.id).cwd, engine.removedFolder(request.params.id));
        return json({ folder, terminal: engine.hasTerminal(request.params.id) });
      }),
    },

    "/api/sessions/:id/files/*": {
      GET: handle((request) => {
        const session = store.getSession(request.params.id);
        if (!session) throw new HttpError(404, "No such session.");
        const prefix = `/api/sessions/${request.params.id}/files`;
        const path = decodeURIComponent(new URL(request.url).pathname.slice(prefix.length));
        const shown = [...store.listItems(session.id).flatMap((item) => (item.kind === "files" ? item.files : [])), ...store.getTodos(session.id).flatMap((item) => item.files ?? [])];
        const summaries = [...store.listToolCalls(session.id).map((call) => call.summary), ...shown.map((file) => file.path)];
        const file = previewFile(path, session.cwd, summaries);
        if (!file && isInside(session.cwd, path) && engine.removedFolder(session.id)) throw new HttpError(404, FOLDER_REMOVED);
        if (!file) throw new HttpError(404, "KerfL shows only text files, web pages, images, PDFs, videos and sound, from this session's folder or made by its agent.");
        return new Response(Bun.file(file.path), { headers: previewHeaders(file.contentType) });
      }),
    },

    "/api/sessions/:id/commands": {
      GET: handle(async (request) => json(await engine.slashCommands(request.params.id))),
    },

    "/api/sessions/:id/prepare": {
      POST: handle(async (request) => {
        await engine.prepareTurn(request.params.id, (await body(request)).typing !== false);
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/retry": {
      POST: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        if (engine.isRunning(request.params.id)) throw new HttpError(409, "This session is already working.");
        background(request.params.id, engine.retry(request.params.id));
        return json({ ok: true }, 202);
      }),
    },

    "/api/sessions/:id/files": {
      GET: handle(async (request) => json(await mentionableFiles(store.requireSession(request.params.id).cwd, engine.removedFolder(request.params.id)))),
    },

    "/api/sessions/:id/side-question": {
      POST: handle(async (request) => {
        const input = await body(request);
        const question = String(input.text ?? "").trim();
        if (!question) throw new HttpError(400, "Empty question.");
        return json({ question, answer: await engine.sideQuestion(request.params.id, question) });
      }),
    },

    "/api/sessions/:id/terminal": {
      GET: (request: Bun.BunRequest<"/api/sessions/:id/terminal">, server: Bun.Server<TerminalSocket>) => {
        try {
          guardSocket(request);
          store.requireSession(request.params.id);
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof HttpError ? error.status : 404);
        }
        const query = new URL(request.url).searchParams;
        const data: TerminalSocket = { sessionId: request.params.id, kind: "app", size: clampSize(query.get("cols"), query.get("rows")) };
        if (server.upgrade(request, { data })) return undefined as unknown as Response;
        return json({ error: "Expected a WebSocket." }, 426);
      },
      DELETE: handle(async (request) => {
        guardWrite(request);
        await terminals.close(request.params.id);
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/shell": {
      GET: (request: Bun.BunRequest<"/api/sessions/:id/shell">, server: Bun.Server<TerminalSocket>) => {
        try {
          guardSocket(request);
          store.requireSession(request.params.id);
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof HttpError ? error.status : 404);
        }
        const query = new URL(request.url).searchParams;
        const data: TerminalSocket = { sessionId: request.params.id, kind: "shell", size: clampSize(query.get("cols"), query.get("rows")) };
        if (server.upgrade(request, { data })) return undefined as unknown as Response;
        return json({ error: "Expected a WebSocket." }, 426);
      },
      DELETE: handle(async (request) => {
        guardWrite(request);
        await shells.close(request.params.id);
        return json({ ok: true });
      }),
    },

    /** Types the command that renews a sign-in into this session's shell, for the user to go on from there. */
    "/api/sessions/:id/sign-in": {
      POST: handle(async (request) => {
        const { signIn } = await body(request);
        store.requireSession(request.params.id);
        await signIns.signIn(request.params.id, String(signIn ?? ""));
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/stop": {
      POST: handle(async (request) => {
        guardWrite(request);
        engine.stop(request.params.id);
        return json({ ok: true });
      }),
    },

    "/hooks/bash": {
      POST: handle(async (request) => {
        guardWrite(request);
        return json(bashHookReply(await request.json(), config.accounts));
      }),
    },

    "/mcp/:id": {
      POST: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        const message = await request.json();
        const side = new URL(request.url).searchParams.has("side");
        if (waitsOnUser(message) && !side) {
          const abort = new AbortController();
          request.signal.addEventListener("abort", () => abort.abort(), { once: true });
          return waitingReply(message, handleMcp(engine, store, request.params.id, message, abort.signal), abort);
        }
        if (Array.isArray(message)) {
          const replies = (await Promise.all(message.map((item) => handleMcp(engine, store, request.params.id, item, undefined, side)))).filter(Boolean);
          return replies.length > 0 ? json(replies) : new Response(null, { status: 202 });
        }
        const reply = await handleMcp(engine, store, request.params.id, message, undefined, side);
        return reply ? json(reply) : new Response(null, { status: 202 });
      }),
      GET: () => new Response(null, { status: 405, headers: { allow: "POST" } }),
      DELETE: () => new Response(null, { status: 405, headers: { allow: "POST" } }),
    },

    "/api/events": {
      GET: handle((request) => {
        const inApp = new URL(request.url).searchParams.has("app");
        let unsubscribe = () => {};
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const write = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                unsubscribe();
              }
            };
            const offChange = engine.onChange(() => write("data: changed\n\n"));
            let offNotices = () => {};
            unsubscribe = () => {
              offChange();
              offNotices();
            };
            heartbeat = setInterval(() => write(": keep-alive\n\n"), 20_000);
            write(": connected\n\n");
            offNotices = notices.listen(inApp, () => write("data: notices\n\n"));
          },
          cancel() {
            unsubscribe();
            clearInterval(heartbeat);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
        });
      }),
    },

    "/api/sessions/:id/events": {
      GET: handle((request) => {
        const sessionId = request.params.id;
        store.requireSession(sessionId);
        let unsubscribe = () => {};
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const write = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                unsubscribe();
              }
            };
            unsubscribe = engine.subscribe(sessionId, (event: UiEvent) => write(`data: ${JSON.stringify(event)}\n\n`));
            heartbeat = setInterval(() => write(": keep-alive\n\n"), 20_000);
            write(": connected\n\n");
          },
          cancel() {
            unsubscribe();
            clearInterval(heartbeat);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
        });
      }),
    },
  },
  websocket: {
    data: {} as TerminalSocket,
    async open(socket) {
      const { sessionId, size } = socket.data;
      if (socket.data.kind === "shell") {
        try {
          if (!shells.isOpen(sessionId)) await engine.enterFolderForShell(sessionId);
          if (shells.isOpen(sessionId)) shells.resize(sessionId, size);
          else openShell(sessionId, size);
          const attached = shells.attach(sessionId, {
            data: (chunk) => void socket.send(chunk),
            exit: (exitCode) => {
              socket.send(JSON.stringify({ type: "exit", exitCode }));
              socket.close(1000);
            },
          });
          if (!attached) throw new Error("The shell closed as it opened.");
          socket.data.detach = attached.detach;
          for (const chunk of attached.replay) socket.send(chunk);
        } catch (error) {
          socket.send(JSON.stringify({ type: "error", message: error instanceof Error ? error.message : String(error) }));
          socket.close(1011);
        }
        return;
      }
      try {
        if (terminals.isOpen(sessionId)) terminals.resize(sessionId, size);
        else if (!movingTerminals.has(sessionId)) {
          if (!(await engine.leaveAccount(sessionId))) throw new Error("This account cannot be used right now, and no other one is available.");
          await engine.lookForChrome(sessionId);
          await engine.enterFolder(sessionId);
          const account = await engine.readyAccount(sessionId);
          if (!terminals.isOpen(sessionId)) startTerminal(sessionId, size, { account });
        }
        const attached = terminals.attach(sessionId, {
          data: (chunk) => void socket.send(chunk),
          exit: (exitCode) => {
            socket.send(JSON.stringify({ type: "exit", exitCode }));
            socket.close(1000);
          },
        });
        if (!attached) throw new Error("The terminal closed as it opened.");
        socket.data.detach = attached.detach;
        for (const chunk of attached.replay) socket.send(chunk);
      } catch (error) {
        socket.send(JSON.stringify({ type: "error", message: error instanceof Error ? error.message : String(error) }));
        socket.close(1011);
      }
    },
    message(socket, raw) {
      if (typeof raw !== "string") return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      const target = socket.data.kind === "shell" ? shells : terminals;
      if (message.type === "input" && typeof message.data === "string") target.write(socket.data.sessionId, message.data);
      if (message.type === "resize") target.resize(socket.data.sessionId, clampSize(message.cols, message.rows));
    },
    close(socket) {
      socket.data.detach?.();
    },
  },
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const open = store.listSessions().filter((session) => terminals.isOpen(session.id));
    awake.release();
    stopEarly();
    shells.killAll();
    const force = setTimeout(() => {
      terminals.killAll();
      process.exit(0);
    }, 5000);
    void Promise.all(open.map((session) => terminals.close(session.id).then(() => engine.terminalClosed(session.id))))
      .catch((error) => console.error(error))
      .finally(() => {
        clearTimeout(force);
        process.exit(0);
      });
  });
}

try {
  engine.recoverAfterRestart();
} catch (error) {
  console.error("Could not pick up after the restart:", error);
}
console.log(`KerfL is running at ${server.url}`);
