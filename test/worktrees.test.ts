import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { Engine, type UiEvent } from "../src/server/engine.ts";
import { addWorktree, checkpointWorkingFolder, folderChanges, folderStatus, mentionableFiles, removeWorktree, workFolder } from "../src/server/git.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import { TIDY_AFTER_MS, tidySubSessions } from "../src/server/tidy.ts";
import type { Driver, Session, TurnRequest, TurnResult } from "../src/server/types.ts";
import { FOLDER_IS_BACK, FOLDER_REMOVED } from "../src/server/worktrees.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-worktrees-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude", label: "Claude A" }] };
const done: TurnResult = { outcome: { status: "ok" }, nativeSessionId: "native", text: "done" };
const passed: TurnResult = { ...done, text: '```json\n{"verdict":"pass","findings":[]}\n```' };

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.toString().trim();
}

function commit(cwd: string, file: string, text = file): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", `add ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

const branches = (repo: string) => git(repo, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split("\n").sort();
/** The folders git knows as worktrees of the repository, its main one included. */
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").split("\n").flatMap((line) => (line.startsWith("worktree ") ? [line.slice(9)] : [])).sort();

let made = 0;

/** An engine that makes real worktrees from a small repository, with a lead at work in it. `there` notes for each turn whether its folder was there when the agent started. */
function setup(answer: (request: TurnRequest) => TurnResult | Promise<TurnResult> = (request) => (request.reviewedFolders ? passed : done)) {
  const home = join(root, String(++made));
  const repo = join(home, "repo");
  const worktreeRoot = join(home, "worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(worktreeRoot);
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n.env\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-m", "first");

  const path = join(home, "kerfl.sqlite");
  const store = new Store(path);
  const calls: (TurnRequest & { there: boolean })[] = [];
  const prepared: string[] = [];
  const listed: string[] = [];
  const openShells = new Set<string>();
  const driver: Driver = {
    vendor: "claude",
    runTurn: async (request) => {
      calls.push({ ...request, there: existsSync(join(request.cwd, ".git")) });
      return answer(request);
    },
    terminalCommand: () => ({ cmd: ["claude"], env: {}, nativeSessionId: null }),
    prepareTurn: ({ cwd }) => void prepared.push(cwd),
    listCommands: async (_account, cwd) => (listed.push(cwd), [{ name: "init", description: "", hint: "" }] as never),
  };
  const options = {
    createWorktree: addWorktree,
    removeWorktree,
    worktreeRoot,
    workFolder,
    shell: { read: (id: string) => (openShells.has(id) ? "$" : null), run: () => {}, close: async (id: string) => void openShells.delete(id) },
  };
  const engine = new Engine(store, config, { claude: driver }, options);
  const again = () => new Engine(store, config, { claude: driver }, options);
  const open = (title: string, cwd = repo, parentId: string | null = null) => store.createSession({ title, cwd, vendor: "claude", accountId: "claude-a", model: null, access: "auto", parentId });
  const lead = open("Lead");
  const start = async (title = "Task", more: { review?: { vendor: null } } = {}) => {
    const child = await engine.startChild(lead.id, { title, prompt: "go", worktree: true, ...more });
    await settled(engine, store);
    return child;
  };
  const isArchived = (id: string) => store.requireSession(id).archivedAt !== null;
  return { home, repo, worktreeRoot, store, engine, again, calls, prepared, listed, openShells, open, lead, start, isArchived };
}

async function settled(engine: Engine, store: Store): Promise<void> {
  for (let quiet = 0, tries = 0; quiet < 3; tries++) {
    if (tries > 5000) throw new Error("Timed out.");
    await Bun.sleep(1);
    quiet = store.listSessions().some(({ id }) => engine.isRunning(id)) ? 0 : quiet + 1;
  }
}

/** Waits until nothing is being removed or made again. */
async function quiet(...engines: Engine[]): Promise<void> {
  for (const engine of engines) {
    const { worktrees } = engine as unknown as { worktrees: { queue: Promise<unknown>; busy: Map<string, Promise<unknown>> } };
    for (let before: unknown; before !== worktrees.queue || worktrees.busy.size > 0; ) {
      before = worktrees.queue;
      await Promise.allSettled([worktrees.queue, ...worktrees.busy.values()]);
      await Bun.sleep(1);
    }
  }
}

async function archive(engine: Engine, id: string): Promise<void> {
  engine.archiveSession(id);
  await quiet(engine);
}

const said = (store: Store, id: string) => store.listMessages(id).map((message) => message.text);

test("archiving removes a clean worktree whose branch is not merged, and the branch stays with its commits", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  mkdirSync(join(child.cwd, "ignored"));
  writeFileSync(join(child.cwd, "ignored", "cache"), "x");
  writeFileSync(join(child.cwd, ".env"), "TOKEN=made-up");
  const messages = ctx.store.listMessages(child.id).length;

  ctx.engine.archiveSession(child.id);
  // It returns before anything is deleted.
  expect([ctx.isArchived(child.id), existsSync(child.cwd)]).toEqual([true, true]);
  await quiet(ctx.engine);

  expect(existsSync(child.cwd)).toBe(false);
  expect(git(ctx.repo, "rev-parse", child.branch!)).toBe(tip);
  expect(worktrees(ctx.repo)).toEqual([ctx.repo]);
  expect(readdirSync(join(ctx.worktreeRoot, ".removed"))).toEqual([]);
  // Nothing is written into the conversation, which the morning report would take for news.
  expect(ctx.store.listMessages(child.id)).toHaveLength(messages);
  git(ctx.repo, "merge", child.branch!);
  expect(existsSync(join(ctx.repo, "work.txt"))).toBe(true);
});

test("a merged branch goes with its folder, one that was only pushed stays", async () => {
  const ctx = setup();
  const [merged, untouched, pushed] = [await ctx.start("Merged"), await ctx.start("Untouched"), await ctx.start("Pushed")];
  commit(merged.cwd, "merged.txt");
  git(ctx.repo, "merge", merged.branch!);
  const origin = join(ctx.home, "origin.git");
  git(ctx.home, "init", "--bare", origin);
  git(ctx.repo, "remote", "add", "origin", origin);
  commit(pushed.cwd, "pushed.txt");
  git(pushed.cwd, "push", "-u", "origin", pushed.branch!);

  await archive(ctx.engine, ctx.lead.id);
  for (const { cwd } of [merged, untouched, pushed]) expect(existsSync(cwd)).toBe(false);
  expect(branches(ctx.repo)).toEqual([pushed.branch!, "main"].sort());
});

test("no branch goes while the repository's main folder is on none, or on another line of work", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  git(ctx.repo, "switch", "--detach", child.branch!);
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);
  expect(branches(ctx.repo)).toEqual([child.branch!, "main"].sort());
});

/** Each leaves the worktree in a state in which it has to stay, and returns why. */
const KEPT_BY: Record<string, (ctx: ReturnType<typeof setup>, child: Session) => string> = {
  "a changed file": (_ctx, { cwd }) => (writeFileSync(join(cwd, ".gitignore"), "changed"), "it has uncommitted or untracked files"),
  "a staged file": (_ctx, { cwd }) => (writeFileSync(join(cwd, "new.txt"), "x"), git(cwd, "add", "new.txt"), "it has uncommitted or untracked files"),
  "an untracked file, also when git's settings hide those": (ctx, { cwd }) => {
    git(ctx.repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(cwd, "notes.txt"), "nowhere else");
    return "it has uncommitted or untracked files";
  },
  "a changed file git was told to overlook": (_ctx, { cwd }) => {
    git(cwd, "update-index", "--skip-worktree", ".gitignore");
    writeFileSync(join(cwd, ".gitignore"), "changed");
    return "git was told to overlook changes in .gitignore";
  },
  "another worktree inside it": (_ctx, { cwd }) => {
    git(cwd, "worktree", "add", "-b", "inner", join(cwd, "ignored", "inner"));
    writeFileSync(join(cwd, "ignored", "inner", "draft.txt"), "x");
    return "another worktree is inside it";
  },
  "a second session that is not archived": (ctx, { cwd }) => (ctx.open("Second", cwd), '"Second" works in it'),
  "a session that works in a folder inside it": (ctx, { cwd }) => {
    mkdirSync(join(cwd, "ignored"));
    ctx.open("Inside", join(cwd, "ignored"));
    return '"Inside" works in it';
  },
  "an archived session that got there through a link": (ctx, { cwd }) => {
    symlinkSync(cwd, join(ctx.home, "link"));
    ctx.store.setArchived([ctx.open("Linked", join(ctx.home, "link")).id], 1);
    return '"Linked" works in it through a link';
  },
  "an open shell": (ctx, { id }) => (ctx.openShells.add(id), 'the shell of "Task" is open in it'),
  "a commit no branch has": (_ctx, { cwd }) => {
    git(cwd, "switch", "--detach");
    return `no branch has its commit ${commit(cwd, "detached.txt").slice(0, 8)}`;
  },
  "a merge that is not finished": (ctx, { cwd }) => {
    commit(cwd, "ours.txt");
    commit(ctx.repo, "theirs.txt");
    git(cwd, "merge", "--no-commit", "-s", "ours", "main");
    return "a merge is under way in it";
  },
  "a lock": (ctx, { cwd }) => (git(ctx.repo, "worktree", "lock", cwd), "it is locked in git"),
};

for (const [what, prepare] of Object.entries(KEPT_BY)) {
  test(`a worktree stays, with everything in it, because of ${what}`, async () => {
    const ctx = setup();
    const child = await ctx.start();
    const reason = prepare(ctx, child);
    const before = { status: git(child.cwd, "status", "--porcelain", "--untracked-files=all"), head: git(child.cwd, "rev-parse", "HEAD"), branches: branches(ctx.repo), worktrees: worktrees(ctx.repo) };

    await archive(ctx.engine, child.id);
    expect(ctx.isArchived(child.id)).toBe(true);
    const after = { status: git(child.cwd, "status", "--porcelain", "--untracked-files=all"), head: git(child.cwd, "rev-parse", "HEAD"), branches: branches(ctx.repo), worktrees: worktrees(ctx.repo) };
    expect(after).toEqual(before);
    expect(ctx.store.listWorktrees()).toEqual([]);
    expect(await ctx.engine.archivedWorktrees()).toMatchObject({ removable: [], kept: what.startsWith("a se") ? [] : [{ path: child.cwd, reason }] });
    // The session goes on in the folder it left.
    ctx.openShells.clear();
    await ctx.engine.send(child.id, "more");
    expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
    expect(ctx.calls.at(-1)!.prompt).not.toContain(FOLDER_IS_BACK);
  });
}

test("a file written while KerfL looked at the folder brings the folder back to its place", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  const { worktrees: folders } = ctx.engine as any;
  const save = ctx.store.saveWorktree.bind(ctx.store);
  ctx.store.saveWorktree = (path, state, removed) => {
    // The folder has just been moved aside, and git is about to be asked once more.
    if (state === "removed") writeFileSync(join(ctx.worktreeRoot, ".removed", child.branch!.slice(6), "late.txt"), "x");
    save(path, state, removed);
  };
  expect(await folders.remove([child.cwd])).toEqual([{ path: child.cwd, reason: '"Task" works in it' }]);
  ctx.store.setArchived([child.id], 1);
  expect(await folders.remove([child.cwd])).toEqual([{ path: child.cwd, reason: "it has uncommitted or untracked files" }]);
  expect(existsSync(join(child.cwd, "late.txt"))).toBe(true);
  expect(git(child.cwd, "status", "--porcelain")).toBe("?? late.txt");
  expect(ctx.store.listWorktrees()).toEqual([]);
});

test("folders whose write permission was taken away are deleted too", async () => {
  const ctx = setup();
  const child = await ctx.start();
  mkdirSync(join(child.cwd, "ignored", "module"), { recursive: true });
  writeFileSync(join(child.cwd, "ignored", "module", "file"), "x");
  chmodSync(join(child.cwd, "ignored", "module"), 0o555);
  await archive(ctx.engine, child.id);
  expect(readdirSync(ctx.worktreeRoot)).toEqual([".removed"]);
  expect(readdirSync(join(ctx.worktreeRoot, ".removed"))).toEqual([]);
});

test("a message brings a session back in its folder: same path, branch and commit, before its agent starts", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  writeFileSync(join(child.cwd, ".env"), "TOKEN=made-up");
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);

  ctx.engine.sendBetween(ctx.lead.id, child.id, "one more thing");
  await settled(ctx.engine, ctx.store);
  const call = ctx.calls.findLast(({ cwd }) => cwd === child.cwd)!;
  expect(call).toMatchObject({ there: true, nativeSessionId: "native" });
  expect(call.prompt).toContain("one more thing");
  expect(call.prompt).toContain(FOLDER_IS_BACK);
  expect([git(child.cwd, "symbolic-ref", "--short", "HEAD"), git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual([child.branch!, tip, ""]);
  expect(existsSync(join(child.cwd, ".env"))).toBe(false);
  expect(ctx.isArchived(child.id)).toBe(false);
  expect(said(ctx.store, child.id).filter((text) => text.includes("made this session's worktree folder again"))).toHaveLength(1);
  expect(ctx.store.listWorktrees()).toEqual([]);

  await ctx.engine.send(child.id, "and another");
  expect(ctx.calls.at(-1)!.prompt).not.toContain(FOLDER_IS_BACK);
  // It can go and come back again.
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);
  await ctx.engine.send(child.id, "the user writes to it");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
});

test("a session whose merged branch is gone comes back on that branch, made again at the recorded commit", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  git(ctx.repo, "merge", "--no-ff", child.branch!);
  const before = await folderStatus(child.cwd);
  expect(before!.base).toMatchObject({ name: "main", commits: 1, ahead: 0 });
  await archive(ctx.engine, child.id);
  expect(branches(ctx.repo)).toEqual(["main"]);
  expect(await folderStatus(child.cwd, ctx.engine.removedFolder(child.id))).toEqual({ ...before!, removed: true });
  commit(ctx.repo, "later.txt");

  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  expect([git(child.cwd, "symbolic-ref", "--short", "HEAD"), git(child.cwd, "rev-parse", "HEAD")]).toEqual([child.branch!, tip]);
  // What it did before still shows as its work.
  expect(await folderStatus(child.cwd)).toEqual(before);
});

test("a folder on a commit that a branch holds goes, and comes back on that commit and no branch", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  commit(child.cwd, "more.txt");
  git(child.cwd, "switch", "--detach", tip);
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);
  await ctx.engine.send(child.id, "go on");
  expect([git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "branch", "--show-current")]).toEqual([tip, ""]);
});

test("a session on a branch of its own naming comes back on that one, where it is now", async () => {
  const ctx = setup();
  const child = await ctx.start();
  git(child.cwd, "switch", "-c", "feature");
  commit(child.cwd, "feature.txt");
  await archive(ctx.engine, child.id);
  expect(branches(ctx.repo)).toEqual(["feature", "main"]);
  // The lead goes on with the branch while the session is away.
  git(ctx.repo, "switch", "feature");
  const tip = commit(ctx.repo, "by-the-lead.txt");
  git(ctx.repo, "switch", "main");
  await ctx.engine.send(child.id, "go on");
  expect([git(child.cwd, "branch", "--show-current"), git(child.cwd, "rev-parse", "HEAD")]).toEqual(["feature", tip]);
});

test("a click on the box brings the folder back at once, and those of its sub-sessions when they are next used", async () => {
  const ctx = setup();
  const part = await ctx.start("Part");
  const below = await ctx.engine.startChild(part.id, { title: "Below", prompt: "go", worktree: true });
  await settled(ctx.engine, ctx.store);
  for (const { cwd } of [part, below]) commit(cwd, "work.txt");
  await archive(ctx.engine, part.id);
  expect([part, below].map(({ cwd }) => existsSync(cwd))).toEqual([false, false]);
  const events: UiEvent[] = [];
  ctx.engine.subscribe(part.id, (event) => events.push(event));

  ctx.engine.bringBack(part.id);
  expect(ctx.isArchived(part.id)).toBe(false);
  await quiet(ctx.engine);
  expect([part, below].map(({ cwd }) => existsSync(cwd))).toEqual([true, false]);
  expect(events.some(({ kind }) => kind === "folder")).toBe(true);
  expect(ctx.isArchived(below.id)).toBe(false);
  expect(ctx.engine.removedFolder(below.id)).not.toBeNull();
  await ctx.engine.send(below.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: below.cwd, there: true });
});

test("a session whose folder cannot be made again says why, does not start, and does once that is put right", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  await archive(ctx.engine, child.id);
  git(ctx.repo, "switch", child.branch!);
  const before = ctx.calls.length;

  await ctx.engine.send(child.id, "go on");
  await settled(ctx.engine, ctx.store);
  // Only its lead had a turn, which hears that it failed.
  expect(ctx.calls.slice(before).map(({ cwd, prompt }) => [cwd, prompt.includes("cannot make it again")])).toEqual([[ctx.repo, true]]);
  expect(said(ctx.store, child.id).at(-1)).toContain(`cannot make it again: its branch ${child.branch} is checked out in ${ctx.repo}`);
  expect(ctx.engine.activity(child.id)).toBe("failed");
  expect(existsSync(child.cwd)).toBe(false);

  git(ctx.repo, "switch", "main");
  await ctx.engine.retry(child.id);
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });

  await archive(ctx.engine, child.id);
  mkdirSync(join(child.cwd, "left-behind"), { recursive: true });
  ctx.engine.bringBack(child.id);
  await Bun.sleep(1);
  await quiet(ctx.engine);
  expect(said(ctx.store, child.id).at(-1)).toContain(`something else is at ${child.cwd} now`);
  rmSync(child.cwd, { recursive: true });
  renameSync(ctx.repo, `${ctx.repo}-moved`);
  await ctx.engine.send(child.id, "go on");
  expect(said(ctx.store, child.id).at(-1)).toContain("its repository is not at");
});

test("a session whose folder someone else deleted does not start in a missing folder", async () => {
  const ctx = setup();
  const folder = join(ctx.home, "elsewhere");
  mkdirSync(folder);
  const { id } = ctx.open("Elsewhere", folder);
  rmSync(folder, { recursive: true });
  await ctx.engine.send(id, "hello");
  expect(ctx.calls).toEqual([]);
  expect(said(ctx.store, id).at(-1)).toContain(`${folder}, does not exist any more`);
  expect(() => ctx.engine.openTerminal(id)).toThrow("does not exist any more");
});

test("a message that comes while the folder is being removed waits for that, and the agent has its folder", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  for (let wait = 0; wait < 60; wait += 6) {
    ctx.engine.archiveSession(child.id);
    await Bun.sleep(wait);
    await ctx.engine.send(child.id, "wait, one more");
    expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
    expect(git(child.cwd, "rev-parse", "HEAD")).toBe(tip);
    expect(git(child.cwd, "status", "--porcelain")).toBe("");
  }
  await quiet(ctx.engine);
  expect(existsSync(child.cwd)).toBe(true);
});

test("a folder that is asked to go again on its way out keeps what it takes to make it again", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  const { worktrees: folders } = ctx.engine as any;
  const save = ctx.store.saveWorktree.bind(ctx.store);
  const rows: unknown[] = [];
  let again: Promise<unknown> | undefined;
  ctx.store.saveWorktree = (path, state, removed) => {
    save(path, state, removed);
    if (state !== "leaving" || !removed || again) return;
    again = folders.remove([path]);
    rows.push(ctx.store.getWorktree(path)!.removed);
  };
  await archive(ctx.engine, child.id);
  await again;
  expect(rows).toEqual([{ repo: join(ctx.repo, ".git"), branch: child.branch, head: tip, base: { name: "main", commit: git(ctx.repo, "rev-parse", "main") } }]);
  expect([existsSync(child.cwd), ctx.engine.removedFolder(child.id)?.head]).toEqual([false, tip]);
});

test("removing one session's folder does not hold up another session", async () => {
  const ctx = setup();
  const [first, second] = [await ctx.start("First"), await ctx.start("Second")];
  ctx.engine.archiveSession(first.id);
  const { busy } = (ctx.engine as any).worktrees as { busy: Map<string, Promise<unknown>> };
  busy.set(first.cwd, new Promise(() => {}));
  await ctx.engine.send(second.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: second.cwd, there: true });
});

test("what an older KerfL archived is not touched at start-up, by tidying or by a later archive, only listed and swept when asked", async () => {
  const ctx = setup();
  const [clean, dirty, open] = [await ctx.start("Clean"), await ctx.start("Dirty"), await ctx.start("Open")];
  commit(clean.cwd, "work.txt", "x".repeat(200_000));
  writeFileSync(join(dirty.cwd, "notes.txt"), "nowhere else");
  // An older KerfL only noted the time.
  ctx.store.setArchived([clean.id, dirty.id], Date.now() - 1000);

  const engine = ctx.again();
  engine.recoverAfterRestart();
  tidySubSessions(ctx.store, engine);
  await quiet(engine);
  expect(existsSync(clean.cwd)).toBe(true);

  const common = join(ctx.repo, ".git");
  const stamps = () => [...new Bun.Glob("**/*").scanSync({ cwd: common, dot: true })].sort().map((file) => `${file} ${statSync(join(common, file)).mtimeMs}`);
  const before = stamps();
  // A file touched since the index was written is what makes git refresh it.
  writeFileSync(join(clean.cwd, ".gitignore"), "ignored/\n.env\n");
  const list = await engine.archivedWorktrees();
  expect(list).toMatchObject({
    removable: [{ path: clean.cwd, sessions: ["Clean"] }],
    kept: [{ path: dirty.cwd, sessions: ["Dirty"], reason: "it has uncommitted or untracked files" }],
  });
  expect(list.bytes).toBeGreaterThan(200_000);
  expect(list.bytes).toBe(list.removable[0]!.bytes!);
  expect(stamps()).toEqual(before);
  expect([clean, dirty, open].map(({ cwd }) => existsSync(cwd))).toEqual([true, true, true]);
  expect(ctx.store.listWorktrees()).toEqual([]);

  // Archiving its lead now does not take the older ones along.
  engine.archiveSession(ctx.lead.id);
  await quiet(engine);
  expect([clean, dirty, open].map(({ cwd }) => existsSync(cwd))).toEqual([true, true, false]);

  const swept = await engine.sweepArchivedWorktrees();
  expect(swept).toHaveLength(2);
  expect(swept).toContainEqual({ path: clean.cwd, reason: null });
  expect(swept).toContainEqual({ path: dirty.cwd, reason: "it has uncommitted or untracked files" });
  expect([clean, dirty].map(({ cwd }) => existsSync(cwd))).toEqual([false, true]);
  expect(branches(ctx.repo)).toContain(clean.branch!);
  await engine.send(clean.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: clean.cwd, there: true });
});

test("a sub-session KerfL archives by itself loses its folder too", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  tidySubSessions(ctx.store, ctx.engine, Date.now() + TIDY_AFTER_MS * 1.1);
  expect(ctx.isArchived(child.id)).toBe(true);
  await quiet(ctx.engine);
  expect(existsSync(child.cwd)).toBe(false);
  expect(branches(ctx.repo)).toContain(child.branch!);
});

test("a removal that a restart cut off goes on after it, wherever it was", async () => {
  const ctx = setup();
  const [waiting, moved, half] = [await ctx.start("Waiting"), await ctx.start("Moved"), await ctx.start("Half")];
  const tips = [waiting, moved, half].map(({ cwd }) => (commit(cwd, "a.txt"), commit(cwd, "b.txt")));
  const aside = (cwd: string) => join(ctx.worktreeRoot, ".removed", cwd.split("/").at(-1)!);
  mkdirSync(join(ctx.worktreeRoot, ".removed"));
  ctx.store.setArchived([waiting.id, moved.id, half.id], Date.now());
  const record = ({ branch }: Session, head: string) => ({ repo: join(ctx.repo, ".git"), branch, head, base: null });
  ctx.store.saveWorktree(waiting.cwd, "leaving", null);
  ctx.store.saveWorktree(moved.cwd, "leaving", record(moved, tips[1]!));
  git(ctx.repo, "worktree", "move", moved.cwd, aside(moved.cwd));
  ctx.store.saveWorktree(half.cwd, "removed", record(half, tips[2]!));
  git(ctx.repo, "worktree", "move", half.cwd, aside(half.cwd));
  rmSync(join(aside(half.cwd), "a.txt"));

  const engine = ctx.again();
  engine.recoverAfterRestart();
  await quiet(engine);
  expect(readdirSync(ctx.worktreeRoot)).toEqual([".removed"]);
  expect(readdirSync(join(ctx.worktreeRoot, ".removed"))).toEqual([]);
  expect(worktrees(ctx.repo)).toEqual([ctx.repo]);
  for (const [index, child] of [waiting, moved, half].entries()) {
    await engine.send(child.id, "go on");
    expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
    expect([git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual([tips[index]!, ""]);
  }
});

test("a folder that KerfL was stopped in the middle of making is made anew", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  ctx.store.saveWorktree(child.cwd, "returning", { repo: join(ctx.repo, ".git"), branch: child.branch, head: tip, base: null });
  rmSync(join(child.cwd, "work.txt"));
  const engine = ctx.again();
  engine.recoverAfterRestart();
  expect(engine.removedFolder(child.id)).not.toBeNull();
  await engine.send(child.id, "go on");
  expect(existsSync(join(child.cwd, "work.txt"))).toBe(true);
  expect(git(child.cwd, "status", "--porcelain")).toBe("");
});

test("the page reads the branch, its commits and its files as before while the folder is gone", async () => {
  const ctx = setup();
  const child = await ctx.start();
  mkdirSync(join(child.cwd, "src"));
  commit(child.cwd, "src/a.ts", "one\n");
  const tip = commit(child.cwd, "work.txt", "two\n");
  commit(ctx.repo, "elsewhere.txt");
  const views = ["branch", "commits", "uncommitted", tip, null];
  const read = async () => ({
    status: await folderStatus(child.cwd, ctx.engine.removedFolder(child.id)),
    views: await Promise.all(views.map((view) => folderChanges(child.cwd, view, ctx.engine.removedFolder(child.id)))),
    files: (await mentionableFiles(child.cwd, ctx.engine.removedFolder(child.id))).sort(),
  });
  const before = await read();
  expect(before.status).toMatchObject({ branch: child.branch, base: { name: "main", commits: 2, ahead: 2 } });
  expect(before.files).toContain("src/a.ts");
  await archive(ctx.engine, child.id);

  const gone = { ...before.status!, removed: true as const };
  expect(await read()).toEqual({ ...before, status: gone, views: before.views.map((view) => ({ ...view!, folder: gone })) });
  // Its lead merges it meanwhile, by its branch.
  git(ctx.repo, "merge", child.branch!);
  expect((await read()).status!.base).toMatchObject({ commits: 2, ahead: 0 });
  // Not even the repository is needed to say that the folder was removed.
  renameSync(ctx.repo, `${ctx.repo}-moved`);
  expect((await read()).status).toEqual({ ...gone, base: null });
  expect((await read()).files).toEqual([]);
});

test("nothing starts in a removed folder: not the head start, the list of commands, a side question or the shell", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  await ctx.engine.prepareTurn(child.id);
  expect(ctx.prepared).toEqual([child.cwd]);
  await archive(ctx.engine, child.id);
  const before = ctx.calls.length;

  await ctx.engine.prepareTurn(child.id);
  expect(ctx.prepared).toHaveLength(1);
  expect(await ctx.engine.slashCommands(child.id)).toEqual([]);
  expect(ctx.listed).toEqual([]);
  expect(ctx.engine.sideQuestion(child.id, "what was it?")).rejects.toThrow(FOLDER_REMOVED);
  expect(ctx.engine.enterFolderForShell(child.id)).rejects.toThrow(FOLDER_REMOVED);
  expect([ctx.calls.length, existsSync(child.cwd), ctx.isArchived(child.id)]).toEqual([before, false, true]);

  // The agent's own app is started where the chat would be, so the session comes back with its folder.
  await ctx.engine.enterFolder(child.id);
  expect(ctx.engine.openTerminal(child.id).cwd).toBe(child.cwd);
  expect([existsSync(child.cwd), ctx.isArchived(child.id)]).toEqual([true, false]);
  expect(await ctx.engine.slashCommands(child.id)).toHaveLength(1);
  await ctx.engine.enterFolderForShell(child.id);
});

test("a lead reads an archived sub-session as before, and list_sessions says that its folder is gone", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  const tool = async (name: string, args: object = {}) =>
    ((await handleMcp(ctx.engine, ctx.store, ctx.lead.id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any).result.content[0].text as string;
  const before = await tool("read_session", { session: child.id });
  expect(await tool("archive_session", { session: child.id })).toContain(`branch ${child.branch} stays until it is merged`);
  await quiet(ctx.engine);
  expect(existsSync(child.cwd)).toBe(false);
  expect(await tool("read_session", { session: child.id })).toBe(before);
  const [member] = JSON.parse(await tool("list_sessions")) as { state: string; branch: string }[];
  expect(member).toMatchObject({ branch: child.branch, state: expect.stringContaining("its worktree folder was removed, and comes back") });
});

test("work that was reviewed is not reviewed again only because its folder came back, and new work is, in the folder", async () => {
  const ctx = setup((request) => {
    if (request.reviewedFolders) return passed;
    if (request.prompt.includes("build more")) commit(request.cwd, "more.txt");
    return done;
  });
  const child = await ctx.start("Task", { review: { vendor: null } });
  const reviews = () => ctx.calls.filter((call) => call.reviewedFolders);
  expect(reviews()).toHaveLength(1);
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);

  ctx.engine.sendBetween(ctx.lead.id, child.id, "thanks");
  await settled(ctx.engine, ctx.store);
  expect(reviews()).toHaveLength(1);
  await archive(ctx.engine, child.id);
  ctx.engine.sendBetween(ctx.lead.id, child.id, "build more");
  await settled(ctx.engine, ctx.store);
  expect(reviews()).toHaveLength(2);
  expect(reviews().at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  expect(ctx.store.requireSession(child.id).review).toMatchObject({ state: "passed" });

  // A reviewer that the user asks something stays archived, so the folder is there for its answer only.
  await archive(ctx.engine, child.id);
  const { reviewerId } = ctx.store.requireSession(child.id).review!;
  await ctx.engine.send(reviewerId!, "what did you look at?");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  await quiet(ctx.engine);
  expect([existsSync(child.cwd), ctx.isArchived(reviewerId!)]).toEqual([false, true]);
});

test("a worktree cut from an archived sub-session's work starts at its branch, without its folder", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  await archive(ctx.engine, child.id);
  const next = await ctx.engine.startChild(ctx.lead.id, { title: "Next", prompt: "go", worktree: true, cwd: child.cwd });
  const inside = await ctx.engine.startChild(ctx.lead.id, { title: "Inside", prompt: "go", cwd: child.cwd });
  expect(git(next.cwd, "rev-parse", "HEAD")).toBe(tip);
  expect((await folderStatus(next.cwd))!.base).toMatchObject({ name: child.branch!, commits: 0 });
  await settled(ctx.engine, ctx.store);
  expect(ctx.calls.every(({ there }) => there)).toBe(true);
  expect(inside.cwd).toBe(child.cwd);
  expect(existsSync(child.cwd)).toBe(true);
});

test("a snapshot of a folder that is gone is none, and no error", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  await archive(ctx.engine, child.id);
  expect(await checkpointWorkingFolder(child.cwd, "name")).toBeNull();
  expect(git(ctx.repo, "for-each-ref", "refs/kerfl")).toBe("");
});

test("deleting a session whose folder is gone takes the branch once it is merged, and else says that it stays", async () => {
  const ctx = setup();
  const [merged, unmerged, shared] = [await ctx.start("Merged"), await ctx.start("Unmerged"), await ctx.start("Shared")];
  for (const [index, { cwd }] of [merged, unmerged, shared].entries()) commit(cwd, `${index}.txt`);
  const copy = ctx.engine.fork(shared.id);
  ctx.engine.archiveSession(copy.id);
  for (const { id } of [merged, unmerged, shared]) await archive(ctx.engine, id);
  expect([merged, unmerged, shared].map(({ cwd }) => existsSync(cwd))).toEqual([false, false, false]);
  git(ctx.repo, "merge", merged.branch!);

  expect(await ctx.engine.deleteSession(merged.id)).toEqual({ deleted: [merged.id], kept: [] });
  expect(await ctx.engine.deleteSession(unmerged.id)).toEqual({ deleted: [unmerged.id], kept: [], keptBranches: [unmerged.branch!] });
  expect(await ctx.engine.deleteSession(shared.id)).toEqual({ deleted: [shared.id], kept: [] });
  expect(branches(ctx.repo)).toEqual([unmerged.branch!, shared.branch!, "main"].sort());
  await ctx.engine.send(copy.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: shared.cwd, there: true });
});
