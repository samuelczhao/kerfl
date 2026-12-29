import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeConfigDir, claudeSessionFile, parseClaudeTurns } from "./drivers/claude.ts";
import { gatewayOf, inPool } from "./gateway.ts";
import type { Store } from "./store.ts";
import { EFFORTS, type Access, type Account, type Effort, type NativeStep } from "./types.ts";

export const CLAUDE_APP_SESSIONS = join(homedir(), "Library", "Application Support", "Claude", "claude-code-sessions");

/** A conversation open in the Claude app, with only what KerfL needs to carry it over. */
export interface ClaudeAppSession {
  appId: string;
  parentAppId: string | null;
  title: string;
  cwd: string;
  nativeSessionId: string;
  model: string | null;
  effort: Effort | null;
  access: Access;
  lastActivityAt: number;
}

export interface ClaudeAppImport {
  opened: number;
  updated: number;
  skipped: { title: string; reason: string }[];
}

const ACCESS_BY_MODE: Record<string, Access> = { auto: "auto", acceptEdits: "edit", bypassPermissions: "full", plan: "read" };

/**
 * The sessions open in the Claude app's Code tab. The app keeps one folder of records per login; the folder
 * with the newest activity belongs to the login it shows now. Sub-sessions come after the sessions that started them.
 */
export async function listClaudeAppSessions(root = CLAUDE_APP_SESSIONS): Promise<ClaudeAppSession[]> {
  const folders: ClaudeAppSession[][] = [];
  for (const login of await readdir(root).catch(() => [])) {
    for (const org of await readdir(join(root, login)).catch(() => [])) {
      const folder = join(root, login, org);
      const sessions: ClaudeAppSession[] = [];
      for (const name of await readdir(folder).catch(() => [])) {
        if (!name.startsWith("local_") || !name.endsWith(".json")) continue;
        const record = await readFile(join(folder, name), "utf8")
          .then((text) => JSON.parse(text) as Record<string, any>)
          .catch(() => null);
        const session = record && toAppSession(record);
        if (session) sessions.push(session);
      }
      if (sessions.length) folders.push(sessions);
    }
  }
  const newest = (sessions: ClaudeAppSession[]) => Math.max(...sessions.map((session) => session.lastActivityAt));
  const current = folders.sort((a, b) => newest(b) - newest(a))[0] ?? [];
  return parentsFirst(current);
}

function toAppSession(record: Record<string, any>): ClaudeAppSession | null {
  const nativeSessionId = record.lastAssistantCliSessionId ?? record.cliSessionId;
  if (record.isArchived || typeof record.sessionId !== "string" || typeof nativeSessionId !== "string" || typeof record.cwd !== "string") return null;
  const model = typeof record.model === "string" ? (/(fable|opus|sonnet|haiku)/.exec(record.model)?.[1] ?? record.model) : null;
  return {
    appId: record.sessionId,
    parentAppId: typeof record.spawnedFrom?.sessionId === "string" ? record.spawnedFrom.sessionId : null,
    title: String(record.title ?? "Claude app session"),
    cwd: record.cwd,
    nativeSessionId,
    model,
    effort: EFFORTS.includes(record.effort) ? record.effort : null,
    access: ACCESS_BY_MODE[record.permissionMode] ?? "ask",
    lastActivityAt: Number(record.lastActivityAt) || 0,
  };
}

function parentsFirst(sessions: ClaudeAppSession[]): ClaudeAppSession[] {
  const byId = new Map(sessions.map((session) => [session.appId, session]));
  const depth = (session: ClaudeAppSession, seen = new Set<string>()): number => {
    const parent = session.parentAppId ? byId.get(session.parentAppId) : undefined;
    if (!parent || seen.has(parent.appId)) return 0;
    seen.add(parent.appId);
    return 1 + depth(parent, seen);
  };
  return [...sessions].sort((a, b) => depth(a) - depth(b) || b.lastActivityAt - a.lastActivityAt);
}

/** Claude Code files a folder's conversations under the folder path with every other character turned into "-". */
export function claudeProjectName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** A folder that still exists for a session whose own folder is gone: the repository a removed worktree came from, else the nearest parent. */
export function survivingFolder(cwd: string): string {
  if (existsSync(cwd)) return cwd;
  const repo = /^(.*)\/\.claude\/worktrees\/[^/]+/.exec(cwd)?.[1];
  if (repo && existsSync(repo)) return repo;
  let folder = dirname(cwd);
  while (folder !== dirname(folder) && !existsSync(folder)) folder = dirname(folder);
  return existsSync(folder) && folder !== "/" ? folder : homedir();
}

/**
 * Opens each Claude app session in KerfL with its whole conversation. The KerfL copy resumes from the app's
 * conversation as a fork, so the app's own copy is never written to. Running it again rebuilds the transcript
 * from the app's conversation, bringing over turns said there since, for copies that have not yet run a turn
 * of their own in KerfL; KerfL's own notes in them are kept. A session the user deleted in KerfL is not opened again.
 *
 * Every Claude login's folder is looked through, also one that is kept out of the pool, since the user asks for this. A
 * gateway's is not: the conversation would go on through it, at a cost and to other companies.
 */
export async function importClaudeAppSessions(
  store: Store,
  accounts: Account[],
  sessions: ClaudeAppSession[],
  isRunning: (sessionId: string) => boolean,
): Promise<ClaudeAppImport> {
  const result: ClaudeAppImport = { opened: 0, updated: 0, skipped: [] };
  const kerflIds = new Map<string, string>();
  const claudes = accounts.filter(({ vendor }) => vendor === "claude");
  // Logins may share one folder. A session then goes to one in the pool.
  const logins = claudes.filter((account) => !gatewayOf(account)).sort((a, b) => Number(inPool(b)) - Number(inPool(a)));
  const gateways = claudes.filter((account) => gatewayOf(account));
  for (const app of sessions) {
    const found = await findConversation(logins, app.nativeSessionId);
    if (store.importWasDeleted(app.appId)) continue;
    if (!found) {
      const left = (await findConversation(gateways, app.nativeSessionId))?.account;
      const reason = left
        ? `its conversation file is only in the folder of ${left.label ?? left.id}, which goes through a gateway, and KerfL brings none over from there`
        : "its conversation file is not in any Claude account folder";
      result.skipped.push({ title: app.title, reason });
      continue;
    }
    const existing = store.findImported(app.appId);
    if (existing) {
      kerflIds.set(app.appId, existing.session.id);
      const account = accounts.find((candidate) => candidate.id === existing.session.accountId) ?? found.account;
      if (await catchUp(store, existing, app, found, account, isRunning)) result.updated += 1;
      continue;
    }

    const cwd = survivingFolder(app.cwd);
    await placeConversation(found.path, found.account, cwd, app.nativeSessionId);
    const steps: NativeStep[] = [];
    const turns = parseClaudeTurns(found.raw, 0, steps);
    const session = store.createSession({
      title: app.title,
      cwd,
      vendor: "claude",
      accountId: found.account.id,
      model: app.model,
      effort: app.effort,
      access: app.access,
      parentId: app.parentAppId ? (kerflIds.get(app.parentAppId) ?? null) : null,
      createdAt: turns[0]?.at ?? app.lastActivityAt,
    });
    for (const turn of turns) {
      store.appendMessage(session.id, { role: turn.role, vendor: turn.role === "assistant" ? "claude" : null, accountId: turn.role === "assistant" ? found.account.id : null, text: turn.text, createdAt: turn.at });
    }
    recordSteps(store, session.id, steps, (turn) => turn);
    store.setCursor(session.id, "claude", { nativeSessionId: app.nativeSessionId, seenSeq: store.lastSeq(session.id), forkOnResume: true });
    store.markImported(session.id, app.appId, turns.at(-1)?.at ?? 0, app.lastActivityAt);
    kerflIds.set(app.appId, session.id);
    result.opened += 1;
  }
  return result;
}

interface FoundConversation {
  account: Account;
  path: string;
  raw: string;
}

/** The newest copy of a conversation file across these Claude accounts, since an account switch leaves older copies behind. */
async function findConversation(accounts: Account[], nativeSessionId: string): Promise<FoundConversation | null> {
  let newest: { account: Account; path: string; modified: number } | null = null;
  for (const account of accounts) {
    const path = await claudeSessionFile(account, nativeSessionId);
    const modified = path ? ((await stat(path).catch(() => null))?.mtimeMs ?? -1) : -1;
    if (path && modified >= 0 && (!newest || modified > newest.modified)) newest = { account, path, modified };
  }
  const raw = newest ? await readFile(newest.path, "utf8").catch(() => null) : null;
  return newest && raw !== null ? { account: newest.account, path: newest.path, raw } : null;
}

/** Puts a copy of the conversation file where `claude --resume` looks for it: the account's project folder for `cwd`. */
async function placeConversation(source: string, account: Account, cwd: string, nativeSessionId: string): Promise<void> {
  const target = join(claudeConfigDir(account), "projects", claudeProjectName(cwd), `${nativeSessionId}.jsonl`);
  if ((await realpath(target).catch(() => target)) === (await realpath(source))) return;
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
}

/** Stores the steps read from a conversation file, each after the message `seqOfTurn` gives for its turn. */
function recordSteps(store: Store, sessionId: string, steps: NativeStep[], seqOfTurn: (turn: number) => number): void {
  for (const step of steps) {
    store.appendToolCall(sessionId, {
      callId: step.callId,
      parentCallId: null,
      name: step.name,
      summary: step.summary,
      title: step.title,
      change: step.change,
      result: step.result,
      ok: step.ok,
      afterSeq: step.afterTurn === 0 ? 0 : seqOfTurn(step.afterTurn),
      createdAt: step.at,
    });
  }
}

async function catchUp(
  store: Store,
  existing: { session: { id: string; accountId: string; cwd: string }; until: number },
  app: ClaudeAppSession,
  found: FoundConversation,
  account: Account,
  isRunning: (sessionId: string) => boolean,
): Promise<boolean> {
  const cursor = store.getCursor(existing.session.id, "claude");
  if (!cursor.forkOnResume || isRunning(existing.session.id)) return false;
  const steps: NativeStep[] = [];
  const turns = parseClaudeTurns(found.raw, 0, steps);
  const current = store.listMessages(existing.session.id);
  const said = current.filter((message) => message.role !== "system");
  const unchanged = said.length === turns.length && said.every((message, index) => message.role === turns[index]!.role && message.text === turns[index]!.text);
  const stepsMissing = steps.length > 0 && store.countToolCalls(existing.session.id) === 0;
  if (unchanged && cursor.nativeSessionId === app.nativeSessionId && !stepsMissing) return false;

  await placeConversation(found.path, account, existing.session.cwd, app.nativeSessionId);
  if (!store.getSession(existing.session.id)) return false;
  const notes = current.filter((message) => message.role === "system");
  const rebuilt = [
    ...turns.map((turn) => ({ role: turn.role, vendor: turn.role === "assistant" ? ("claude" as const) : null, accountId: turn.role === "assistant" ? found.account.id : null, text: turn.text, createdAt: turn.at ?? 0 })),
    ...notes,
  ].sort((a, b) => a.createdAt - b.createdAt);
  store.replaceMessages(existing.session.id, rebuilt);
  const turnSeqs = store
    .listMessages(existing.session.id)
    .filter((message) => message.role !== "system")
    .map((message) => message.seq);
  store.clearToolCalls(existing.session.id);
  recordSteps(store, existing.session.id, steps, (turn) => turnSeqs[turn - 1] ?? 0);
  store.setCursor(existing.session.id, "claude", { nativeSessionId: app.nativeSessionId, seenSeq: rebuilt.length, forkOnResume: true });
  store.markImported(existing.session.id, app.appId, turns.at(-1)?.at ?? existing.until, app.lastActivityAt);
  return !unchanged || stepsMissing;
}
