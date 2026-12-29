import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { stopEarlyIn } from "./early.ts";
import { branchStart, git, mainFolderBranch, removedTip, type RemovedWorktree } from "./git.ts";
import { APART, filesToPutAside, putAside, putBack, sameFiles, type IgnoredFile } from "./ignored-files.ts";
import { realPath } from "./real-paths.ts";
import type { Store } from "./store.ts";
import type { Session } from "./types.ts";

/** Where a worktree lies while its files are deleted, inside the folder KerfL makes worktrees in. */
const ASIDE = ".removed";

/** Where the ignored files are that were put aside, beside the folder KerfL makes worktrees in: a folder for each worktree. */
const KEPT_FILES = "kept-files";

/** How many files the agent and the user are told of by name. */
const FILES_NAMED = 10;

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
  "KerfL removed this session's worktree folder when it was archived. Its work is safe, and the folder comes back when you unarchive the session or send it a message.";

/** How what the agent is told begins, with its next message after its folder was made again. */
export const FOLDER_IS_BACK =
  "[From KerfL: your worktree folder was removed while this session was archived and has been made again, at the same path and with everything that was committed.";

/** What is kept of a worktree whose folder is gone: beside its commit, the ignored files put aside and the worktrees that were in it. */
export interface LeftWorktree extends RemovedWorktree {
  files: IgnoredFile[];
  /** Worktrees of other repositories, or of the same one, each by its path in the folder. */
  inner: (RemovedWorktree & { path: string })[];
}

/** What to say of a folder that was made again, beyond that it is there. */
function returnWords(left: LeftWorktree, apart: string[], missing: string[]): string {
  const files = left.files.flatMap(({ kind, path }) => (kind === "folder" ? [] : [path]));
  const named = files.slice(0, FILES_NAMED).join(", ") + (files.length > FILES_NAMED ? ` and ${files.length - FILES_NAMED} more` : "");
  return [
    files.length > 0 ? `The ignored files that no tool can make again were put back: ${named}.` : "",
    apart.length > 0 ? `The repository has something else now in the place of ${apart.join(", ")}, so the earlier version is in ${APART}/.` : "",
    ...missing,
    "Installed packages, build output and caches are not in it any more: install or build again what is needed.",
  ].filter(Boolean).join(" ");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
 * The repositories and worktrees inside the folder at `path`, whatever repository they belong to and however deep they are,
 * by the folder each is in. Null when some of it cannot be read. `find` reads names only, so a large package tree takes seconds.
 */
async function repositoriesIn(path: string): Promise<string[] | null> {
  const find = Bun.spawn(["/usr/bin/find", path, "-mindepth", "2", "(", "-name", ".git", "-o", "-name", "HEAD", ")", "-prune", "-print0"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const found = (await new Response(find.stdout).text()).split("\0").filter(Boolean);
  if ((await find.exited) !== 0) return null;
  // One without a working folder has no `.git`, and is known by what lies beside its HEAD.
  return found.filter((file) => basename(file) === ".git" || ["objects", "refs"].every((name) => existsSync(join(dirname(file), name)))).map((file) => dirname(file));
}

/**
 * Looks whether the worktree at `path` can go without losing work. That takes a folder with no uncommitted or untracked
 * file, a commit that a branch holds, no repository in it that is not just as safe, and no more ignored files than KerfL
 * puts aside. It writes nothing, not even git's index. Returns why the folder has to stay, or what it takes to make it
 * again, without the start of its branch.
 */
export async function lookAtWorktree(path: string): Promise<{ kept: string } | { found: LeftWorktree }> {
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
  if (existsSync(join(own, "modules"))) return { kept: "it has submodules, and git does not remove a worktree with those" };

  const entries = worktrees.out.split("\n\n").map((entry) => entry.split("\n"));
  const entry = entries.find(([first]) => first === `worktree ${realPath(path)}`);
  if (entry?.some((line) => /^locked\b/.test(line))) return { kept: "it is locked in git" };
  const overlooked = await overlookedFile(path);
  if (overlooked) return { kept: `git was told to overlook changes in ${overlooked}` };

  const branch = ref.ok && ref.out.startsWith("refs/heads/") ? ref.out.slice("refs/heads/".length) : null;
  if (branch === null) {
    const holders = await git(repo, ["for-each-ref", "--count=1", "--format=%(refname)", `--contains=${head.out}`, "refs/heads"]);
    if (!holders.ok || !holders.out) return { kept: `no branch has its commit ${head.out.slice(0, 8)}` };
  }

  const inside = await repositoriesIn(path);
  if (!inside) return { kept: "some of it cannot be read" };
  const inner: LeftWorktree["inner"] = [];
  for (const place of inside) {
    const looked = await lookAtWorktree(place);
    const at = relative(path, place);
    // One whose repository is in here too would go with it. In doubt the folder stays, as with anything there to put aside.
    const isSafe = "found" in looked && !`${looked.found.repo}${sep}`.startsWith(`${realPath(path)}${sep}`) && looked.found.files.length + looked.found.inner.length === 0;
    if (!isSafe) return { kept: `another repository or worktree is inside it, at ${at}` };
    inner.push({ repo: looked.found.repo, branch: looked.found.branch, head: looked.found.head, base: null, path: at });
  }
  const ignored = await filesToPutAside(path, inner.map((worktree) => worktree.path));
  if ("kept" in ignored) return ignored;
  return { found: { repo, branch, head: head.out, base: null, files: ignored.files, inner } };
}

/** Deletes the worktree of `path` that was moved to `aside`, with all in it, and git's record of it and of those in it. */
async function deleteAside(path: string, aside: string, { repo, inner }: Pick<LeftWorktree, "repo" | "inner">): Promise<void> {
  const run = (...cmd: string[]) => Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  if ((await run("/bin/rm", "-rf", aside)) !== 0 && existsSync(aside)) {
    // Some tools take the write permission off the folders of what they install, and nothing in those can be deleted.
    await run("/usr/bin/find", aside, "-type", "d", "!", "-perm", "-u+w", "-exec", "/bin/chmod", "u+w", "{}", "+");
    if ((await run("/bin/rm", "-rf", aside)) !== 0) console.error(`Could not delete all of ${aside}.`);
  }
  await git(repo, ["worktree", "remove", "--force", aside]);
  for (const { repo: other, path: inside } of inner) {
    const place = join(path, inside);
    if (!existsSync(place)) await git(other, ["worktree", "remove", "--force", place]);
  }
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

/**
 * Sees to it that nothing is at `path`. An empty folder there goes.
 * @throws {Error} when something else is there.
 */
function freePlace(path: string): void {
  try {
    // Finder leaves one in a folder that someone emptied, and does not show it.
    rmSync(join(path, ".DS_Store"), { force: true });
    rmdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`something else is at ${path} now`);
  }
}

/**
 * Moves a worktree to `to`. Git would move it into a folder that is there, such as one a program left running made again,
 * and call that a success.
 * @throws {Error} saying why it cannot be moved. It is still at `from` then.
 */
async function moveWorktree(repo: string, from: string, to: string): Promise<void> {
  freePlace(to);
  const moved = await git(repo, ["worktree", "move", from, to]);
  if (!moved.ok) throw new Error(`git could not move it to ${to}: ${moved.err.split("\n").at(-1)}`);
  if (existsSync(join(to, ".git"))) return;
  // The folder was made between the two.
  const inside = join(to, basename(from));
  const back = await git(repo, ["worktree", "move", inside, from]);
  throw new Error(`something else is at ${to} now${back.ok ? "" : `, and git moved it to ${inside}`}`);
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
  /** Those that can go without losing work, the largest first. `bytes` is null when it could not be measured. */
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
    const aside = join(root, ASIDE, basename(path));
    const isAside = !existsSync(join(path, ".git")) && existsSync(join(aside, ".git"));
    const kept = used ?? (isAside ? `its files are in ${aside}, because something else is at its place` : null);
    const looked = kept ? { kept } : await lookAtWorktree(path);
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
 * goes when no work is lost by it, and is made again at the same path before an agent starts in it. What it takes to make it
 * again is saved before the folder goes, ignored files that no tool can make again included, so a restart at any point loses
 * nothing.
 *
 * Folders are removed one after the other, by other programs, so that neither the engine nor the disk is held up. What
 * is done to one folder waits for what is under way there, and for nothing else.
 */
export class Worktrees {
  /** Where the ignored files of removed worktrees are, a folder for each. Only the user can read what is in there. */
  private readonly keptFiles: string;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly busy = new Map<string, Promise<unknown>>();

  /** `changed` is called with a folder that went or came back. */
  constructor(
    private readonly root: string,
    private readonly store: Store,
    private readonly inUse: InUse,
    private readonly changed: (folder: string) => void,
  ) {
    this.keptFiles = join(dirname(root), KEPT_FILES);
  }

  /** The worktree folder `cwd` is or lies in, whether it is there or not; null when KerfL made none for it. */
  folderOf(cwd: string): string | null {
    return worktreeUnder(this.root, cwd);
  }

  /** What is known of the worktree `cwd` is in when KerfL removed it and it is not there again, else null. */
  removed(cwd: string): LeftWorktree | null {
    const folder = this.folderOf(cwd);
    const row = folder === null ? null : this.store.getWorktree(folder);
    if (!row?.removed || this.isThere(row.path)) return null;
    return { ...row.removed, inside: relative(row.path, realPath(cwd)) };
  }

  /**
   * Whether nothing is being done to the folder of `cwd` and `giveBack` has nothing to do there. So it is for a folder that
   * is not KerfL's, or that someone else deleted.
   */
  isReady(cwd: string): boolean {
    const folder = this.folderOf(cwd);
    if (!folder) return true;
    const row = this.store.getWorktree(folder);
    return !this.busy.has(folder) && (!row || (row.state === "leaving" && this.isThere(folder)));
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
    const isToGo = (folder: string) => this.isThere(folder) || this.busy.has(folder) || this.store.getWorktree(folder)?.state === "leaving";
    const folders = [...new Set(cwds.map((cwd) => this.folderOf(cwd)))].filter((folder) => folder !== null && isToGo(folder)) as string[];
    // One that is on its way out, or whose files are not back in it yet, keeps what is known of it.
    for (const path of folders) if (this.isThere(path) && !this.store.getWorktree(path)) this.store.saveWorktree(path, "leaving", null);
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
      if (state === "leaving" ? there || removed : existsSync(this.aside(path))) void this.enqueue(path);
      // It was deleted by someone else, or made again, with nothing to put back in it.
      else if (state === "leaving" || (there && removed!.files.length === 0)) this.store.forgetWorktree(path);
    }
    // Copies of files that are in their folder, from a stop just before the copies were to go.
    for (const name of existsSync(this.keptFiles) ? readdirSync(this.keptFiles) : []) {
      const path = join(realPath(this.root), name);
      if (this.isThere(path) && !this.store.getWorktree(path)) void this.dropFiles(path);
    }
  }

  /**
   * Makes the worktree that `cwd` is in again if KerfL removed it, once a removal under way there is over. One that someone
   * else made again gets the files that were put aside. The agents of the sessions in it hear of it with their next message.
   * Returns what to tell the user of it, or null when there was nothing to do.
   * @throws {Error} saying why the folder cannot be made; it is tried again the next time.
   */
  async giveBack(cwd: string): Promise<string | null> {
    const folder = this.folderOf(cwd);
    if (!folder || this.isReady(cwd)) return null;
    return this.alone(folder, async () => {
      const row = this.store.getWorktree(folder);
      if (!row?.removed || (row.state === "leaving" && this.isThere(folder)) || (await this.movedBack(folder))) return null;
      return this.isThere(folder) ? this.fillIn(folder, row.removed) : this.make(folder, row.removed);
    });
  }

  /**
   * Drops what is kept to make a removed folder again, for when its last session was deleted: the files that were put aside,
   * and the branch KerfL made for it if git counts that as merged. Returns the branch when it stays, else null. `at` is
   * where the folder is when it was not removed, else null.
   */
  forget(folder: string): Promise<{ at: string | null; keptBranch: string | null }> {
    return this.alone(folder, async () => {
      const isStuck = await this.movedBack(folder).then(() => false, () => true);
      const row = this.store.getWorktree(folder);
      const left = this.removed(folder);
      if (row?.state === "removed") await deleteAside(folder, this.aside(folder), row.removed!);
      await this.dropFiles(folder);
      this.store.forgetWorktree(folder);
      if (!left || isStuck) return { at: left ? this.aside(folder) : folder, keptBranch: null };
      const branch = worktreeBranch(folder);
      await git(left.repo, ["branch", "-d", branch]);
      const stays = (await git(left.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
      return { at: null, keptBranch: stays ? branch : null };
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

  /** Where the copies of a worktree's ignored files are. */
  private copiesOf(path: string): string {
    return join(this.keptFiles, basename(path));
  }

  private dropFiles(path: string): Promise<void> {
    const copies = this.copiesOf(path);
    return rm(copies, { recursive: true, force: true }).catch((error) => console.error(`Could not delete ${copies}:`, error));
  }

  /**
   * Moves a folder back to its place that was moved aside and of which nothing was deleted yet. Returns whether there was one.
   * @throws {Error} saying where its files are, when it cannot be moved. KerfL has not looked at them since they were moved
   * aside, so there may be more than what is known of them.
   */
  private async movedBack(path: string): Promise<boolean> {
    const row = this.store.getWorktree(path);
    const aside = this.aside(path);
    if (row?.state !== "leaving" || !row.removed || !existsSync(aside)) return false;
    await moveWorktree(row.removed.repo, aside, path).catch((error) => {
      throw new Error(`its files are in ${aside} and cannot be moved back: ${errorText(error)}`);
    });
    this.store.forgetWorktree(path);
    await this.dropFiles(path);
    this.changed(path);
    return true;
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
        return { path, reason: errorText(error) };
      }),
    );
    this.queue = taken;
    return taken;
  }

  /** Makes a removed folder again. It is made where nobody finds it and comes to its place whole, in one step. */
  private async make(path: string, left: LeftWorktree): Promise<string> {
    const aside = this.aside(path);
    // What a cut-off deletion, or a cut-off return, left there.
    if (existsSync(aside)) await deleteAside(path, aside, left);
    if (existsSync(aside)) throw new Error(`KerfL cannot delete ${aside}, which is in the way`);
    freePlace(path);
    mkdirSync(join(this.root, ASIDE), { recursive: true });
    await remakeWorktree(aside, left);
    let apart: string[];
    try {
      const copies = this.copiesOf(path);
      apart = await putBack(copies, aside, left.files, true).catch((error) => {
        throw new Error(`its ignored files, which are safe in ${copies}, could not be put back: ${errorText(error)}`);
      });
      await moveWorktree(left.repo, aside, path);
    } catch (error) {
      await deleteAside(path, aside, left);
      throw error;
    }
    return this.isBack(path, left, apart, "KerfL made this session's worktree folder again, which it had removed when the session was archived.");
  }

  /** Puts back the ignored files of a folder that someone else made again, where they are not in it. */
  private async fillIn(path: string, left: LeftWorktree): Promise<string | null> {
    if (left.files.length === 0) {
      this.store.forgetWorktree(path);
      return null;
    }
    const apart = await putBack(this.copiesOf(path), path, left.files, false);
    return this.isBack(path, left, apart, "This session's worktree folder, which KerfL removed when the session was archived, was there again.");
  }

  /** Finishes the return of a folder that is in its place. Returns what to tell the user, which begins with `what`. */
  private async isBack(path: string, left: LeftWorktree, apart: string[], what: string): Promise<string> {
    const missing: string[] = [];
    for (const { path: inside, ...worktree } of left.inner) {
      const place = join(path, inside);
      const why = existsSync(join(place, ".git")) ? null : await remakeWorktree(place, worktree).then(() => null, errorText);
      if (why) missing.push(`The worktree that was at ${inside}, of ${worktree.repo}, could not be made again: ${why}.`);
    }
    const sessions = this.sessionsIn(path);
    // A session can work in a folder inside it that git ignored, and which is therefore not there again.
    for (const { cwd } of sessions) if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
    const words = returnWords(left, apart, missing);
    // Saved, since the next message can be long after a restart.
    for (const { id, vendor } of sessions) if (this.store.getCursor(id, vendor).nativeSessionId) this.store.saveFolderNews(id, `${FOLDER_IS_BACK} ${words}]`);
    this.store.forgetWorktree(path);
    await this.dropFiles(path);
    this.changed(path);
    return `${what} ${words}`;
  }

  /** Removes one folder that is to go, or goes on with that. Returns why it stays, or null when it is gone. */
  private async take(path: string): Promise<string | null> {
    const row = this.store.getWorktree(path);
    const aside = this.aside(path);
    if (row?.state === "removed") {
      if (existsSync(aside)) await deleteAside(path, aside, row.removed!);
      if (!this.isThere(path)) {
        await deleteMergedBranch(row.removed!.repo, worktreeBranch(path));
        return null;
      }
      await this.fillIn(path, row.removed!);
    }
    if (row?.state === "leaving" && row.removed && !this.isThere(path)) return this.finish(path, row.removed);
    if (!this.isThere(path)) return null;

    const stays = async (reason: string) => {
      this.store.forgetWorktree(path);
      await this.dropFiles(path);
      return reason;
    };
    const isUsed = () => {
      const sessions = this.sessionsIn(path);
      return sessions.length === 0 ? "its sessions were deleted" : usedBy(this.root, sessions, this.inUse);
    };
    const used = isUsed();
    if (used) return stays(used);
    const looked = await lookAtWorktree(path).catch((error) => ({ kept: errorText(error) }));
    if ("kept" in looked) return stays(looked.kept);
    if (existsSync(aside)) return stays(`${aside} is in the way`);
    const start = await branchStart(path);
    const left: LeftWorktree = { ...looked.found, base: start && { name: start.name, commit: start.commit } };
    const failed = await putAside(path, this.copiesOf(path), left.files).then(() => null, errorText);
    if (failed) return stays(`KerfL could not put its ignored files aside: ${failed}`);
    // Looking takes a while in a large folder, and a session may have come back meanwhile. From here on it waits.
    const since = isUsed();
    if (since) return stays(since);

    this.store.saveWorktree(path, "leaving", left);
    stopEarlyIn(path);
    mkdirSync(join(this.root, ASIDE), { recursive: true });
    // In one step, so that nobody ever finds half a folder at its place while the rest is being deleted.
    const stuck = await moveWorktree(left.repo, path, aside).then(() => null, errorText);
    if (stuck) return stays(stuck);
    return this.finish(path, left);
  }

  /**
   * Deletes a worktree that was moved aside. KerfL looks at it once more first, where nobody finds it any more, and moves it
   * back when something was written in it since it was looked at.
   */
  private async finish(path: string, left: LeftWorktree): Promise<string | null> {
    const aside = this.aside(path);
    this.changed(path);
    if (existsSync(aside)) {
      const looked = await lookAtWorktree(aside).catch((error) => ({ kept: errorText(error) }));
      const isSame = "found" in looked && looked.found.head === left.head && looked.found.inner.length === left.inner.length && sameFiles(left.files, looked.found.files);
      if (!isSame) {
        const reason = "kept" in looked ? looked.kept : "something was written in it while KerfL looked at it";
        return await this.movedBack(path).then(() => reason, errorText);
      }
    }
    // From here on nothing in there is needed any more, so a deletion that is cut off just goes on.
    this.store.saveWorktree(path, "removed", left);
    await deleteAside(path, aside, left);
    await deleteMergedBranch(left.repo, worktreeBranch(path));
    return null;
  }
}
