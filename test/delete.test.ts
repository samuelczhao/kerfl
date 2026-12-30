import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { Engine, SessionBusyError } from "../src/server/engine.ts";
import { addWorktree, removeWorktree } from "../src/server/git.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, QueuedMessage, Session, TurnRequest, TurnResult } from "../src/server/types.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-delete-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude", label: "Claude A" }] };
const done: TurnResult = { outcome: { status: "ok" }, nativeSessionId: "native", text: "done" };

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.toString().trim();
}

function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", file);
}

let made = 0;

/** An engine on a database file, with a repository to make worktrees from and one session working in it. */
function setup(runTurn: (request: TurnRequest) => Promise<TurnResult> = async () => done) {
  const home = join(root, String(++made));
  const repo = join(home, "repo");
  const worktreeRoot = join(home, "worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(worktreeRoot);
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-m", "first");
  const path = join(home, "kerfl.sqlite");
  const store = new Store(path);
  const closedShells: string[] = [];
  const driver: Driver = { vendor: "claude", runTurn };
  const options = {
    createWorktree: addWorktree,
    removeWorktree,
    worktreeRoot,
    shell: { read: () => null, run: () => {}, close: async (id: string) => void closedShells.push(id) },
  };
  const engine = new Engine(store, config, { claude: driver }, options);
  const open = (title: string, cwd = repo, parentId: string | null = null) =>
    store.createSession({ title, cwd, vendor: "claude", accountId: "claude-a", model: null, access: "auto", parentId });
  const lead = open("Lead");
  const startInWorktree = async (title = "Task") => {
    const child = await engine.startChild(lead.id, { title, prompt: "go", worktree: true });
    await settled(engine, child.id, lead.id);
    return child;
  };
  return { home, repo, worktreeRoot, path, store, engine, closedShells, driver, options, open, lead, startInWorktree };
}

async function settled(engine: Engine, ...ids: string[]): Promise<void> {
  while (ids.some((id) => engine.isRunning(id))) await Bun.sleep(1);
}

const branches = (repo: string) => git(repo, "branch", "--format=%(refname:short)").split("\n").sort();

/** How many rows each table keyed by session holds for these sessions. */
function rowsFor(path: string, ids: string[]): Record<string, number> {
  const db = new Database(path, { readonly: true });
  const marks = ids.map(() => "?").join(", ");
  const counts: Record<string, number> = {};
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
    const columns = (db.query(`PRAGMA table_info(${name})`).all() as { name: string }[]).map((column) => column.name);
    const key = name === "sessions" ? "id" : columns.includes("session_id") ? "session_id" : null;
    if (key) counts[name] = (db.query(`SELECT COUNT(*) AS n FROM ${name} WHERE ${key} IN (${marks})`).get(...ids) as { n: number }).n;
  }
  db.close();
  return counts;
}

function fill(store: Store, id: string): void {
  store.saveFolderNews(id, "Your folder is back.");
  store.appendMessage(id, { role: "user", vendor: null, accountId: null, text: "hello" });
  store.setCursor(id, "claude", { nativeSessionId: "native", seenSeq: 1 });
  store.appendToolCall(id, { callId: "c", parentCallId: null, name: "Bash", summary: "ls", result: "", ok: true });
  store.addItem(id, { kind: "proposal", title: "Later", prompt: "do it", worktree: false, status: "open", childId: null });
  store.openTurn(id, "session", 0);
  store.markTurnInterrupted(id, 1);
  store.addWakeUp(id, Date.now() + 60_000, "check");
  store.addNotice(id, "Done", 1, 5);
  store.addCard({ id: `card of ${id}`, sessionId: id, tool: "Bash", summary: "ls", toolUseId: null, askedAt: 1 });
  store.allowToolAlways(id, "Edit");
  store.waitingLists<string>("inbox").set(id, ["waiting"]);
  store.waitingLists<QueuedMessage>("queued").set(id, [{ text: "waiting", attachments: [] }]);
}

test("deleting a session removes it and all its sub-sessions from every table, and nothing of any other session", async () => {
  const ctx = setup();
  const child = ctx.open("Child", ctx.repo, ctx.lead.id);
  const grandchild = ctx.open("Grandchild", ctx.repo, child.id);
  const other = ctx.open("Other");
  const family = [ctx.lead.id, child.id, grandchild.id];
  for (const id of [...family, other.id]) fill(ctx.store, id);
  const before = rowsFor(ctx.path, family);
  expect(Object.keys(before).sort()).toEqual(["always_allowed", "cards", "cursors", "folder_news", "messages", "notices", "open_turns", "session_items", "sessions", "tool_calls", "waiting", "wake_ups"]);
  for (const count of Object.values(before)) expect(count).toBeGreaterThanOrEqual(3);
  const others = rowsFor(ctx.path, [other.id]);

  let told = 0;
  const engine = new Engine(ctx.store, config, { claude: ctx.driver }, ctx.options);
  engine.onChange(() => told++);
  expect(engine.queuedMessages(child.id).map(({ text }) => text)).toEqual(["waiting"]);
  expect(await engine.deleteSession(ctx.lead.id)).toEqual({ deleted: family, kept: [] });

  expect(Object.values(rowsFor(ctx.path, family)).every((count) => count === 0)).toBe(true);
  expect(rowsFor(ctx.path, [other.id])).toEqual(others);
  expect(engine.queuedMessages(child.id).map(({ text }) => text)).toEqual([]);
  expect(ctx.closedShells.sort()).toEqual([...family].sort());
  expect(told).toBeGreaterThan(0);
  expect(existsSync(ctx.repo)).toBe(true);
});

test("after a restart nothing of a deleted session is carried on, sent or written again", async () => {
  const calls: TurnRequest[] = [];
  const ctx = setup(async (request) => (calls.push(request), done));
  const child = ctx.open("Child", ctx.repo, ctx.lead.id);
  for (const id of [ctx.lead.id, child.id]) fill(ctx.store, id);
  await ctx.engine.deleteSession(ctx.lead.id);

  const again = new Engine(new Store(ctx.path), config, { claude: ctx.driver }, ctx.options);
  again.recoverAfterRestart();
  await Bun.sleep(5);
  expect(calls).toEqual([]);
  expect(Object.values(rowsFor(ctx.path, [ctx.lead.id, child.id])).every((count) => count === 0)).toBe(true);
});

test("a session is not deleted while a sub-session of it works, and can be once that has stopped", async () => {
  let finish = () => {};
  const ctx = setup(() => new Promise((resolve) => (finish = () => resolve(done))));
  const child = ctx.open("Child", ctx.repo, ctx.lead.id);
  const turn = ctx.engine.send(child.id, "work");

  const refused = await ctx.engine.deleteSession(ctx.lead.id).catch((error) => error);
  expect(refused).toBeInstanceOf(SessionBusyError);
  expect(refused.status).toBe(409);
  expect(ctx.store.getSession(ctx.lead.id)).not.toBeNull();
  expect(ctx.store.listMessages(child.id)).not.toEqual([]);

  finish();
  await turn;
  expect((await ctx.engine.deleteSession(ctx.lead.id)).deleted).toEqual([ctx.lead.id, child.id]);
});

test("a clean worktree whose branch is merged goes with its branch, and files git ignores do not hold it back", async () => {
  const ctx = setup();
  const child = await ctx.startInWorktree();
  commit(child.cwd, "work.txt");
  git(ctx.repo, "merge", child.branch!);
  mkdirSync(join(child.cwd, "ignored"));
  writeFileSync(join(child.cwd, "ignored", "cache"), "x");

  expect(await ctx.engine.deleteSession(child.id)).toEqual({ deleted: [child.id], kept: [] });
  expect(existsSync(child.cwd)).toBe(false);
  expect(branches(ctx.repo)).toEqual(["main"]);
  expect(existsSync(join(ctx.repo, "work.txt"))).toBe(true);
  expect(ctx.store.getSession(ctx.lead.id)).not.toBeNull();
});

test("a worktree with an untracked or a changed file stays with its branch, and the answer names it", async () => {
  const ctx = setup();
  const untracked = await ctx.startInWorktree("Untracked");
  const changed = await ctx.startInWorktree("Changed");
  git(ctx.repo, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(untracked.cwd, "notes.txt"), "not saved anywhere else");
  writeFileSync(join(changed.cwd, ".gitignore"), "changed");

  const { kept } = await ctx.engine.deleteSession(ctx.lead.id);
  const reason = "it has uncommitted or untracked files";
  expect(kept).toEqual([
    { path: untracked.cwd, reason },
    { path: changed.cwd, reason },
  ]);
  expect(existsSync(join(untracked.cwd, "notes.txt"))).toBe(true);
  expect(branches(ctx.repo)).toEqual([changed.branch!, untracked.branch!, "main"].sort());
  expect(ctx.store.listSessions()).toEqual([]);
});

test("a worktree whose commits are not merged stays with its branch, also when they are on another branch or on none", async () => {
  const ctx = setup();
  const own = await ctx.startInWorktree("Own");
  commit(own.cwd, "own.txt");
  const renamed = await ctx.startInWorktree("Renamed");
  git(renamed.cwd, "switch", "-c", "feature");
  commit(renamed.cwd, "feature.txt");
  const detached = await ctx.startInWorktree("Detached");
  git(detached.cwd, "switch", "--detach");
  commit(detached.cwd, "detached.txt");
  const lost = git(detached.cwd, "rev-parse", "HEAD").slice(0, 8);

  const { kept } = await ctx.engine.deleteSession(ctx.lead.id);
  expect(kept).toEqual([
    { path: own.cwd, reason: `its branch ${own.branch} is not merged` },
    { path: renamed.cwd, reason: "its branch feature is not merged" },
    { path: detached.cwd, reason: `its commit ${lost} is not merged` },
  ]);
  for (const child of [own, renamed, detached]) expect(existsSync(child.cwd)).toBe(true);
  expect(branches(ctx.repo)).toEqual(["feature", "main", own.branch!, renamed.branch!, detached.branch!].sort());
});

test("a worktree with another worktree inside it stays", async () => {
  const ctx = setup();
  const child = await ctx.startInWorktree();
  const inner = join(child.cwd, "ignored", "inner");
  git(child.cwd, "worktree", "add", "-b", "inner", inner);
  writeFileSync(join(inner, "draft.txt"), "x");

  expect((await ctx.engine.deleteSession(child.id)).kept).toEqual([{ path: child.cwd, reason: "another worktree is inside it" }]);
  expect(existsSync(join(inner, "draft.txt"))).toBe(true);
});

test("a folder another session works in stays until the last of them is deleted", async () => {
  const ctx = setup();
  const child = await ctx.startInWorktree();
  mkdirSync(join(child.cwd, "ignored"));
  const linked = join(ctx.home, "link");
  symlinkSync(join(child.cwd, "ignored"), linked);
  const inside = ctx.open("Inside", linked);
  const fork = ctx.engine.fork(child.id);

  expect((await ctx.engine.deleteSession(child.id)).kept).toHaveLength(1);
  expect((await ctx.engine.deleteSession(fork.id)).kept).toEqual([{ path: child.cwd, reason: '"Inside" works in it' }]);
  expect(existsSync(child.cwd)).toBe(true);
  expect(branches(ctx.repo)).toContain(child.branch!);

  expect((await ctx.engine.deleteSession(inside.id)).kept).toEqual([]);
  expect(existsSync(child.cwd)).toBe(false);
  expect(branches(ctx.repo)).toEqual(["main"]);
});

test("a folder outside the worktree root is never touched, also when a link in the root leads to it", async () => {
  const ctx = setup();
  const outside = join(ctx.home, "outside");
  git(ctx.repo, "worktree", "add", "-b", "mine", outside);
  symlinkSync(outside, join(ctx.worktreeRoot, "outside"));
  const sessions: Session[] = [
    ctx.open("Main folder"),
    ctx.open("Own worktree", outside),
    ctx.open("Through a link", join(ctx.worktreeRoot, "outside")),
    ctx.open("Around the root", join(ctx.worktreeRoot, "..", "outside")),
    ctx.open("The root", ctx.worktreeRoot),
  ];
  for (const session of sessions) expect((await ctx.engine.deleteSession(session.id)).kept).toEqual([]);
  expect(existsSync(join(outside, ".gitignore"))).toBe(true);
  expect(existsSync(ctx.worktreeRoot)).toBe(true);
  expect(branches(ctx.repo)).toEqual(["main", "mine"]);
});

test("a sub-session whose parent is deleted while its worktree is being made is not started", async () => {
  const calls: TurnRequest[] = [];
  const ctx = setup(async (request) => (calls.push(request), done));
  const starting = ctx.engine.startChild(ctx.lead.id, { title: "Late", prompt: "go", worktree: true }).catch((error) => error);
  await ctx.engine.deleteSession(ctx.lead.id);

  expect((await starting).message).toContain("was deleted");
  expect(calls).toEqual([]);
  expect(ctx.store.listSessions()).toEqual([]);
  expect(rowsFor(ctx.path, [ctx.lead.id]).messages).toBe(0);
  expect(branches(ctx.repo)).toEqual(["main"]);
});
