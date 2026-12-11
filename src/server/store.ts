import { Database } from "bun:sqlite";
import type { Access, Message, MessageRole, Session, Vendor, VendorCursor } from "./types.ts";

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
    `);
    const columns = (this.db.query("PRAGMA table_info(sessions)").all() as { name: string }[]).map((column) => column.name);
    if (!columns.includes("parent_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN parent_id TEXT");
    if (!columns.includes("branch")) this.db.exec("ALTER TABLE sessions ADD COLUMN branch TEXT");
  }

  createSession(input: {
    title: string;
    cwd: string;
    vendor: Vendor;
    accountId: string;
    model: string | null;
    access: Access;
    parentId?: string | null;
    branch?: string | null;
  }): Session {
    const now = Date.now();
    const session: Session = { id: crypto.randomUUID(), parentId: null, branch: null, ...input, createdAt: now, updatedAt: now };
    this.db
      .query(
        `INSERT INTO sessions (id, title, cwd, vendor, account_id, model, access, created_at, updated_at, parent_id, branch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(session.id, session.title, session.cwd, session.vendor, session.accountId, session.model, session.access, now, now, session.parentId, session.branch);
    return session;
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

  updateSession(id: string, patch: Partial<Pick<Session, "title" | "vendor" | "accountId" | "model" | "access">>): Session {
    const next = { ...this.requireSession(id), ...patch, updatedAt: Date.now() };
    this.db
      .query("UPDATE sessions SET title = ?, vendor = ?, account_id = ?, model = ?, access = ?, updated_at = ? WHERE id = ?")
      .run(next.title, next.vendor, next.accountId, next.model, next.access, next.updatedAt, id);
    return next;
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

  appendMessage(sessionId: string, input: { role: MessageRole; vendor: Vendor | null; accountId: string | null; text: string }): Message {
    const last = this.db.query("SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?").get(sessionId) as { seq: number };
    const message: Message = { seq: last.seq + 1, ...input, createdAt: Date.now() };
    this.db
      .query("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sessionId, message.seq, message.role, message.vendor, message.accountId, message.text, message.createdAt);
    this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(message.createdAt, sessionId);
    return message;
  }

  listMessages(sessionId: string): Message[] {
    const rows = this.db.query("SELECT * FROM messages WHERE session_id = ? ORDER BY seq").all(sessionId) as Record<string, any>[];
    return rows.map((row) => ({
      seq: row.seq,
      role: row.role,
      vendor: row.vendor,
      accountId: row.account_id,
      text: row.text,
      createdAt: row.created_at,
    }));
  }

  getCursor(sessionId: string, vendor: Vendor): VendorCursor {
    const row = this.db.query("SELECT * FROM cursors WHERE session_id = ? AND vendor = ?").get(sessionId, vendor) as Record<string, any> | null;
    return row ? { nativeSessionId: row.native_session_id, seenSeq: row.seen_seq } : { nativeSessionId: null, seenSeq: 0 };
  }

  setCursor(sessionId: string, vendor: Vendor, cursor: VendorCursor): void {
    this.db
      .query(
        `INSERT INTO cursors VALUES (?, ?, ?, ?)
         ON CONFLICT (session_id, vendor) DO UPDATE SET native_session_id = excluded.native_session_id, seen_seq = excluded.seen_seq`,
      )
      .run(sessionId, vendor, cursor.nativeSessionId, cursor.seenSeq);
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
    access: row.access,
    parentId: row.parent_id ?? null,
    branch: row.branch ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
