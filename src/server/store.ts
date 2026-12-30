import { Database } from "bun:sqlite";
import type { CardEnding, CardRecord } from "./cards.ts";
import type { Permission, PermissionNotice } from "./permissions.ts";
import type { SignInNotice } from "./sign-ins.ts";
import { newToLead, readTodos, withSince } from "./todos.ts";
import type {
  Access,
  Attachment,
  Effort,
  FinishLine,
  Message,
  MessageRole,
  QueuedMessage,
  Review,
  Session,
  SessionItem,
  SessionItemBody,
  TodoItem,
  TodoStep,
  ToolCall,
  UsageReading,
  Vendor,
  VendorCursor,
} from "./types.ts";
import type { LeftWorktree } from "./worktrees.ts";

/** The shared record of every conversation: sessions, their messages, and where each vendor's harness stands. */
export class Store {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, vendor TEXT NOT NULL,
        account_id TEXT NOT NULL, model TEXT, access TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, vendor TEXT,
        account_id TEXT, text TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS cursors (
        session_id TEXT NOT NULL, vendor TEXT NOT NULL, native_session_id TEXT, seen_seq INTEGER NOT NULL,
        PRIMARY KEY (session_id, vendor)
      );
      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, after_seq INTEGER NOT NULL,
        name TEXT NOT NULL, summary TEXT NOT NULL, result TEXT, ok INTEGER, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tool_calls_by_session ON tool_calls (session_id, id);
      CREATE TABLE IF NOT EXISTS session_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, kind TEXT NOT NULL,
        after_seq INTEGER NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_items_by_session ON session_items (session_id, id);
      CREATE TABLE IF NOT EXISTS computer_apps (
        bundle_id TEXT PRIMARY KEY, name TEXT NOT NULL, allowed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS waiting (
        session_id TEXT NOT NULL, kind TEXT NOT NULL, items TEXT NOT NULL,
        PRIMARY KEY (session_id, kind)
      );
      CREATE TABLE IF NOT EXISTS account_states (
        account_id TEXT PRIMARY KEY, limited_until INTEGER, logged_out INTEGER NOT NULL, usage TEXT
      );
      CREATE TABLE IF NOT EXISTS open_turns (
        session_id TEXT PRIMARY KEY, origin TEXT NOT NULL, started_at INTEGER NOT NULL,
        waiting_on_user INTEGER NOT NULL, restarts INTEGER NOT NULL, interrupted_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS deleted_imports (source TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS wake_ups (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at INTEGER NOT NULL,
        note TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool TEXT NOT NULL, summary TEXT NOT NULL, tool_use_id TEXT,
        asked_at INTEGER NOT NULL, ended_at INTEGER, ending TEXT
      );
      CREATE INDEX IF NOT EXISTS cards_by_end ON cards (ended_at);
      CREATE TABLE IF NOT EXISTS sign_ins (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, profile TEXT, since INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS permission_notices (permission TEXT PRIMARY KEY, notice TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS always_allowed (
        session_id TEXT NOT NULL, tool TEXT NOT NULL, allowed_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, tool)
      );
      CREATE TABLE IF NOT EXISTS worktrees (
        path TEXT PRIMARY KEY, state TEXT NOT NULL, repo TEXT, branch TEXT, head TEXT, base_name TEXT, base_commit TEXT, files TEXT, inner_worktrees TEXT
      );
      CREATE TABLE IF NOT EXISTS folder_news (session_id TEXT PRIMARY KEY, text TEXT NOT NULL);
    `);
    const columns = (this.db.query("PRAGMA table_info(sessions)").all() as { name: string }[]).map((column) => column.name);
    if (!columns.includes("parent_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN parent_id TEXT");
    if (!columns.includes("branch")) this.db.exec("ALTER TABLE sessions ADD COLUMN branch TEXT");
    if (!columns.includes("effort")) this.db.exec("ALTER TABLE sessions ADD COLUMN effort TEXT");
    if (!columns.includes("todos")) this.db.exec("ALTER TABLE sessions ADD COLUMN todos TEXT");
    if (!columns.includes("context_used")) this.db.exec("ALTER TABLE sessions ADD COLUMN context_used INTEGER");
    if (!columns.includes("context_window")) this.db.exec("ALTER TABLE sessions ADD COLUMN context_window INTEGER");
    if (!columns.includes("suggestion")) this.db.exec("ALTER TABLE sessions ADD COLUMN suggestion TEXT");
    if (!columns.includes("imported_from")) this.db.exec("ALTER TABLE sessions ADD COLUMN imported_from TEXT");
    if (!columns.includes("imported_until")) this.db.exec("ALTER TABLE sessions ADD COLUMN imported_until INTEGER");
    if (!columns.includes("archived_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN archived_at INTEGER");
    if (!columns.includes("finish_line")) this.db.exec("ALTER TABLE sessions ADD COLUMN finish_line TEXT");
    if (!columns.includes("review")) this.db.exec("ALTER TABLE sessions ADD COLUMN review TEXT");
    if (!columns.includes("review_of")) this.db.exec("ALTER TABLE sessions ADD COLUMN review_of TEXT");
    if (!columns.includes("brought_back_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN brought_back_at INTEGER");
    const cursorColumns = (this.db.query("PRAGMA table_info(cursors)").all() as { name: string }[]).map((column) => column.name);
    if (!cursorColumns.includes("fork_on_resume")) this.db.exec("ALTER TABLE cursors ADD COLUMN fork_on_resume INTEGER NOT NULL DEFAULT 0");
    if (!cursorColumns.includes("missed")) this.db.exec("ALTER TABLE cursors ADD COLUMN missed TEXT");
    const toolColumns = (this.db.query("PRAGMA table_info(tool_calls)").all() as { name: string }[]).map((column) => column.name);
    if (!toolColumns.includes("call_id")) this.db.exec("ALTER TABLE tool_calls ADD COLUMN call_id TEXT");
    if (!toolColumns.includes("parent_call_id")) this.db.exec("ALTER TABLE tool_calls ADD COLUMN parent_call_id TEXT");
    if (!toolColumns.includes("title")) this.db.exec("ALTER TABLE tool_calls ADD COLUMN title TEXT");
    const messageColumns = (this.db.query("PRAGMA table_info(messages)").all() as { name: string }[]).map((column) => column.name);
    if (!messageColumns.includes("attachments")) this.db.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
    if (!messageColumns.includes("error")) this.db.exec("ALTER TABLE messages ADD COLUMN error INTEGER");
    if (!messageColumns.includes("unread")) this.db.exec("ALTER TABLE messages ADD COLUMN unread INTEGER");
    if (!toolColumns.includes("change_lines")) this.db.exec("ALTER TABLE tool_calls ADD COLUMN change_lines TEXT");
    const turnColumns = (this.db.query("PRAGMA table_info(open_turns)").all() as { name: string }[]).map((column) => column.name);
    if (!turnColumns.includes("usage_wait")) this.db.exec("ALTER TABLE open_turns ADD COLUMN usage_wait TEXT");
    const wakeUpColumns = (this.db.query("PRAGMA table_info(wake_ups)").all() as { name: string }[]).map((column) => column.name);
    if (!wakeUpColumns.includes("label")) this.db.exec("ALTER TABLE wake_ups ADD COLUMN label TEXT");
    const appColumns = (this.db.query("PRAGMA table_info(computer_apps)").all() as { name: string }[]).map((column) => column.name);
    if (!appColumns.includes("signer")) this.db.exec("ALTER TABLE computer_apps ADD COLUMN signer TEXT");
    // An earlier KerfL filed every program without a bundle id under "", so such a row allowed all of them.
    this.db.exec("DELETE FROM computer_apps WHERE bundle_id = ''");
    this.tieQueuedFiles();
  }

  /**
   * An earlier KerfL kept the files of a session's queued messages in a list of their own and did not note whose each was.
   * They go with the last message. Those whose message was taken out of the queue were left behind, and go.
   */
  private tieQueuedFiles(): void {
    const read = (kind: string) => this.db.query("SELECT session_id, items FROM waiting WHERE kind = ?").all(kind) as { session_id: string; items: string }[];
    const files = new Map(read("queued_files").map((row) => [row.session_id, JSON.parse(row.items) as Attachment[]]));
    for (const { session_id, items } of read("queued")) {
      const texts = JSON.parse(items) as (string | QueuedMessage)[];
      if (typeof texts[0] !== "string") continue;
      const messages = texts.map((text, index) => ({ text, attachments: index === texts.length - 1 ? (files.get(session_id) ?? []) : [] }));
      this.db.query("UPDATE waiting SET items = ? WHERE session_id = ? AND kind = 'queued'").run(JSON.stringify(messages), session_id);
    }
    this.db.exec("DELETE FROM waiting WHERE kind = 'queued_files'");
  }

  createSession(input: {
    title: string;
    cwd: string;
    vendor: Vendor;
    accountId: string;
    model: string | null;
    effort?: Effort | null;
    access: Access;
    parentId?: string | null;
    branch?: string | null;
    finishLine?: FinishLine | null;
    review?: Review | null;
    reviewOf?: string | null;
    createdAt?: number;
  }): Session {
    const now = input.createdAt ?? Date.now();
    const session: Session = {
      id: crypto.randomUUID(),
      parentId: null,
      branch: null,
      effort: null,
      finishLine: null,
      review: null,
      reviewOf: null,
      ...input,
      archivedAt: null,
      broughtBackAt: null,
      contextUsed: null,
      contextWindow: null,
      suggestion: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .query(
        `INSERT INTO sessions (id, title, cwd, vendor, account_id, model, access, created_at, updated_at, parent_id, branch, effort, finish_line, review, review_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.title,
        session.cwd,
        session.vendor,
        session.accountId,
        session.model,
        session.access,
        now,
        now,
        session.parentId,
        session.branch,
        session.effort,
        session.finishLine ? JSON.stringify(session.finishLine) : null,
        session.review ? JSON.stringify(session.review) : null,
        session.reviewOf,
      );
    return session;
  }

  /** Creates a session of its own with a copy of another's settings, messages and tool calls. */
  forkSession(id: string, title: string): Session {
    const source = this.requireSession(id);
    const copy = this.createSession({
      title,
      cwd: source.cwd,
      vendor: source.vendor,
      accountId: source.accountId,
      model: source.model,
      effort: source.effort,
      access: source.access,
      branch: source.branch,
    });
    this.db
      .query(
        "INSERT INTO messages (session_id, seq, role, vendor, account_id, text, created_at, attachments, error, unread) SELECT ?, seq, role, vendor, account_id, text, created_at, attachments, error, unread FROM messages WHERE session_id = ?",
      )
      .run(copy.id, id);
    this.db
      .query(
        `INSERT INTO tool_calls (session_id, after_seq, name, summary, result, ok, created_at, call_id, parent_call_id)
         SELECT ?, after_seq, name, summary, result, ok, created_at, call_id, parent_call_id FROM tool_calls WHERE session_id = ? ORDER BY id`,
      )
      .run(copy.id, id);
    this.saveFolderNews(copy.id, this.folderNews(id));
    return copy;
  }

  listChildren(parentId: string): Session[] {
    return (this.db.query("SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at").all(parentId) as Record<string, any>[]).map(toSession);
  }

  /** Every session started, directly or through its sub-sessions, by the given one. */
  listDescendants(sessionId: string): Session[] {
    const found: Session[] = [];
    const queue = [sessionId];
    while (queue.length > 0) {
      for (const child of this.listChildren(queue.shift()!)) {
        found.push(child);
        queue.push(child.id);
      }
    }
    return found;
  }

  updateSession(id: string, patch: Partial<Pick<Session, "title" | "vendor" | "accountId" | "model" | "effort" | "access">>): Session {
    const next = { ...this.requireSession(id), ...patch, updatedAt: Date.now() };
    this.db
      .query("UPDATE sessions SET title = ?, vendor = ?, account_id = ?, model = ?, effort = ?, access = ?, updated_at = ? WHERE id = ?")
      .run(next.title, next.vendor, next.accountId, next.model, next.effort, next.access, next.updatedAt, id);
    return next;
  }

  setContext(id: string, used: number, window: number | null): void {
    this.db.query("UPDATE sessions SET context_used = ?, context_window = ? WHERE id = ?").run(used, window, id);
  }

  setSuggestion(id: string, text: string | null): void {
    this.db.query("UPDATE sessions SET suggestion = ? WHERE id = ?").run(text, id);
  }

  setFinishLine(id: string, line: FinishLine): void {
    this.db.query("UPDATE sessions SET finish_line = ? WHERE id = ?").run(JSON.stringify(line), id);
  }

  setReview(id: string, review: Review): void {
    this.db.query("UPDATE sessions SET review = ? WHERE id = ?").run(JSON.stringify(review), id);
  }

  /** Replaces a session's to-do list, and returns it with the time each item's status last changed and where it was asked. */
  setTodos(id: string, steps: TodoStep[], now = Date.now()): TodoItem[] {
    return this.keepTodos(id, withSince(this.getTodos(id), steps, now, this.lastSeq(id)));
  }

  private keepTodos(id: string, items: TodoItem[]): TodoItem[] {
    this.db.query("UPDATE sessions SET todos = ? WHERE id = ?").run(JSON.stringify(items), id);
    return items;
  }

  /** A session's to-do list. An item from before KerfL noted where it was asked was asked after the last message of that time. */
  getTodos(id: string): TodoItem[] {
    const row = this.db.query("SELECT todos, updated_at FROM sessions WHERE id = ?").get(id) as { todos: string | null; updated_at: number } | null;
    if (!row) return [];
    return readTodos(row.todos, row.updated_at).map((item) => (item.status === "needs_user" && item.askedAfter === undefined ? { ...item, askedAfter: this.lastSeqAt(id, item.since) } : item));
  }

  /**
   * What on a session's list needs the user and its lead does not know as it is: items it was not told of, and those that
   * carry something else than what it was told, which have that in `leadTold`. From then on they count as told.
   */
  takeForLead(id: string): TodoItem[] {
    const items = this.getTodos(id);
    const untold = items.filter(newToLead);
    if (untold.length > 0) this.keepTodos(id, items.map((item) => (untold.includes(item) ? { ...item, leadTold: true } : item)));
    return untold;
  }

  /** What waits for the user on the to-do lists of all sessions, by session. */
  todosForUser(): Map<string, TodoItem[]> {
    const rows = this.db.query("SELECT id, todos, updated_at FROM sessions WHERE todos LIKE '%\"needs_user\"%'").all() as { id: string; todos: string; updated_at: number }[];
    const forUser = rows.map((row) => [row.id, readTodos(row.todos, row.updated_at).filter((item) => item.status === "needs_user")] as const);
    return new Map(forUser.filter(([, items]) => items.length > 0));
  }

  /** When each session last got a reply from its agent, in epoch milliseconds. */
  lastReplyTimes(): Map<string, number> {
    const rows = this.db.query("SELECT session_id, MAX(created_at) AS at FROM messages WHERE role = 'assistant' GROUP BY session_id").all() as { session_id: string; at: number }[];
    return new Map(rows.map((row) => [row.session_id, row.at]));
  }

  getSession(id: string): Session | null {
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, any> | null;
    return row ? toSession(row) : null;
  }

  requireSession(id: string): Session {
    const session = this.getSession(id);
    if (!session) throw new Error(`No session ${id}`);
    return session;
  }

  listSessions(): Session[] {
    return (this.db.query("SELECT * FROM sessions ORDER BY updated_at DESC").all() as Record<string, any>[]).map(toSession);
  }

  appendMessage(
    sessionId: string,
    input: { role: MessageRole; vendor: Vendor | null; accountId: string | null; text: string; attachments?: Attachment[]; error?: boolean; createdAt?: number },
  ): Message {
    const { attachments, error, ...rest } = input;
    const message: Message = {
      seq: this.lastSeq(sessionId) + 1,
      ...rest,
      ...(attachments?.length ? { attachments } : {}),
      ...(error ? { error: true as const } : {}),
      createdAt: input.createdAt ?? Date.now(),
    };
    this.db
      .query("INSERT INTO messages (session_id, seq, role, vendor, account_id, text, created_at, attachments, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        sessionId,
        message.seq,
        message.role,
        message.vendor,
        message.accountId,
        message.text,
        message.createdAt,
        message.attachments ? JSON.stringify(message.attachments) : null,
        message.error ? 1 : null,
      );
    this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(message.createdAt, sessionId);
    return message;
  }

  listMessages(sessionId: string): Message[] {
    return (this.db.query("SELECT * FROM messages WHERE session_id = ? ORDER BY seq").all(sessionId) as Record<string, any>[]).map(toMessage);
  }

  /** The session's messages from `since`, in ms, on, oldest first. */
  messagesSince(sessionId: string, since: number): Message[] {
    const rows = this.db.query("SELECT * FROM messages WHERE session_id = ? AND created_at >= ? ORDER BY seq").all(sessionId, since) as Record<string, any>[];
    return rows.map(toMessage);
  }

  /** The session's messages after message `seq`, oldest first. */
  messagesAfter(sessionId: string, seq: number): Message[] {
    const rows = this.db.query("SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq").all(sessionId, seq) as Record<string, any>[];
    return rows.map(toMessage);
  }

  /** The session's newest message, or its newest one in `role`; null when there is none. */
  lastMessage(sessionId: string, role: MessageRole | null = null): Message | null {
    const row = this.db
      .query("SELECT * FROM messages WHERE session_id = $id AND ($role IS NULL OR role = $role) ORDER BY seq DESC LIMIT 1")
      .get({ $id: sessionId, $role: role }) as Record<string, any> | null;
    return row ? toMessage(row) : null;
  }

  /** The newest message to or from the session's agent, without KerfL's own narration; null when there is none. */
  lastSaid(sessionId: string): Message | null {
    const row = this.db.query("SELECT * FROM messages WHERE session_id = ? AND role != 'system' ORDER BY seq DESC LIMIT 1").get(sessionId) as Record<string, any> | null;
    return row ? toMessage(row) : null;
  }

  /** The newest note in a lead's conversation that names its sub-session `id`, as reports and notices from KerfL do. */
  lastNoteAbout(leadId: string, id: string): Message | null {
    const row = this.db
      .query("SELECT * FROM messages WHERE session_id = ? AND role = 'note' AND instr(text, ?) > 0 ORDER BY seq DESC LIMIT 1")
      .get(leadId, `(${id}) `) as Record<string, any> | null;
    return row ? toMessage(row) : null;
  }

  /** Marks messages as read by no agent yet, or as read. */
  markUnread(sessionId: string, seqs: number[], unread: boolean): void {
    if (seqs.length === 0) return;
    this.db.query("UPDATE messages SET unread = ? WHERE session_id = ? AND seq IN (SELECT value FROM json_each(?))").run(unread ? 1 : null, sessionId, JSON.stringify(seqs));
  }

  deleteMessage(sessionId: string, seq: number): void {
    this.db.query("DELETE FROM messages WHERE session_id = ? AND seq = ?").run(sessionId, seq);
  }

  lastSeq(sessionId: string): number {
    return (this.db.query("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?").get(sessionId) as { seq: number }).seq;
  }

  /** The number of the last message a session had at `at`, in ms; 0 when there was none. */
  private lastSeqAt(sessionId: string, at: number): number {
    return (this.db.query("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ? AND created_at <= ?").get(sessionId, at) as { seq: number }).seq;
  }

  /** Records something the agent added to the conversation, placed after the session's latest message. */
  addItem(sessionId: string, body: SessionItemBody): SessionItem {
    const afterSeq = this.lastSeq(sessionId);
    const createdAt = Date.now();
    const { kind, ...data } = body;
    const result = this.db
      .query("INSERT INTO session_items (session_id, kind, after_seq, data, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(sessionId, kind, afterSeq, JSON.stringify(data), createdAt);
    return { ...body, id: Number(result.lastInsertRowid), afterSeq, createdAt };
  }

  listItems(sessionId: string): SessionItem[] {
    return (this.db.query("SELECT * FROM session_items WHERE session_id = ? ORDER BY id").all(sessionId) as Record<string, any>[]).map(toItem);
  }

  getItem(sessionId: string, id: number): SessionItem | null {
    const row = this.db.query("SELECT * FROM session_items WHERE session_id = ? AND id = ?").get(sessionId, id) as Record<string, any> | null;
    return row ? toItem(row) : null;
  }

  /** Replaces an item's fields other than its kind and place. */
  updateItem(item: SessionItem): void {
    const { id, afterSeq: _afterSeq, createdAt: _createdAt, kind: _kind, ...data } = item;
    this.db.query("UPDATE session_items SET data = ? WHERE id = ?").run(JSON.stringify(data), id);
  }

  /** Records a step after the session's latest message, or after message `afterSeq` when given. */
  appendToolCall(
    sessionId: string,
    input: Pick<ToolCall, "callId" | "parentCallId" | "name" | "summary" | "result" | "ok"> &
      Partial<Pick<ToolCall, "title" | "change" | "afterSeq">> & { createdAt?: number },
  ): void {
    const ok = input.ok === null ? null : Number(input.ok);
    this.db
      .query(
        "INSERT INTO tool_calls (session_id, after_seq, name, summary, result, ok, created_at, call_id, parent_call_id, title, change_lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        sessionId,
        input.afterSeq ?? this.lastSeq(sessionId),
        input.name,
        input.summary,
        input.result,
        ok,
        input.createdAt ?? Date.now(),
        input.callId,
        input.parentCallId,
        input.title ?? null,
        input.change ?? null,
      );
  }

  clearToolCalls(sessionId: string): void {
    this.db.query("DELETE FROM tool_calls WHERE session_id = ?").run(sessionId);
  }

  countToolCalls(sessionId: string): number {
    return (this.db.query("SELECT COUNT(*) AS count FROM tool_calls WHERE session_id = ?").get(sessionId) as { count: number }).count;
  }

  listToolCalls(sessionId: string): ToolCall[] {
    const rows = this.db.query("SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id").all(sessionId) as Record<string, any>[];
    return rows.map((row) => ({
      id: row.id,
      callId: row.call_id ?? null,
      parentCallId: row.parent_call_id ?? null,
      afterSeq: row.after_seq,
      name: row.name,
      summary: row.summary,
      title: row.title ?? null,
      change: row.change_lines ?? null,
      result: row.result,
      ok: row.ok === null ? null : Boolean(row.ok),
      createdAt: row.created_at,
    }));
  }

  getCursor(sessionId: string, vendor: Vendor): VendorCursor {
    const row = this.db.query("SELECT * FROM cursors WHERE session_id = ? AND vendor = ?").get(sessionId, vendor) as Record<string, any> | null;
    return row
      ? { nativeSessionId: row.native_session_id, seenSeq: row.seen_seq, ...(row.missed ? { missed: JSON.parse(row.missed) as number[] } : {}), forkOnResume: Boolean(row.fork_on_resume) }
      : { nativeSessionId: null, seenSeq: 0, forkOnResume: false };
  }

  /** Replaces a session's messages with `messages`, numbered in order. */
  replaceMessages(sessionId: string, messages: { role: MessageRole; vendor: Vendor | null; accountId: string | null; text: string; createdAt: number }[]): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM messages WHERE session_id = ?").run(sessionId);
      const insert = this.db.query("INSERT INTO messages (session_id, seq, role, vendor, account_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      messages.forEach((message, index) => insert.run(sessionId, index + 1, message.role, message.vendor, message.accountId, message.text, message.createdAt));
    })();
  }

  /** Archives the sessions at `at`, or brings them back when `at` is null. One archived before keeps its time. */
  setArchived(ids: string[], at: number | null): void {
    const archive = this.db.query("UPDATE sessions SET archived_at = ? WHERE id = ? AND archived_at IS NULL");
    const bringBack = this.db.query("UPDATE sessions SET archived_at = NULL, brought_back_at = ? WHERE id = ? AND archived_at IS NOT NULL");
    for (const id of ids) at === null ? bringBack.run(Date.now(), id) : archive.run(at, id);
    if (at !== null) this.leavePermissionNotices(ids);
  }

  /** Saves how far the removal of a worktree folder is, and what it takes to make the folder again. */
  saveWorktree(path: string, state: WorktreeRow["state"], removed: LeftWorktree | null): void {
    const lists = removed ? [JSON.stringify(removed.files), JSON.stringify(removed.inner)] : [null, null];
    this.db
      .query("INSERT OR REPLACE INTO worktrees (path, state, repo, branch, head, base_name, base_commit, files, inner_worktrees) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(path, state, removed?.repo ?? null, removed?.branch ?? null, removed?.head ?? null, removed?.base?.name ?? null, removed?.base?.commit ?? null, ...lists);
  }

  getWorktree(path: string): WorktreeRow | null {
    const row = this.db.query("SELECT * FROM worktrees WHERE path = ?").get(path) as Record<string, any> | null;
    return row ? toWorktree(row) : null;
  }

  listWorktrees(): WorktreeRow[] {
    return (this.db.query("SELECT * FROM worktrees ORDER BY path").all() as Record<string, any>[]).map(toWorktree);
  }

  forgetWorktree(path: string): void {
    this.db.query("DELETE FROM worktrees WHERE path = ?").run(path);
  }

  /** What a session's agent is still to be told of its folder, which was made again; null when there is nothing. */
  folderNews(sessionId: string): string | null {
    return (this.db.query("SELECT text FROM folder_news WHERE session_id = ?").get(sessionId) as { text: string } | null)?.text ?? null;
  }

  saveFolderNews(sessionId: string, text: string | null): void {
    if (text === null) this.db.query("DELETE FROM folder_news WHERE session_id = ?").run(sessionId);
    else this.db.query("INSERT OR REPLACE INTO folder_news (session_id, text) VALUES (?, ?)").run(sessionId, text);
  }

  /**
   * Deletes the sessions with every row that belongs to them, all or nothing. A row belongs to a session when its
   * table has a `session_id`, so a table added later is covered too. The conversations in another app that the
   * sessions were brought over from are remembered, for `importWasDeleted`.
   */
  deleteSessions(ids: string[]): void {
    const tables = this.db
      .query("SELECT t.name FROM sqlite_master AS t, pragma_table_info(t.name) AS c WHERE t.type = 'table' AND c.name = 'session_id'")
      .all() as { name: string }[];
    this.db.transaction(() => {
      for (const id of ids) {
        this.db
          .query("INSERT OR IGNORE INTO deleted_imports (source) SELECT imported_from FROM sessions WHERE id = ? AND imported_from IS NOT NULL")
          .run(id);
        for (const table of tables) this.db.query(`DELETE FROM ${table.name} WHERE session_id = ?`).run(id);
        this.db.query("DELETE FROM sessions WHERE id = ?").run(id);
      }
      this.leavePermissionNotices(ids);
    })();
  }

  /** Whether the user deleted the session brought over from another app's conversation `source`. */
  importWasDeleted(source: string): boolean {
    return this.db.query("SELECT 1 FROM deleted_imports WHERE source = ?").get(source) !== null;
  }

  /** The session brought over from another app's conversation `source`, with the time of the last turn copied. */
  findImported(source: string): { session: Session; until: number } | null {
    const row = this.db.query("SELECT * FROM sessions WHERE imported_from = ?").get(source) as Record<string, any> | null;
    return row ? { session: toSession(row), until: row.imported_until ?? 0 } : null;
  }

  /** Records where a session came from and how far its copy goes; `activeAt` places it in the list as the other app did. */
  markImported(sessionId: string, source: string, until: number, activeAt = 0): void {
    this.db
      .query("UPDATE sessions SET imported_from = ?, imported_until = ?, updated_at = MAX(updated_at, ?) WHERE id = ?")
      .run(source, until, activeAt, sessionId);
  }

  /** For each session brought over from another app, the time of the last turn copied, which the user saw there. */
  importedUntilTimes(): Map<string, number> {
    const rows = this.db.query("SELECT id, imported_until FROM sessions WHERE imported_until IS NOT NULL").all() as { id: string; imported_until: number }[];
    return new Map(rows.map((row) => [row.id, row.imported_until]));
  }

  /** Apps the user let every session use with computer use, by bundle id and who signed them; an earlier KerfL did not note the latter. */
  alwaysAllowedApps(): { bundleId: string; name: string; signer: string | null }[] {
    return (this.db.query("SELECT bundle_id, name, signer FROM computer_apps ORDER BY name").all() as { bundle_id: string; name: string; signer: string | null }[]).map((row) => ({
      bundleId: row.bundle_id,
      name: row.name,
      signer: row.signer,
    }));
  }

  /** @throws {Error} for a program without a bundle id, since the row would stand for every other one too. */
  allowAppAlways(bundleId: string, name: string, signer: string | null = null): void {
    if (!bundleId) throw new Error(`${name} has no bundle id, so it cannot be allowed for good.`);
    this.db.query("INSERT OR REPLACE INTO computer_apps (bundle_id, name, signer, allowed_at) VALUES (?, ?, ?, ?)").run(bundleId, name, signer, Date.now());
  }

  /** One kind of list of what waits to go to each session, as it was last saved; it saves itself on every change. */
  waitingLists<T>(kind: WaitingKind): WaitingLists<T> {
    const rows = this.db.query("SELECT session_id, items FROM waiting WHERE kind = ?").all(kind) as { session_id: string; items: string }[];
    const save = (sessionId: string, items: T[] | null) => {
      if (items?.length) this.db.query("INSERT OR REPLACE INTO waiting (session_id, kind, items) VALUES (?, ?, ?)").run(sessionId, kind, JSON.stringify(items));
      else this.db.query("DELETE FROM waiting WHERE session_id = ? AND kind = ?").run(sessionId, kind);
    };
    return new WaitingLists(new Map(rows.map((row) => [row.session_id, JSON.parse(row.items) as T[]])), save);
  }

  /** What is known about each account's limits and login, as last saved. */
  listAccountStates(): SavedAccountState[] {
    const rows = this.db.query("SELECT * FROM account_states").all() as Record<string, any>[];
    return rows.map((row) => ({
      accountId: row.account_id,
      limitedUntil: row.limited_until ?? null,
      loggedOut: Boolean(row.logged_out),
      usage: row.usage ? JSON.parse(row.usage) : null,
    }));
  }

  setAccountState(state: SavedAccountState): void {
    this.db
      .query("INSERT OR REPLACE INTO account_states (account_id, limited_until, logged_out, usage) VALUES (?, ?, ?, ?)")
      .run(state.accountId, state.limitedUntil, Number(state.loggedOut), state.usage ? JSON.stringify(state.usage) : null);
  }

  /** Records that a turn is running in the session, replacing what was recorded for the turn before it. */
  openTurn(sessionId: string, origin: OpenTurn["origin"], restarts: number): void {
    this.db
      .query("INSERT OR REPLACE INTO open_turns (session_id, origin, started_at, waiting_on_user, restarts, interrupted_at) VALUES (?, ?, ?, 0, ?, NULL)")
      .run(sessionId, origin, Date.now(), restarts);
  }

  setTurnWaitingOnUser(sessionId: string, waiting: boolean): void {
    this.db.query("UPDATE open_turns SET waiting_on_user = ? WHERE session_id = ?").run(Number(waiting), sessionId);
  }

  /** Records that the session's turn waits for an account to have usage again, and where it left off; null once it goes on. */
  setUsageWait(sessionId: string, turn: WaitingTurn | null): void {
    this.db.query("UPDATE open_turns SET usage_wait = ? WHERE session_id = ?").run(turn ? JSON.stringify(turn) : null, sessionId);
  }

  /** Records that a turn cut off by a restart was not carried on, so the session waits on the user. */
  markTurnInterrupted(sessionId: string, at: number): void {
    this.db.query("UPDATE open_turns SET interrupted_at = ? WHERE session_id = ?").run(at, sessionId);
  }

  closeTurn(sessionId: string): void {
    this.db.query("DELETE FROM open_turns WHERE session_id = ?").run(sessionId);
  }

  /** Turns that were running when the app last stopped, and those it found that way before and left for the user. */
  listOpenTurns(): OpenTurn[] {
    const rows = this.db.query("SELECT * FROM open_turns ORDER BY started_at").all() as Record<string, any>[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      origin: row.origin,
      startedAt: row.started_at,
      waitingOnUser: Boolean(row.waiting_on_user),
      restarts: row.restarts,
      interruptedAt: row.interrupted_at ?? null,
      usageWait: row.usage_wait ? (JSON.parse(row.usage_wait) as WaitingTurn) : null,
    }));
  }

  addWakeUp(sessionId: string, at: number, note: string, label: string | null = null): WakeUp {
    const createdAt = Date.now();
    const result = this.db.query("INSERT INTO wake_ups (session_id, at, note, label, created_at) VALUES (?, ?, ?, ?, ?)").run(sessionId, at, note, label, createdAt);
    return { id: Number(result.lastInsertRowid), sessionId, at, note, label, createdAt };
  }

  /** Every wake-up not sent yet, the soonest first. */
  listWakeUps(): WakeUp[] {
    const rows = this.db.query("SELECT * FROM wake_ups ORDER BY at, id").all() as Record<string, any>[];
    return rows.map((row) => ({ id: row.id, sessionId: row.session_id, at: row.at, note: row.note, label: row.label, createdAt: row.created_at }));
  }

  deleteWakeUp(id: number): void {
    this.db.query("DELETE FROM wake_ups WHERE id = ?").run(id);
  }

  /** Adds a notice for the user, and drops the session's oldest ones waiting beyond `most`. */
  addNotice(sessionId: string, text: string, at: number, most: number): Notice {
    const { title } = this.requireSession(sessionId);
    const result = this.db.query("INSERT INTO notices (session_id, text, at) VALUES (?, ?, ?)").run(sessionId, text, at);
    this.db
      .query("DELETE FROM notices WHERE session_id = $session AND id NOT IN (SELECT id FROM notices WHERE session_id = $session ORDER BY id DESC LIMIT $most)")
      .run({ $session: sessionId, $most: most });
    return { id: Number(result.lastInsertRowid), sessionId, title, text, at };
  }

  /** The notices not shown yet, oldest first, each with its session's title as it is now. */
  listNotices(): Notice[] {
    const rows = this.db.query("SELECT n.*, s.title FROM notices AS n JOIN sessions AS s ON s.id = n.session_id ORDER BY n.id").all() as Record<string, any>[];
    return rows.map((row) => ({ id: row.id, sessionId: row.session_id, title: row.title, text: row.text, at: row.at }));
  }

  deleteNotice(id: number): void {
    this.db.query("DELETE FROM notices WHERE id = ?").run(id);
  }

  /** The sign-ins that have run out and that the user was told of, the oldest first. */
  listSignIns(): SignInNotice[] {
    return this.db.query("SELECT id, kind, profile, since FROM sign_ins ORDER BY since, rowid").all() as SignInNotice[];
  }

  addSignIn({ id, kind, profile, since }: SignInNotice): void {
    this.db.query("INSERT OR IGNORE INTO sign_ins (id, kind, profile, since) VALUES (?, ?, ?, ?)").run(id, kind, profile, since);
  }

  deleteSignIn(id: string): void {
    this.db.query("DELETE FROM sign_ins WHERE id = ?").run(id);
  }

  /** The macOS permissions that KerfL Screen is missing and that the user was shown, the oldest first. */
  listPermissionNotices(): PermissionNotice[] {
    const rows = this.db.query("SELECT notice FROM permission_notices").all() as { notice: string }[];
    return rows.map((row) => JSON.parse(row.notice) as PermissionNotice).sort((a, b) => a.since - b.since);
  }

  keepPermissionNotice(notice: PermissionNotice): void {
    this.db.query("INSERT OR REPLACE INTO permission_notices (permission, notice) VALUES (?, ?)").run(notice.permission, JSON.stringify(notice));
  }

  deletePermissionNotice(permission: Permission): void {
    this.db.query("DELETE FROM permission_notices WHERE permission = ?").run(permission);
  }

  /** Takes sessions that were archived or deleted off the notices. One that no other session ran into goes, as nobody waits for it. */
  private leavePermissionNotices(ids: string[]): void {
    for (const notice of this.listPermissionNotices()) {
      const sessions = notice.sessions.filter(({ id }) => !ids.includes(id));
      if (sessions.length === 0) this.deletePermissionNotice(notice.permission);
      else if (sessions.length < notice.sessions.length) this.keepPermissionNotice({ ...notice, sessions });
    }
  }

  /** The tools the user clicked Always allow for in a session, in the order of the clicks. */
  alwaysAllowedTools(sessionId: string): string[] {
    const rows = this.db.query("SELECT tool FROM always_allowed WHERE session_id = ? ORDER BY allowed_at, rowid").all(sessionId) as { tool: string }[];
    return rows.map((row) => row.tool);
  }

  allowToolAlways(sessionId: string, tool: string): void {
    this.db.query("INSERT OR IGNORE INTO always_allowed (session_id, tool, allowed_at) VALUES (?, ?, ?)").run(sessionId, tool, Date.now());
  }

  /** Takes an Always allow back. */
  askAgainFor(sessionId: string, tool: string): void {
    this.db.query("DELETE FROM always_allowed WHERE session_id = ? AND tool = ?").run(sessionId, tool);
  }

  /** Records a card as the user is shown it. */
  addCard(card: Pick<CardRecord, "id" | "sessionId" | "tool" | "summary" | "toolUseId" | "askedAt">): void {
    this.db
      .query("INSERT INTO cards (id, session_id, tool, summary, tool_use_id, asked_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(card.id, card.sessionId, card.tool, card.summary, card.toolUseId, card.askedAt);
  }

  endCard(id: string, ending: CardEnding): void {
    this.db.query("UPDATE cards SET ended_at = ?, ending = ? WHERE id = ?").run(Date.now(), ending, id);
  }

  /** Ends the cards that still waited when KerfL last stopped. */
  cutOffCards(): void {
    this.db.query("UPDATE cards SET ended_at = ?, ending = 'cut_off' WHERE ended_at IS NULL").run(Date.now());
  }

  /** The cards that ended at `since`, in ms, or later, and those that still wait, oldest first. */
  cardsSince(since: number): CardRecord[] {
    const rows = this.db
      .query("SELECT c.*, s.title FROM cards AS c JOIN sessions AS s ON s.id = c.session_id WHERE c.ended_at >= ? OR c.ended_at IS NULL ORDER BY c.asked_at, c.rowid")
      .all(since) as Record<string, any>[];
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      title: row.title,
      tool: row.tool,
      summary: row.summary,
      toolUseId: row.tool_use_id,
      askedAt: row.asked_at,
      endedAt: row.ended_at,
      ending: row.ending,
    }));
  }

  /** The steps the session's agent started from `since`, in ms, on, without what they printed, oldest first. */
  stepsSince(sessionId: string, since: number): Pick<ToolCall, "name" | "summary" | "createdAt">[] {
    return this.db
      .query("SELECT name, summary, created_at AS createdAt FROM tool_calls WHERE session_id = ? AND created_at >= ? ORDER BY created_at")
      .all(sessionId, since) as Pick<ToolCall, "name" | "summary" | "createdAt">[];
  }

  /** Whether no message came to the session since `at` and its agent took no step but calls to `tools`. */
  onlyAnsweredSince(sessionId: string, at: number, tools: string[]): boolean {
    const other = this.db
      .query(
        `SELECT 1 FROM messages WHERE session_id = $id AND created_at > $at AND role IN ('user', 'note')
         UNION ALL
         SELECT 1 FROM tool_calls WHERE session_id = $id AND created_at > $at AND name NOT IN (SELECT value FROM json_each($tools))
         LIMIT 1`,
      )
      .get({ $id: sessionId, $at: at, $tools: JSON.stringify(tools) });
    return other === null;
  }

  /** When the session's conversation last grew by a message or a finished step, in ms; its creation when it never did. */
  lastActivityAt(sessionId: string): number {
    const row = this.db
      .query(
        `SELECT MAX(
           (SELECT created_at FROM sessions WHERE id = $id),
           COALESCE((SELECT MAX(created_at) FROM messages WHERE session_id = $id), 0),
           COALESCE((SELECT MAX(created_at) FROM tool_calls WHERE session_id = $id), 0)
         ) AS at`,
      )
      .get({ $id: sessionId }) as { at: number | null };
    return row.at ?? 0;
  }

  setCursor(sessionId: string, vendor: Vendor, cursor: VendorCursor): void {
    this.db
      .query(
        `INSERT INTO cursors (session_id, vendor, native_session_id, seen_seq, fork_on_resume, missed) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, vendor) DO UPDATE SET
           native_session_id = excluded.native_session_id, seen_seq = excluded.seen_seq, fork_on_resume = excluded.fork_on_resume, missed = excluded.missed`,
      )
      .run(sessionId, vendor, cursor.nativeSessionId, cursor.seenSeq, Number(Boolean(cursor.forkOnResume)), cursor.missed?.length ? JSON.stringify(cursor.missed) : null);
  }
}

/**
 * What waits to go to a session: messages from other sessions, and the user's queued messages. And the sign-ins that ran out
 * (see `SignIns`) which it is to hear about when they work again.
 */
export type WaitingKind = "inbox" | "queued" | "signed_out";

/** An account's limits and login as KerfL last knew them; `limitedUntil` is in ms. */
export interface SavedAccountState {
  accountId: string;
  limitedUntil: number | null;
  loggedOut: boolean;
  usage: (UsageReading & { checkedAt: number }) | null;
}

/**
 * A turn that was running when this was last saved. `restarts` counts how often it was already carried on after
 * a restart cut it off; `interruptedAt` is set once a restart cut it off and it was left for the user.
 */
export interface OpenTurn {
  sessionId: string;
  origin: "user" | "session";
  startedAt: number;
  waitingOnUser: boolean;
  restarts: number;
  interruptedAt: number | null;
  usageWait: WaitingTurn | null;
}

/**
 * A turn that waits for an account to have usage again: the wait so far, and where the turn left off, which is all
 * it takes to carry it on, also after a restart. Times are in ms.
 */
export interface WaitingTurn {
  /** When the turn first found every account out of usage, and how many tries since then found it still so. */
  since: number;
  tries: number;
  /** The next try, and the account it is on, as last told to the user; `until` is 0 before that. */
  until: number;
  accountId: string;
  /** After a try that found no usage, the soonest an account with a known limit is tried again. */
  notBefore: number;
  prompt: string;
  promptSeq: number | null;
  attachments: Attachment[];
  replies: string[];
  producedOutput: boolean;
  lostTasks: number;
  unread: Message[];
}

/** A note a session asked to be sent at `at`, in ms. */
export interface WakeUp {
  id: number;
  sessionId: string;
  at: number;
  note: string;
  /** What it is for, in a few words for the user, or null when the session gave none. */
  label: string | null;
  createdAt: number;
}

/** Something a session has for the user to see as a notification, under the session's title. */
export interface Notice {
  id: number;
  sessionId: string;
  title: string;
  text: string;
  at: number;
}

/** A worktree folder KerfL is removing or has removed; one that is simply there has no row. */
export interface WorktreeRow {
  path: string;
  state: "leaving" | "removed";
  /** What it takes to make the folder again; null for one that is to go and was not looked at yet. */
  removed: LeftWorktree | null;
}

function toWorktree(row: Record<string, any>): WorktreeRow {
  const base = row.base_name && row.base_commit ? { name: row.base_name, commit: row.base_commit } : null;
  const removed = row.head ? { repo: row.repo, branch: row.branch, head: row.head, base, files: JSON.parse(row.files), inner: JSON.parse(row.inner_worktrees) } : null;
  return { path: row.path, state: row.state, removed };
}

/** A list per session that saves each change as it is made, so what it holds is back after a restart. */
export class WaitingLists<T> {
  constructor(
    private readonly lists: Map<string, T[]>,
    private readonly save: (sessionId: string, items: T[] | null) => void,
  ) {}

  get(sessionId: string): T[] | undefined {
    return this.lists.get(sessionId);
  }

  set(sessionId: string, items: T[]): this {
    this.lists.set(sessionId, items);
    this.save(sessionId, items);
    return this;
  }

  delete(sessionId: string): boolean {
    this.save(sessionId, null);
    return this.lists.delete(sessionId);
  }

  keys(): string[] {
    return [...this.lists.keys()];
  }
}

function toSession(row: Record<string, any>): Session {
  return {
    id: row.id,
    title: row.title,
    cwd: row.cwd,
    vendor: row.vendor,
    accountId: row.account_id,
    model: row.model,
    effort: row.effort ?? null,
    access: row.access,
    parentId: row.parent_id ?? null,
    branch: row.branch ?? null,
    archivedAt: row.archived_at ?? null,
    broughtBackAt: row.brought_back_at ?? null,
    contextUsed: row.context_used ?? null,
    contextWindow: row.context_window ?? null,
    suggestion: row.suggestion ?? null,
    finishLine: row.finish_line ? (JSON.parse(row.finish_line) as FinishLine) : null,
    review: row.review ? (JSON.parse(row.review) as Review) : null,
    reviewOf: row.review_of ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: Record<string, any>): Message {
  return {
    seq: row.seq,
    role: row.role,
    vendor: row.vendor,
    accountId: row.account_id,
    text: row.text,
    ...(row.attachments ? { attachments: JSON.parse(row.attachments) as Attachment[] } : {}),
    ...(row.error ? { error: true as const } : {}),
    ...(row.unread ? { unread: true as const } : {}),
    createdAt: row.created_at,
  };
}

function toItem(row: Record<string, any>): SessionItem {
  return { ...JSON.parse(row.data), kind: row.kind, id: row.id, afterSeq: row.after_seq, createdAt: row.created_at } as SessionItem;
}
