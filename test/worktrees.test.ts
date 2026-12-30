import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { Engine, type UiEvent } from "../src/server/engine.ts";
import { addWorktree, checkpointWorkingFolder, folderChanges, folderStatus, mentionableFiles, removeWorktree, workFolder } from "../src/server/git.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import { TIDY_AFTER_MS, tidySubSessions } from "../src/server/tidy.ts";
import type { Driver, Session, TurnRequest, TurnResult } from "../src/server/types.ts";
import { MOST_PUT_ASIDE } from "../src/server/ignored-files.ts";
import { FOLDER_IS_BACK, FOLDER_REMOVED } from "../src/server/worktrees.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-worktrees-")));
afterAll(() => {
  // Some folders here do not allow it.
  Bun.spawnSync(["chmod", "-R", "u+rwx", root]);
  rmSync(root, { recursive: true, force: true });
});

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
  writeFileSync(join(repo, ".gitignore"), "ignored/\nnode_modules/\ndist/\n.env\n*.local\n");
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

/** Makes a repository that has nothing to do with the session's, with one commit. */
function otherRepository(home: string): string {
  const other = join(home, "other");
  mkdirSync(other, { recursive: true });
  git(other, "init", "-b", "main");
  writeFileSync(join(other, ".gitignore"), ".env\n");
  git(other, "add", ".gitignore");
  git(other, "commit", "-m", "first");
  return other;
}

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
  "an uncommitted file in another worktree inside it": (_ctx, { cwd }) => {
    git(cwd, "worktree", "add", "-b", "inner", join(cwd, "ignored", "inner"));
    writeFileSync(join(cwd, "ignored", "inner", "draft.txt"), "x");
    return "another repository or worktree is inside it, at ignored/inner";
  },
  "an uncommitted file in a worktree of another repository, deep in a package folder": (ctx, { cwd }) => {
    const place = join(cwd, "node_modules", "a", "b", "inner");
    git(otherRepository(ctx.home), "worktree", "add", "-b", "inner", place);
    writeFileSync(join(place, "draft.txt"), "x");
    return "another repository or worktree is inside it, at node_modules/a/b/inner";
  },
  "a commit no branch has in a worktree of another repository": (ctx, { cwd }) => {
    const place = join(cwd, "ignored", "inner");
    git(otherRepository(ctx.home), "worktree", "add", "--detach", place);
    commit(place, "detached.txt");
    return "another repository or worktree is inside it, at ignored/inner";
  },
  "a file to put aside in a worktree of another repository": (ctx, { cwd }) => {
    const place = join(cwd, "ignored", "inner");
    git(otherRepository(ctx.home), "worktree", "add", "-b", "inner", place);
    writeFileSync(join(place, ".env"), "x");
    return "another repository or worktree is inside it, at ignored/inner";
  },
  "a repository of its own in it, though it is clean": (_ctx, { cwd }) => {
    otherRepository(join(cwd, "ignored"));
    return "another repository or worktree is inside it, at ignored/other";
  },
  "a repository without a working folder in it": (ctx, { cwd }) => {
    git(ctx.home, "init", "--bare", join(cwd, "ignored", "mirror"));
    return "another repository or worktree is inside it, at ignored/mirror";
  },
  "submodules": (ctx, { cwd }) => {
    renameSync(otherRepository(ctx.home), join(cwd, "part"));
    git(cwd, "submodule", "add", "./elsewhere", "part");
    git(cwd, "submodule", "absorbgitdirs");
    git(cwd, "commit", "-m", "add a submodule");
    return "it has submodules, and git does not remove a worktree with those";
  },
  "an ignored file too large to put aside": (_ctx, { cwd }) => {
    mkdirSync(join(cwd, "ignored"));
    writeFileSync(join(cwd, "ignored", "small.csv"), "x");
    writeFileSync(join(cwd, "ignored", "data.csv"), "");
    // It takes up no room on the disk.
    truncateSync(join(cwd, "ignored", "data.csv"), MOST_PUT_ASIDE.bytes + 1);
    return "it has more ignored files than KerfL puts aside, which is 32 MB or 2000 files, such as ignored/data.csv";
  },
  "too many ignored files to put aside": (_ctx, { cwd }) => {
    mkdirSync(join(cwd, "ignored"));
    writeFileSync(join(cwd, "ignored", "first"), "x");
    for (let at = 0; at < MOST_PUT_ASIDE.files; at++) writeFileSync(join(cwd, "ignored", String(at)), "");
    return "it has more ignored files than KerfL puts aside, which is 32 MB or 2000 files, such as ignored/first";
  },
  "an ignored file that cannot be read": (_ctx, { cwd }) => {
    writeFileSync(join(cwd, ".env"), "x", { mode: 0o000 });
    return "KerfL cannot read its ignored .env";
  },
  "a folder in it that cannot be read": (_ctx, { cwd }) => {
    mkdirSync(join(cwd, "node_modules", "closed"), { recursive: true });
    chmodSync(join(cwd, "node_modules", "closed"), 0o000);
    return "some of it cannot be read";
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
    save(path, state, removed);
    // KerfL has looked at the folder, and is about to move it aside.
    if (state === "leaving" && removed) writeFileSync(join(child.cwd, "late.txt"), "x");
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
  expect(rows).toEqual([{ repo: join(ctx.repo, ".git"), branch: child.branch, head: tip, base: { name: "main", commit: git(ctx.repo, "rev-parse", "main") }, files: [], inner: [] }]);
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
  writeFileSync(join(clean.cwd, ".gitignore"), readFileSync(join(clean.cwd, ".gitignore")));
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
  const record = ({ branch }: Session, head: string) => ({ repo: join(ctx.repo, ".git"), branch, head, base: null, files: [], inner: [] });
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

test("a folder that KerfL was stopped in the middle of making is made anew, out of sight until it is whole", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  writeFileSync(join(child.cwd, ".env"), "TOKEN=made-up");
  await archive(ctx.engine, child.id);
  const aside = join(ctx.worktreeRoot, ".removed", child.cwd.split("/").at(-1)!);
  for (const recover of [true, false]) {
    git(ctx.repo, "worktree", "add", aside, child.branch!);
    rmSync(join(aside, "work.txt"));
    writeFileSync(join(aside, "half"), "x");
    expect(ctx.engine.removedFolder(child.id)).not.toBeNull();
    const engine = ctx.again();
    if (recover) {
      engine.recoverAfterRestart();
      await quiet(engine);
      expect([existsSync(aside), existsSync(child.cwd)]).toEqual([false, false]);
    }
    await engine.send(child.id, "go on");
    expect([readFileSync(join(child.cwd, ".env"), "utf8"), git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual(["TOKEN=made-up", tip, ""]);
    await archive(engine, child.id);
  }
});

test("a stop between a folder's return and the note of it puts nothing back twice, and the agent still hears of it", async () => {
  const ctx = setup();
  const child = await ctx.start();
  fillIgnored(child.cwd);
  const before = handMade(child.cwd);
  await archive(ctx.engine, child.id);
  const forget = ctx.store.forgetWorktree;
  ctx.store.forgetWorktree = () => {
    throw new Error("KerfL stops here");
  };
  await ctx.engine.send(child.id, "go on");
  ctx.store.forgetWorktree = forget;
  expect(existsSync(child.cwd)).toBe(true);
  // The user goes on in the folder meanwhile.
  writeFileSync(join(child.cwd, "settings.local"), "a = 2\n");

  const engine = ctx.again();
  engine.recoverAfterRestart();
  await engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)!.prompt).toContain(FOLDER_IS_BACK);
  expect(readFileSync(join(child.cwd, "settings.local"), "utf8")).toBe("a = 2\n");
  expect(readFileSync(join(child.cwd, "kept-by-kerfl/settings.local"), "utf8")).toBe("a = 1\n");
  expect(everythingIn(join(child.cwd, "kept-by-kerfl"))).toEqual(["settings.local"]);
  expect(handMade(child.cwd).files.slice(0, 4)).toEqual(before.files.slice(0, 4));
});

test("a removed folder that someone else makes again gets its ignored files back, and theirs stay", async () => {
  const ctx = setup();
  const [used, archived] = [await ctx.start("Used"), await ctx.start("Archived")];
  for (const child of [used, archived]) {
    commit(child.cwd, `${child.title}.txt`);
    for (const name of [".env", "settings.local"]) writeFileSync(join(child.cwd, name), "mine");
    await archive(ctx.engine, child.id);
    git(ctx.repo, "worktree", "add", child.cwd, child.branch!);
    writeFileSync(join(child.cwd, "settings.local"), "theirs");
  }
  const engine = ctx.again();
  engine.recoverAfterRestart();
  await quiet(engine);

  await engine.send(used.id, "go on");
  const read = (child: Session, path: string) => readFileSync(join(child.cwd, path), "utf8");
  expect([read(used, ".env"), read(used, "settings.local"), read(used, "kept-by-kerfl/settings.local")]).toEqual(["mine", "theirs", "mine"]);
  expect(said(ctx.store, used.id).filter((text) => text.includes("was there again"))).toHaveLength(1);

  // Removed once more before its session was used, it loses neither.
  expect(await engine.sweepArchivedWorktrees()).toEqual([{ path: archived.cwd, reason: null }]);
  await engine.send(archived.id, "go on");
  expect([read(archived, ".env"), read(archived, "settings.local"), read(archived, "kept-by-kerfl/settings.local")]).toEqual(["mine", "theirs", "mine"]);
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

/** Fills a worktree with ignored files of both kinds: those a tool can make again, and those only someone's hand can. */
function fillIgnored(cwd: string): void {
  const write = (path: string, content: string | Uint8Array, mode: number) => {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), content);
    chmodSync(join(cwd, path), mode);
    utimesSync(join(cwd, path), 1_700_000_000, 1_700_000_000);
  };
  write(".env", "TOKEN=made-up\n", 0o600);
  write("ignored/Notes of mine.bin", Uint8Array.from({ length: 5000 }, (_, at) => (at * 7) % 256), 0o444);
  write("ignored/deep/run.sh", "#!/bin/sh\n", 0o755);
  write("ignored/secrets/key", "k", 0o400);
  write("settings.local", "a = 1\n", 0o644);
  write("ignored/node_modules/package/index.js", "x", 0o644);
  write("node_modules/package/.env", "x", 0o644);
  write("dist/out.js", "x", 0o644);
  mkdirSync(join(cwd, "ignored", "empty"));
  symlinkSync("../settings.local", join(cwd, "ignored", "link"));
  Bun.spawnSync(["mkfifo", join(cwd, "ignored", "pipe")]);
  chmodSync(join(cwd, "ignored", "secrets"), 0o500);
}

/** What `fillIgnored` made by hand, as it is in the folder: each file's bytes, permissions and time. */
function handMade(cwd: string) {
  const files = [".env", "ignored/Notes of mine.bin", "ignored/deep/run.sh", "ignored/secrets/key", "settings.local"].map((path) => {
    const { mode, mtimeMs } = statSync(join(cwd, path));
    return [path, readFileSync(join(cwd, path)).toString("hex"), (mode & 0o7777).toString(8), mtimeMs];
  });
  const folders = ["ignored/empty", "ignored/secrets"].map((path) => [path, (statSync(join(cwd, path)).mode & 0o7777).toString(8)]);
  return { files, folders, link: readlinkSync(join(cwd, "ignored", "link")) };
}

const everythingIn = (folder: string) => (existsSync(folder) ? [...new Bun.Glob("**/*").scanSync({ cwd: folder, dot: true, onlyFiles: false })].sort() : []);

test("ignored files that no tool can make again survive, byte for byte with their permissions, and the others go", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  fillIgnored(child.cwd);
  const before = handMade(child.cwd);
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);

  const copies = join(ctx.home, "kept-files", child.cwd.split("/").at(-1)!);
  expect(everythingIn(copies)).toEqual([".env", "ignored", "ignored/Notes of mine.bin", "ignored/deep", "ignored/deep/run.sh", "ignored/secrets", "ignored/secrets/key", "settings.local"].sort());
  for (const path of [join(ctx.home, "kept-files"), copies, ...everythingIn(copies).map((name) => join(copies, name))]) {
    const stat = statSync(path);
    expect([path, (stat.mode & 0o777).toString(8)]).toEqual([path, stat.isDirectory() ? "700" : "600"]);
  }
  // The page is not told of them.
  expect(JSON.stringify([await folderStatus(child.cwd, ctx.engine.removedFolder(child.id)), await mentionableFiles(child.cwd, ctx.engine.removedFolder(child.id))])).not.toContain(".local");

  await ctx.engine.send(child.id, "go on");
  expect(handMade(child.cwd)).toEqual(before);
  expect(["node_modules", "dist", "ignored/node_modules", "ignored/pipe"].map((name) => existsSync(join(child.cwd, name)))).toEqual([false, false, false, false]);
  expect(git(child.cwd, "status", "--porcelain")).toBe("");
  expect(existsSync(copies)).toBe(false);
  const { prompt } = ctx.calls.at(-1)!;
  for (const path of [".env", "settings.local", "ignored/secrets/key", "ignored/link"]) expect(prompt).toContain(path);
  expect(prompt).toContain("install or build again");
  expect(prompt).not.toContain("made-up");
  expect(said(ctx.store, child.id).join()).not.toContain("made-up");
});

test("sweeping a session an older KerfL archived keeps its ignored files as well, and deleting it deletes them", async () => {
  const ctx = setup();
  const [back, deleted] = [await ctx.start("Back"), await ctx.start("Deleted")];
  for (const { cwd } of [back, deleted]) fillIgnored(cwd);
  const before = handMade(back.cwd);
  ctx.store.setArchived([back.id, deleted.id], 1);
  expect((await ctx.engine.sweepArchivedWorktrees()).map(({ reason }) => reason)).toEqual([null, null]);
  expect(readdirSync(join(ctx.home, "kept-files"))).toHaveLength(2);
  await ctx.engine.deleteSession(deleted.id);
  expect(readdirSync(join(ctx.home, "kept-files"))).toEqual([back.cwd.split("/").at(-1)!]);
  await ctx.engine.send(back.id, "go on");
  expect(handMade(back.cwd)).toEqual(before);
});

/** Each stops a removal at one point, as KerfL's end would, and leaves the disk and the record as they are then. */
const STOPS: Record<string, (ctx: ReturnType<typeof setup>, child: Session, stop: () => never) => void> = {
  "before what was put aside is on record": (ctx, _child, stop) => {
    const save = ctx.store.saveWorktree.bind(ctx.store);
    ctx.store.saveWorktree = (path, state, removed) => (removed ? stop() : save(path, state, removed));
  },
  "between putting aside and the move": (ctx, _child, stop) => {
    const save = ctx.store.saveWorktree.bind(ctx.store);
    ctx.store.saveWorktree = (path, state, removed) => (save(path, state, removed), removed ? stop() : undefined);
  },
  "between the move and the deletion": (ctx, _child, stop) => void ((ctx.engine as any).worktrees.changed = stop),
  "in the middle of the deletion": (ctx, child, stop) => {
    const save = ctx.store.saveWorktree.bind(ctx.store);
    ctx.store.saveWorktree = (path, state, removed) => {
      save(path, state, removed);
      if (state !== "removed") return;
      for (const name of [".env", "work.txt", "node_modules"]) rmSync(join(ctx.worktreeRoot, ".removed", child.cwd.split("/").at(-1)!, name), { recursive: true });
      stop();
    };
  },
};

for (const [when, prepare] of Object.entries(STOPS)) {
  for (const next of ["goes on with it", "is asked for the session first"]) {
    test(`a stop ${when} loses no ignored file, when the next KerfL ${next}`, async () => {
      const ctx = setup();
      const child = await ctx.start();
      const tip = commit(child.cwd, "work.txt");
      fillIgnored(child.cwd);
      const before = handMade(child.cwd);
      const save = ctx.store.saveWorktree;
      let stopped = 0;
      prepare(ctx, child, () => {
        stopped++;
        throw new Error("KerfL stops here");
      });
      const { error } = console;
      console.error = () => {};
      await archive(ctx.engine, child.id).finally(() => (console.error = error));
      expect(stopped).toBe(1);
      ctx.store.saveWorktree = save;

      const engine = ctx.again();
      if (next === "goes on with it") {
        engine.recoverAfterRestart();
        await quiet(engine);
        expect(existsSync(child.cwd)).toBe(false);
        expect(readdirSync(join(ctx.worktreeRoot, ".removed"))).toEqual([]);
      }
      await engine.send(child.id, "go on");
      expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
      expect(handMade(child.cwd)).toEqual(before);
      expect([git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual([tip, ""]);
      // What a stop left behind goes at the next start.
      const last = ctx.again();
      last.recoverAfterRestart();
      await quiet(last);
      expect(everythingIn(join(ctx.home, "kept-files"))).toEqual([]);
    });
  }
}

test("an ignored file changed while KerfL puts it aside brings the folder back with the change", async () => {
  const ctx = setup();
  const child = await ctx.start();
  writeFileSync(join(child.cwd, ".env"), "TOKEN=old");
  const save = ctx.store.saveWorktree.bind(ctx.store);
  ctx.store.saveWorktree = (path, state, removed) => {
    save(path, state, removed);
    if (state === "leaving" && removed) writeFileSync(join(child.cwd, ".env"), "TOKEN=new");
  };
  ctx.store.setArchived([child.id], 1);
  const [removal] = await (ctx.engine as any).worktrees.remove([child.cwd]);
  expect(removal.reason).toBe("something was written in it while KerfL looked at it");
  expect(readFileSync(join(child.cwd, ".env"), "utf8")).toBe("TOKEN=new");
  expect([ctx.store.listWorktrees(), everythingIn(join(ctx.home, "kept-files"))]).toEqual([[], []]);
});

test("an ignored file whose place the branch has taken meanwhile comes back beside it", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  mkdirSync(join(child.cwd, "ignored"));
  for (const path of ["settings.local", "ignored/notes", ".env"]) writeFileSync(join(child.cwd, path), `mine: ${path}`);
  await archive(ctx.engine, child.id);
  // The lead goes on with the branch: it tracks the first file now, and has a link to elsewhere in place of the folder.
  const outside = join(ctx.home, "outside");
  mkdirSync(outside);
  git(ctx.repo, "switch", child.branch!);
  writeFileSync(join(ctx.repo, "settings.local"), "theirs");
  symlinkSync(outside, join(ctx.repo, "ignored"));
  git(ctx.repo, "add", "-f", "settings.local", "ignored");
  git(ctx.repo, "commit", "-m", "track them");
  git(ctx.repo, "switch", "main");

  await ctx.engine.send(child.id, "go on");
  const read = (path: string) => readFileSync(join(child.cwd, path), "utf8");
  expect([read("settings.local"), read("kept-by-kerfl/settings.local"), read("kept-by-kerfl/ignored/notes"), read(".env")]).toEqual(["theirs", "mine: settings.local", "mine: ignored/notes", "mine: .env"]);
  expect([lstatSync(join(child.cwd, "ignored")).isSymbolicLink(), readdirSync(outside)]).toEqual([true, []]);
  expect(ctx.calls.at(-1)!.prompt).toContain("in the place of settings.local, ignored/notes, so the earlier version is in kept-by-kerfl/");
});

test("ignored files that cannot be put back stay where they are safe, and the session says where", async () => {
  const ctx = setup();
  const child = await ctx.start();
  writeFileSync(join(child.cwd, ".env"), "TOKEN=made-up");
  await archive(ctx.engine, child.id);
  const copies = join(ctx.home, "kept-files", child.cwd.split("/").at(-1)!);
  chmodSync(join(copies, ".env"), 0o000);
  const before = ctx.calls.length;
  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.slice(before).filter(({ cwd }) => cwd === child.cwd)).toEqual([]);
  expect(said(ctx.store, child.id).at(-1)).toContain(`its ignored files, which are safe in ${copies}, could not be put back`);
  expect(existsSync(child.cwd)).toBe(false);
  chmodSync(join(copies, ".env"), 0o600);
  await ctx.engine.send(child.id, "go on");
  expect(readFileSync(join(child.cwd, ".env"), "utf8")).toBe("TOKEN=made-up");
});

test("a session archived again while its folder is still being deleted and made again loses it again", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  const save = ctx.store.saveWorktree.bind(ctx.store);
  let again = false;
  ctx.store.saveWorktree = (path, state, removed) => {
    save(path, state, removed);
    if (state !== "removed" || again) return;
    again = true;
    ctx.engine.bringBack(child.id);
    ctx.engine.archiveSession(child.id);
  };
  await archive(ctx.engine, child.id);
  expect(again).toBe(true);
  expect(said(ctx.store, child.id).filter((text) => text.includes("made this session's worktree folder again"))).toHaveLength(1);
  expect([existsSync(child.cwd), ctx.isArchived(child.id), ctx.engine.removedFolder(child.id)?.head]).toEqual([false, true, tip]);
  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
});

test("a clean worktree of another repository inside it goes along and comes back with it", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const other = otherRepository(ctx.home);
  const place = join(child.cwd, "ignored", "inner");
  git(other, "worktree", "add", "-b", "inner", place);
  const tip = commit(place, "inner.txt");
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);
  expect([worktrees(other), git(other, "rev-parse", "inner")]).toEqual([[other], tip]);
  await ctx.engine.send(child.id, "go on");
  expect([git(place, "branch", "--show-current"), git(place, "rev-parse", "HEAD"), git(place, "status", "--porcelain")]).toEqual(["inner", tip, ""]);

  await archive(ctx.engine, child.id);
  git(other, "switch", "inner");
  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  expect(ctx.calls.at(-1)!.prompt).toContain(`The worktree that was at ignored/inner, of ${join(other, ".git")}, could not be made again: its branch inner is checked out in ${other}.`);
});

test("the agent hears when its branch has something else by now in the place of a worktree that was inside", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  const place = join(child.cwd, "ignored", "inner");
  git(otherRepository(ctx.home), "worktree", "add", "-b", "inner", place);
  await archive(ctx.engine, child.id);
  git(ctx.repo, "switch", child.branch!);
  mkdirSync(join(ctx.repo, "ignored", "inner"), { recursive: true });
  writeFileSync(join(ctx.repo, "ignored", "inner", "tracked.txt"), "x");
  git(ctx.repo, "add", "-f", "ignored/inner/tracked.txt");
  git(ctx.repo, "commit", "-m", "take the place");
  git(ctx.repo, "switch", "main");
  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  expect(ctx.calls.at(-1)!.prompt).toContain("The worktree that was at ignored/inner, of ");
  expect(ctx.calls.at(-1)!.prompt).toContain("already exists");
  expect(readdirSync(place)).toEqual(["tracked.txt"]);
});

test("an agent hears that its folder is back after a restart too, and only once", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  await archive(ctx.engine, child.id);
  ctx.engine.bringBack(child.id);
  await quiet(ctx.engine);
  expect(existsSync(child.cwd)).toBe(true);

  const engine = ctx.again();
  engine.recoverAfterRestart();
  await engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)!.prompt).toContain(FOLDER_IS_BACK);
  await ctx.again().send(child.id, "and on");
  expect(ctx.calls.at(-1)!.prompt).not.toContain(FOLDER_IS_BACK);
});

test("a session in a folder inside a removed worktree is offered the files of that folder only, as before", async () => {
  const ctx = setup();
  const child = await ctx.start();
  mkdirSync(join(child.cwd, "packages", "one", "src"), { recursive: true });
  commit(child.cwd, "packages/one/src/a.ts");
  commit(child.cwd, "work.txt");
  const inside = ctx.open("Inside", join(child.cwd, "packages", "one"));
  const read = async () => (await mentionableFiles(inside.cwd, ctx.engine.removedFolder(inside.id))).sort();
  expect(await read()).toEqual(["src/", "src/a.ts"]);
  ctx.engine.archiveSession(inside.id);
  await archive(ctx.engine, child.id);
  expect(existsSync(child.cwd)).toBe(false);
  expect(await read()).toEqual(["src/", "src/a.ts"]);
  await ctx.engine.send(inside.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: inside.cwd });
  expect(existsSync(inside.cwd)).toBe(true);
});

/** Where a worktree lies while KerfL deletes or makes it. */
const asideOf = ({ worktreeRoot }: { worktreeRoot: string }, { cwd }: Session) => join(worktreeRoot, ".removed", cwd.split("/").at(-1)!);

test("a folder that has to come back while a program made its old place again stays whole out of it, and says so", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  writeFileSync(join(child.cwd, ".env"), "TOKEN=made-up");
  const { worktrees: folders } = ctx.engine as any;
  const changed = folders.changed;
  // KerfL has just moved the folder aside, and looks at it once more.
  folders.changed = () => {
    folders.changed = changed;
    writeFileSync(join(asideOf(ctx, child), "late.txt"), "x");
    mkdirSync(join(child.cwd, "dist"), { recursive: true });
    writeFileSync(join(child.cwd, "dist", "out.js"), "x");
  };
  ctx.store.setArchived([child.id], 1);
  const inTheWay = `its files are in ${asideOf(ctx, child)} and cannot be moved back: something else is at ${child.cwd} now`;
  expect(await folders.remove([child.cwd])).toEqual([{ path: child.cwd, reason: inTheWay }]);

  // Asked for again, it is the same, before a restart and after it.
  const engine = ctx.again();
  engine.recoverAfterRestart();
  await quiet(engine);
  expect(await engine.sweepArchivedWorktrees()).toEqual([{ path: child.cwd, reason: inTheWay }]);
  expect(await engine.archivedWorktrees()).toMatchObject({ removable: [], kept: [{ path: child.cwd, reason: `its files are in ${asideOf(ctx, child)}, because something else is at its place` }] });
  expect(everythingIn(child.cwd)).toEqual(["dist", "dist/out.js"]);
  expect(readFileSync(join(asideOf(ctx, child), "late.txt"), "utf8")).toBe("x");
  const before = ctx.calls.length;
  await engine.send(child.id, "go on");
  expect(ctx.calls.slice(before).filter(({ cwd }) => cwd !== ctx.repo)).toEqual([]);
  expect(said(ctx.store, child.id).at(-1)).toContain(`${inTheWay}. Once that is put right, a message starts the session.`);

  rmSync(join(child.cwd, "dist"), { recursive: true });
  await engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  expect([git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual([tip, "?? late.txt"]);
  expect(readFileSync(join(child.cwd, ".env"), "utf8")).toBe("TOKEN=made-up");
  expect(worktrees(ctx.repo)).toEqual([ctx.repo, child.cwd].sort());
  expect([ctx.store.listWorktrees(), readdirSync(join(ctx.worktreeRoot, ".removed"))]).toEqual([[], []]);
});

for (const recover of [false, true]) {
  test(`something else at the place of a folder that was moved aside when KerfL stopped ${recover ? "does not keep its deletion from going on" : "is not taken for the folder"}`, async () => {
    const ctx = setup();
    const child = await ctx.start();
    const tip = commit(child.cwd, "work.txt");
    const { worktrees: folders } = ctx.engine as any;
    folders.changed = () => {
      throw new Error("KerfL stops here");
    };
    await archive(ctx.engine, child.id);
    expect([ctx.store.getWorktree(child.cwd)?.state, existsSync(asideOf(ctx, child))]).toEqual(["leaving", true]);
    mkdirSync(join(child.cwd, "dist"), { recursive: true });

    const engine = ctx.again();
    if (recover) {
      engine.recoverAfterRestart();
      await quiet(engine);
      expect([ctx.store.getWorktree(child.cwd)?.state, existsSync(asideOf(ctx, child))]).toEqual(["removed", false]);
    }
    await engine.send(child.id, "go on");
    expect(said(ctx.store, child.id).at(-1)).toContain(`something else is at ${child.cwd} now. Once that is put right, a message starts the session.`);
    rmSync(join(child.cwd, "dist"), { recursive: true });
    await engine.send(child.id, "go on");
    expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
    expect([git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual([tip, ""]);
    expect(worktrees(ctx.repo)).toEqual([ctx.repo, child.cwd].sort());
  });
}

test("a session gets its folder at the same path when an empty one is there, and it goes again with the next archive", async () => {
  const ctx = setup();
  const child = await ctx.start();
  const tip = commit(child.cwd, "work.txt");
  await archive(ctx.engine, child.id);
  mkdirSync(join(child.cwd, "dist"), { recursive: true });
  await ctx.engine.send(child.id, "go on");
  expect(said(ctx.store, child.id).at(-1)).toContain(`something else is at ${child.cwd} now`);

  // The user does what that says in Finder, and leaves the folder itself.
  rmSync(join(child.cwd, "dist"), { recursive: true });
  writeFileSync(join(child.cwd, ".DS_Store"), "x");
  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
  expect([git(child.cwd, "rev-parse", "HEAD"), git(child.cwd, "status", "--porcelain")]).toEqual([tip, ""]);
  expect(worktrees(ctx.repo)).toEqual([ctx.repo, child.cwd].sort());

  await archive(ctx.engine, child.id);
  expect([existsSync(child.cwd), worktrees(ctx.repo)]).toEqual([false, [ctx.repo]]);
});

test("a folder made at the place just as git moves the worktree there does not swallow it", async () => {
  const ctx = setup();
  const child = await ctx.start();
  commit(child.cwd, "work.txt");
  await archive(ctx.engine, child.id);
  const spawn = Bun.spawn;
  let moves = 0;
  Bun.spawn = ((cmd: string[], options: never) => {
    if (cmd.includes("move") && cmd.at(-1) === child.cwd) {
      moves++;
      mkdirSync(join(child.cwd, "dist"), { recursive: true });
    }
    return spawn(cmd, options);
  }) as never;
  try {
    await ctx.engine.send(child.id, "go on");
  } finally {
    Bun.spawn = spawn;
  }
  expect(moves).toBe(1);
  expect(said(ctx.store, child.id).at(-1)).toContain(`something else is at ${child.cwd} now`);
  expect([everythingIn(child.cwd), worktrees(ctx.repo)]).toEqual([["dist"], [ctx.repo]]);
  rmSync(child.cwd, { recursive: true });
  await ctx.engine.send(child.id, "go on");
  expect(ctx.calls.at(-1)).toMatchObject({ cwd: child.cwd, there: true });
});

test("deleting a session whose folder could not be moved back says where its files are", async () => {
  const ctx = setup();
  const [dirty, clean] = [await ctx.start("Dirty"), await ctx.start("Clean")];
  const { worktrees: folders } = ctx.engine as any;
  const changed = folders.changed;
  folders.changed = () => {
    throw new Error("KerfL stops here");
  };
  for (const child of [dirty, clean]) {
    await archive(ctx.engine, child.id);
    mkdirSync(join(child.cwd, "dist"), { recursive: true });
  }
  folders.changed = changed;
  writeFileSync(join(asideOf(ctx, dirty), "late.txt"), "x");
  expect(await ctx.engine.deleteSession(dirty.id)).toEqual({ deleted: [dirty.id], kept: [{ path: asideOf(ctx, dirty), reason: "it has uncommitted or untracked files" }] });
  expect(await ctx.engine.deleteSession(clean.id)).toEqual({ deleted: [clean.id], kept: [] });
  expect(everythingIn(asideOf(ctx, dirty))).toContain("late.txt");
  expect(worktrees(ctx.repo)).toEqual([ctx.repo, asideOf(ctx, dirty)].sort());
  expect([branches(ctx.repo), ctx.store.listWorktrees()]).toEqual([[dirty.branch!, "main"].sort(), []]);
});
