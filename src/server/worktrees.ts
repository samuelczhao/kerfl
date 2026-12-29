import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { stopEarlyIn } from "./early.ts";
import { branchStart, git, mainFolderBranch, removedTip, type RemovedWorktree } from "./git.ts";
import { realPath } from "./real-paths.ts";
import type { Store } from "./store.ts";
import type { Session } from "./types.ts";

/** Where a worktree lies while its files are deleted, inside the folder KerfL makes worktrees in. */
const ASIDE = ".removed";

/** What git was in the middle of, by the file or folder it keeps for that. */
const UNDER_WAY: Record<string, string> = {
  "rebase-merge": "a rebase",
  "rebase-apply": "a rebase",
  MERGE_HEAD: "a merge",
  CHERRY_PICK_HEAD: "a cherry-pick",
  REVERT_HEAD: "a revert",
  BISECT_LOG: "a bisect",
};

/** What someone reads where the folder of an archived session is asked for. */
export const FOLDER_REMOVED =
  "KerfL removed this session's worktree folder when it was archived. Its commits are safe, and the folder comes back when you unarchive the session or send it a message.";

/** What the agent of a session whose folder was made again is told with its next message. */
export const FOLDER_IS_BACK =
  "[From KerfL: your worktree folder was removed while this session was archived and has been made again, at the same path and with everything that was committed. " +
  "Files git ignores, such as installed packages, build output and .env files, are not in it any more: install or copy what you need again.]";

/** The branch KerfL makes for the worktree folder it makes at `folder`. */
export function worktreeBranch(folder: string): string {
  return `kerfl/${basename(folder)}`;
}

/** Asks for changes without writing to the index, which git otherwise does in passing. */
const CHANGES = ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"];

/** The first file in a worktree whose changes git was told to overlook, which `git status` then does not show either. */
async function overlookedFile(path: string): Promise<string | null> {
  const files = await git(path, ["ls-files", "-v", "-z"]);
  if (!files.ok) throw new Error(files.err || "git ls-files failed");
  for (const [, file] of files.out.matchAll(/(?:^|\0)[a-zS] ([^\0]*)/g)) {
    // One left out by a sparse checkout is marked the same way and is not there.
    if (lstatSync(join(path, file!), { throwIfNoEntry: false })) return file!;
  }
  return null;
}

/**
 * Looks whether the worktree at `path` can go without losing anything git tracks. That takes a folder with no uncommitted
 * or untracked file and no other worktree in it, and a commit that a branch holds. It writes nothing, not even git's index.
 * Returns why the folder has to stay, or what it takes to make it again, without the start of its branch.
 */
export async function lookAtWorktree(path: string): Promise<{ kept: string } | { found: RemovedWorktree }> {
  if (!existsSync(join(path, ".git"))) return { kept: "it is not a git worktree" };
  const [changes, folders, worktrees, head, ref] = await Promise.all([
    git(path, CHANGES),
    git(path, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]),
    git(path, ["worktree", "list", "--porcelain"]),
    git(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    git(path, ["symbolic-ref", "--quiet", "HEAD"]),
  ]);
  if (!changes.ok || !folders.ok || !worktrees.ok) return { kept: "git cannot read it" };
  if (!head.ok) return { kept: "it has no commit" };
  const [own = "", repo = ""] = folders.out.split("\n");
  if (own === repo) return { kept: "it is a repository of its own" };
  if (changes.out) return { kept: "it has uncommitted or untracked files" };
  const under = Object.keys(UNDER_WAY).find((name) => existsSync(join(own, name)));
  if (under) return { kept: `${UNDER_WAY[under]} is under way in it` };

  const entries = worktrees.out.split("\n\n").map((entry) => entry.split("\n"));
  const places = entries.map(([first = ""]) => first.slice("worktree ".length));
  const real = realPath(path);
  if (places.some((place) => place.startsWith(`${real}/`) && existsSync(place))) return { kept: "another worktree is inside it" };
  if (entries[places.indexOf(real)]?.some((line) => /^locked\b/.test(line))) return { kept: "it is locked in git" };
  const overlooked = await overlookedFile(path);
  if (overlooked) return { kept: `git was told to overlook changes in ${overlooked}` };

  const branch = ref.ok && ref.out.startsWith("refs/heads/") ? ref.out.slice("refs/heads/".length) : null;
  if (branch === null) {
    const holders = await git(repo, ["for-each-ref", "--count=1", "--format=%(refname)", `--contains=${head.out}`, "refs/heads"]);
    if (!holders.ok || !holders.out) return { kept: `no branch has its commit ${head.out.slice(0, 8)}` };
  }
  return { found: { repo, branch, head: head.out, base: null } };
}

/**
 * Deletes a worktree that was moved to `aside`, with all in it, and git's record of it. `begun` is set to finish a deletion
 * that was cut off, whose tracked files are partly gone. Returns false, with nothing deleted, when there is something in it
 * that git does not have.
 */
async function deleteAside(repo: string, aside: string, begun: boolean): Promise<boolean> {
  if (existsSync(join(aside, ".git"))) {
    const changes = await git(aside, CHANGES);
    const missing = begun && changes.out.split("\n").every((line) => !line || /^ ?D \S/.test(line));
    if (!changes.ok || (changes.out && !missing)) return false;
  } else if (!begun) return false;
  const run = (...cmd: string[]) => Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  if ((await run("/bin/rm", "-rf", aside)) !== 0 && existsSync(aside)) {
    // Some tools take the write permission off the folders of what they install, and nothing in those can be deleted.
    await run("/usr/bin/find", aside, "-type", "d", "!", "-perm", "-u+w", "-exec", "/bin/chmod", "u+w", "{}", "+");
    if ((await run("/bin/rm", "-rf", aside)) !== 0) console.error(`Could not delete all of ${aside}.`);
  }
  await git(repo, ["worktree", "remove", "--force", aside]);
  return true;
}

/** Deletes a worktree at `path` that KerfL was stopped in the middle of making. */
async function deleteHalfMade(repo: string, path: string): Promise<void> {
  await Bun.spawn(["/bin/rm", "-rf", path], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  await git(repo, ["worktree", "remove", "--force", path]);
}

/** Deletes a branch KerfL made once the branch the repository's main working folder is on has all of it. */
async function deleteMergedBranch(repo: string, branch: string): Promise<void> {
  const main = await mainFolderBranch(repo);
  if (!main || main === branch) return;
  // Git also counts a branch as merged that was only pushed, and then deletes it, though its lead has yet to merge it.
  const merged = await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/heads/${main}`]);
  if (merged.ok) await git(repo, ["branch", "-d", branch]);
}

/** Makes the branch of a removed worktree again at the commit it had, with its start in the reflog, where `branchBase` looks for it. */
async function remakeBranch({ repo, branch, head, base }: RemovedWorktree): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const none = "0".repeat(head.length);
  const steps = [
    ...(base ? [["update-ref", "--create-reflog", "-m", `branch: Created from refs/heads/${base.name}`, ref, base.commit, none]] : []),
    ["update-ref", "--create-reflog", "-m", "commit: made again by KerfL", ref, head, base ? base.commit : none],
  ];
  for (const step of steps) {
    const made = await git(repo, step);
    if (!made.ok) throw new Error(`git could not make its branch ${branch} again: ${made.err.split("\n").at(-1)}`);
  }
}

/**
 * Makes a removed worktree again at `path`: on its branch, where that is now, or on the commit it had when the branch is
 * gone, which is then made again.
 * @throws {Error} saying why it cannot be made.
 */
export async function remakeWorktree(path: string, removed: RemovedWorktree): Promise<void> {
  const { repo, branch, head } = removed;
  if (!existsSync(repo)) throw new Error(`its repository is not at ${repo} any more`);
  const { commit, ref } = await removedTip(removed);
  if (!(await git(repo, ["cat-file", "-e", `${commit}^{commit}`])).ok) throw new Error(`its repository does not have commit ${commit.slice(0, 8)} any more`);
  if (branch !== null && !ref) await remakeBranch(removed);
  const added = await git(repo, ["worktree", "add", ...(branch === null ? ["--detach", path, head] : [path, branch])]);
  // Git reports a failure too when only the repository's own hook failed after the checkout; the folder is there then.
  if (added.ok || existsSync(join(path, ".git"))) return;
  if (branch !== null && !ref) await git(repo, ["update-ref", "-d", `refs/heads/${branch}`, head]);
  const elsewhere = /already (?:used by worktree|checked out) at '(.+)'/.exec(added.err)?.[1];
  throw new Error(elsewhere ? `its branch ${branch} is checked out in ${elsewhere}` : `git could not make it: ${added.err.split("\n").at(-1)}`);
}

/** What `du` says a folder takes up, in bytes, or null when it cannot tell. */
async function folderSize(path: string): Promise<number | null> {
  const du = Bun.spawn(["/usr/bin/du", "-sk", path], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const kilobytes = Number.parseInt(await new Response(du.stdout).text(), 10);
  await du.exited;
  return Number.isNaN(kilobytes) ? null : kilobytes * 1024;
}

/** A worktree folder all of whose sessions are archived. */
export interface ArchivedWorktree {
  path: string;
  /** The titles of the sessions that worked in it. */
  sessions: string[];
}

export interface ArchivedWorktrees {
  /** Those that can go without losing anything git tracks, the largest first. `bytes` is null when it could not be measured. */
  removable: (ArchivedWorktree & { bytes: number | null })[];
  /** What the removable ones take up together. */
  bytes: number;
  kept: (ArchivedWorktree & { reason: string })[];
}

/** What a session has open, which archiving it does not end. */
export type InUse = (session: Session) => string | null;

/** The folder directly under `root` that `cwd` is or lies in, or null when its real path is elsewhere. */
export function worktreeUnder(root: string, cwd: string): string | null {
  const real = realPath(root);
  const inside = relative(real, realPath(cwd));
  const name = inside.split(sep)[0];
  return !name || name === ".." || name === ASIDE || isAbsolute(inside) ? null : join(real, name);
}

/** The worktree folders under `root`, each with those of `sessions` that work in it. */
function byFolder(root: string, sessions: Session[]): Map<string, Session[]> {
  const folders = new Map<string, Session[]>();
  for (const session of sessions) {
    const folder = worktreeUnder(root, session.cwd);
    if (folder) folders.set(folder, [...(folders.get(folder) ?? []), session]);
  }
  return folders;
}

/** The worktree folders that are there and whose sessions are all archived. */
function archivedFolders(root: string, sessions: Session[]): [string, Session[]][] {
  return [...byFolder(root, sessions)].filter(([path, users]) => existsSync(path) && users.every((session) => session.archivedAt !== null));
}

/** Why a folder must stay for the sake of a session in it, or null when all of them are archived and at rest. */
function usedBy(root: string, sessions: Session[], inUse: InUse): string | null {
  for (const session of sessions) {
    if (session.archivedAt === null) return `"${session.title}" works in it`;
    const open = inUse(session);
    if (open) return open;
    // A link into a folder that is gone no longer says which folder that was, so it could not be given back.
    if (![root, realPath(root)].some((place) => session.cwd.startsWith(`${place}${sep}`))) return `"${session.title}" works in it through a link`;
  }
  return null;
}

/**
 * Lists the worktree folders of archived sessions: which could go now, with what they take up, and which have to stay and
 * why. It only reads. It goes through every file, which can take minutes, so nothing but the user's own request calls it.
 */
export async function listArchivedWorktrees(root: string, sessions: Session[], inUse: InUse): Promise<ArchivedWorktrees> {
  const list: ArchivedWorktrees = { removable: [], bytes: 0, kept: [] };
  for (const [path, users] of archivedFolders(root, sessions)) {
    const folder = { path, sessions: users.map((session) => session.title) };
    const used = usedBy(root, users, inUse);
    const looked = used ? { kept: used } : await lookAtWorktree(path);
    if ("kept" in looked) list.kept.push({ ...folder, reason: looked.kept });
    else list.removable.push({ ...folder, bytes: await folderSize(path) });
  }
  list.removable.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
  list.bytes = list.removable.reduce((sum, { bytes }) => sum + (bytes ?? 0), 0);
  return list;
}

/** What became of a folder that was to be removed: why it stayed, or null when it is gone. */
export interface Removal {
  path: string;
  reason: string | null;
}

/**
 * The worktree folders KerfL made for sub-sessions, from when their sessions are archived until they come back. A folder
 * goes when nothing git tracks is lost by it, and is made again at the same path before an agent starts in it. What it takes
 * to make it again is saved before the folder goes, so a restart at any point loses nothing.
 *
 * Folders are removed one after the other, by other programs, so that neither the engine nor the disk is held up. What
 * is done to one folder waits for what is under way there, and for nothing else.
 */
export class Worktrees {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly busy = new Map<string, Promise<unknown>>();

  /** `changed` is called with a folder that went or came back. */
  constructor(
    private readonly root: string,
    private readonly store: Store,
    private readonly inUse: InUse,
    private readonly changed: (folder: string) => void,
  ) {}

  /** The worktree folder `cwd` is or lies in, whether it is there or not; null when KerfL made none for it. */
  folderOf(cwd: string): string | null {
    return worktreeUnder(this.root, cwd);
  }

  /** What is known of the worktree `cwd` is in when KerfL removed it and has not made it again, else null. */
  removed(cwd: string): RemovedWorktree | null {
    const folder = this.folderOf(cwd);
    const row = folder && this.store.getWorktree(folder);
    // One that is being made again counts as removed until all of it is there.
    if (!row || (row.state !== "returning" && this.isThere(row.path))) return null;
    return row.removed;
  }

  /** Whether the folder of `cwd` is being removed or made again right now. */
  isBusy(cwd: string): boolean {
    const folder = this.folderOf(cwd);
    return folder !== null && this.busy.has(folder);
  }

  /** Resolves once nothing is being done to the folder of `cwd`. */
  async settled(cwd: string): Promise<void> {
    const folder = this.folderOf(cwd);
    while (folder && this.busy.has(folder)) await this.busy.get(folder)!.catch(() => {});
  }

  /**
   * Removes the worktree folders that `cwds` are in, in the background. Which ones is saved before this returns, so a
   * restart does not leave them behind. The promise tells what became of each.
   */
  remove(cwds: string[]): Promise<Removal[]> {
    const folders = [...new Set(cwds.map((cwd) => this.folderOf(cwd)))].filter((folder) => folder !== null && this.isThere(folder)) as string[];
    for (const path of folders) {
      // One that is just going or coming back keeps what it is made from; a returning one goes once it is there.
      const state = this.store.getWorktree(path)?.state;
      if (state !== "leaving" && state !== "returning") this.store.saveWorktree(path, "leaving", null);
    }
    return Promise.all(folders.map((path) => this.enqueue(path)));
  }

  /** Removes what `list` calls removable. For the user to ask for: nothing else calls it. */
  sweep(): Promise<Removal[]> {
    return this.remove(archivedFolders(this.root, this.store.listSessions()).map(([path]) => path));
  }

  list(): Promise<ArchivedWorktrees> {
    return listArchivedWorktrees(this.root, this.store.listSessions(), this.inUse);
  }

  /** Goes on with removals that KerfL's last stop cut off. Folders of which none had begun are not looked at. */
  resume(): void {
    for (const { path, state, removed } of this.store.listWorktrees()) {
      const there = this.isThere(path);
      if (state === "leaving" ? there || removed : state === "removed" && !there && existsSync(this.aside(path))) void this.enqueue(path);
      // It was deleted, or made again, by someone else.
      else if (state === "leaving" || (state === "removed" && there)) this.store.forgetWorktree(path);
    }
  }

  /**
   * Makes the worktree that `cwd` is in again if KerfL removed it, once a removal under way there is over. Returns whether
   * it did.
   * @throws {Error} saying why the folder cannot be made; it is tried again the next time.
   */
  async giveBack(cwd: string): Promise<boolean> {
    const folder = this.folderOf(cwd);
    if (!folder || (!this.busy.has(folder) && !this.removed(cwd))) return false;
    return this.alone(folder, async () => {
      const removed = this.removed(cwd);
      if (!removed) return false;
      const aside = this.aside(folder);
      // A folder that KerfL was making when it was stopped may lack files, and no agent has been in it.
      if (this.store.getWorktree(folder)!.state === "returning") await deleteHalfMade(removed.repo, folder);
      if (existsSync(aside) && !(await deleteAside(removed.repo, aside, true))) throw new Error(`its files are still in ${aside}`);
      if (existsSync(folder) && readdirSync(folder).length > 0) throw new Error(`something else is at ${folder} now`);
      this.store.saveWorktree(folder, "returning", removed);
      try {
        await remakeWorktree(folder, removed);
      } catch (error) {
        this.store.saveWorktree(folder, "removed", removed);
        throw error;
      }
      // A session can work in a folder inside it that git ignored, and which is therefore not there again.
      for (const { cwd: place } of this.sessionsIn(folder)) if (!existsSync(place)) mkdirSync(place, { recursive: true });
      this.store.forgetWorktree(folder);
      this.changed(folder);
      return true;
    });
  }

  /**
   * Drops what is kept to make a removed folder again, for when its last session was deleted, and deletes the branch KerfL
   * made for it if git counts that as merged. Returns the branch when it stays, else null. `wasRemoved` is false when the
   * folder is still there.
   */
  forget(folder: string): Promise<{ wasRemoved: boolean; keptBranch: string | null }> {
    return this.alone(folder, async () => {
      const removed = this.removed(folder);
      this.store.forgetWorktree(folder);
      if (!removed) return { wasRemoved: false, keptBranch: null };
      const branch = worktreeBranch(folder);
      await git(removed.repo, ["branch", "-d", branch]);
      const stays = (await git(removed.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
      return { wasRemoved: true, keptBranch: stays ? branch : null };
    });
  }

  sessionsIn(folder: string): Session[] {
    return this.store.listSessions().filter((session) => this.folderOf(session.cwd) === folder);
  }

  /** Whether the worktree itself is at `path`, and not only something a program left running wrote there since. */
  private isThere(path: string): boolean {
    return existsSync(join(path, ".git"));
  }

  private aside(path: string): string {
    return join(this.root, ASIDE, basename(path));
  }

  /** Runs `act` once nothing else is being done to `folder`. */
  private async alone<T>(folder: string, act: () => Promise<T>): Promise<T> {
    const before = this.busy.get(folder) ?? Promise.resolve();
    const now = before.catch(() => {}).then(act);
    this.busy.set(folder, now);
    try {
      return await now;
    } finally {
      if (this.busy.get(folder) === now) this.busy.delete(folder);
    }
  }

  private enqueue(path: string): Promise<Removal> {
    const taken = this.queue.then(() =>
      this.alone(path, async () => ({ path, reason: await this.take(path) })).catch((error) => {
        console.error(`Could not remove the worktree ${path}:`, error);
        return { path, reason: error instanceof Error ? error.message : String(error) };
      }),
    );
    this.queue = taken;
    return taken;
  }

  /** Removes one folder that is to go, or goes on with that. Returns why it stays, or null when it is gone. */
  private async take(path: string): Promise<string | null> {
    const row = this.store.getWorktree(path);
    if (row?.state === "returning") return "it was only half made again when KerfL stopped";
    if (row?.removed && !this.isThere(path)) return this.deleteMoved(path, row.removed, true);
    if (row?.state === "removed") return null;

    const stays = (reason: string) => {
      this.store.forgetWorktree(path);
      return reason;
    };
    const sessions = this.sessionsIn(path);
    const used = sessions.length === 0 ? "its sessions were deleted" : usedBy(this.root, sessions, this.inUse);
    if (used) return stays(used);
    const looked = await lookAtWorktree(path).catch((error) => ({ kept: error instanceof Error ? error.message : String(error) }));
    if ("kept" in looked) return stays(looked.kept);
    const aside = this.aside(path);
    if (existsSync(aside) && !(await deleteAside(looked.found.repo, aside, true))) return stays(`${aside} is in the way`);
    const start = await branchStart(path);
    const found: RemovedWorktree = { ...looked.found, base: start && { name: start.name, commit: start.commit } };
    // Looking takes a while in a large folder, and a session may have come back meanwhile. From here on it waits.
    const since = usedBy(this.root, this.sessionsIn(path), this.inUse);
    if (since) return stays(since);

    this.store.saveWorktree(path, "leaving", found);
    stopEarlyIn(path);
    mkdirSync(join(this.root, ASIDE), { recursive: true });
    // In one step, so that nobody ever finds half a folder at its place while the rest is being deleted.
    const moved = await git(found.repo, ["worktree", "move", path, aside]);
    if (!moved.ok) return stays(`git did not remove it: ${moved.err.split("\n").at(-1)}`);
    return this.deleteMoved(path, found, false);
  }

  private async deleteMoved(path: string, removed: RemovedWorktree, begun: boolean): Promise<string | null> {
    const aside = this.aside(path);
    this.store.saveWorktree(path, "removed", removed);
    this.changed(path);
    if (existsSync(aside) && !(await deleteAside(removed.repo, aside, begun))) {
      // Something was written in it after KerfL looked.
      const back = await git(removed.repo, ["worktree", "move", aside, path]);
      if (!back.ok) return `its files are in ${aside}, because git could not move them back: ${back.err.split("\n").at(-1)}`;
      this.store.forgetWorktree(path);
      this.changed(path);
      return "it has uncommitted or untracked files";
    }
    await deleteMergedBranch(removed.repo, worktreeBranch(path));
    return null;
  }
}
