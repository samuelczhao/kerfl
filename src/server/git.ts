import { existsSync, lstatSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Finds the git to start. On a Mac `/usr/bin/git` only looks up the developer tools' own git and starts that, which
 * takes longer than most reads do.
 */
async function findGit(): Promise<string> {
  if (Bun.which("git") !== "/usr/bin/git" || !existsSync("/usr/bin/xcrun")) return "git";
  const lookup = Bun.spawn(["/usr/bin/xcrun", "--find", "git"], { stdout: "pipe", stderr: "ignore" });
  const path = (await new Response(lookup.stdout).text()).trim();
  return (await lookup.exited) === 0 && path ? path : "git";
}

let foundGit: Promise<string> | undefined;

/** Runs git in `cwd`. What it printed comes without the space around it. */
export async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const found = await (foundGit ??= findGit().catch(() => "git"));
  const proc = Bun.spawn([existsSync(found) ? found : "git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { ok: (await proc.exited) === 0, out: out.trim(), err: err.trim() };
}

/**
 * Snapshots the tracked files of a working folder under `refs/kerfl/<name>` without touching the
 * folder, the index or the stash list. Untracked files are not included. Returns the ref, or null when
 * the folder is not a git repository with at least one commit.
 */
export async function checkpointWorkingFolder(cwd: string, name: string): Promise<string | null> {
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok) return null;
  const stash = await git(cwd, ["stash", "create", `kerfl ${name}`]);
  const commit = stash.ok && stash.out ? stash.out : head.out;
  const ref = `refs/kerfl/${name}`;
  const saved = await git(cwd, ["update-ref", ref, commit]);
  return saved.ok ? ref : null;
}

/**
 * Creates a git worktree at `path` on a new branch cut from `start`, a full ref or a commit, or without it from the
 * current commit of the repository at `cwd`. It is cut by the name of the branch where there is one, which git then keeps
 * in the new branch's reflog, where `branchBase` reads it.
 * @throws {Error} when `cwd` is not a git repository with a commit, or git refuses the worktree.
 */
export async function addWorktree(cwd: string, path: string, branch: string, start?: string): Promise<void> {
  const from = start ? { ok: true, out: start } : await git(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
  const added = await git(cwd, ["worktree", "add", "--no-track", "-b", branch, path, from.ok ? from.out : "HEAD"]);
  if (!added.ok) throw new Error(`Could not create a worktree: ${added.err.split("\n").at(-1) || "git failed"}`);
}

/**
 * Whether git counts `tip` as merged, by the rule `git branch -d` follows: into the branch's upstream when it has
 * one, else into what the repository's main working folder is on. `tip` is a full branch ref or a commit.
 */
async function isMerged(repo: string, tip: string): Promise<boolean> {
  const upstream = tip.startsWith("refs/heads/") ? (await git(repo, ["for-each-ref", "--format=%(upstream)", tip])).out : "";
  const known = upstream !== "" && (await git(repo, ["rev-parse", "--verify", "--quiet", `${upstream}^{commit}`])).ok;
  return (await git(repo, ["merge-base", "--is-ancestor", tip, known ? upstream : "HEAD"])).ok;
}

/**
 * Removes the worktree at `path`, then the `branch` that was made for it, when no work is lost by it: the worktree
 * has no uncommitted or untracked file and no other worktree inside it, and both `branch` and what is checked out
 * there are merged. Files git ignores go with the folder. A branch git still will not delete stays.
 * Returns why the folder was kept, or null when it is gone.
 */
export async function removeWorktree(path: string, branch: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  const [changes, common, worktrees] = await Promise.all([
    git(path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]),
    git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(path, ["worktree", "list", "--porcelain"]),
  ]);
  if (!changes.ok || !common.ok || !worktrees.ok) return "git cannot read it";
  if (changes.out) return "it has uncommitted or untracked files";
  if (worktrees.out.split("\n").some((line) => line.startsWith(`worktree ${path}/`))) return "another worktree is inside it";

  const repo = common.out;
  const made = `refs/heads/${branch}`;
  const checkedOut = await git(path, ["symbolic-ref", "--quiet", "HEAD"]);
  const tips = new Set([checkedOut.ok ? checkedOut.out : (await git(path, ["rev-parse", "HEAD"])).out]);
  if ((await git(repo, ["rev-parse", "--verify", "--quiet", made])).ok) tips.add(made);
  for (const tip of tips) {
    if (await isMerged(repo, tip)) continue;
    return tip.startsWith("refs/heads/") ? `its branch ${tip.slice("refs/heads/".length)} is not merged` : `its commit ${tip.slice(0, 8)} is not merged`;
  }

  const removed = await git(repo, ["worktree", "remove", path]);
  if (!removed.ok) return existsSync(path) ? `git did not remove it: ${removed.err.split("\n").at(-1)}` : null;
  await git(repo, ["branch", "-d", branch]);
  return null;
}

/** What a branch is measured against, and where its own work starts. */
export interface BranchBase {
  /** The branch it left, such as main. */
  name: string;
  /** The commit its own work starts from. */
  commit: string;
  /** How many commits it has since `commit`. */
  commits: number;
  /** How many of those the branch it left does not have; zero once all are merged. */
  ahead: number;
}

export interface FolderStatus {
  branch: string | null;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  /** Null on the default branch, with no branch checked out, and when there is nothing to measure the branch against. */
  base: BranchBase | null;
  /** Set when KerfL removed the folder, so that all of this is read from the repository it was a worktree of. */
  removed?: true;
}

/** What is left to read of a worktree whose folder KerfL removed, and what it takes to make it again. */
export interface RemovedWorktree {
  /** The repository's own folder, which worktrees share. */
  repo: string;
  /** The branch that was checked out, or null when there was none. */
  branch: string | null;
  /** The commit that was checked out. */
  head: string;
  /** Where the work of the branch started, for when the branch is gone too. */
  base: { name: string; commit: string } | null;
  /** The folder that is asked about, relative to the worktree; empty for the worktree itself. */
  inside?: string;
}

/** What is checked out in a working folder. */
interface Checkout {
  cwd: string;
  head: string;
  /** Null when no branch is checked out. */
  branch: string | null;
  /** The repository's own folder, which worktrees share. */
  gitFolder: string;
  /** Whether git's settings say how renames are counted, so that a diff which always looks for them can count otherwise. */
  countsRenamesItsWay: boolean;
  /** Two readings with the same mark have the same tracked changes against any commit. Null when git cannot tell that cheaply. */
  mark: string | null;
  /** Set for a worktree KerfL removed. `cwd` is then the repository's own folder, which has no files checked out. */
  removed?: RemovedWorktree;
}

/** What tells one state of a file from another, without reading it. */
function fileStamp(path: string): string {
  try {
    const { ino, mode, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    return [ino, mode, size, mtimeNs, ctimeNs].join(" ");
  } catch {
    return "none";
  }
}

/**
 * Reads what is checked out in a folder, or null when it is not a git repository with a commit. It asks git only what
 * git answers without opening a stored commit or file, which in a large repository takes most of the time.
 *
 * The mark is made of all that a diff between a commit and the folder depends on: the commit, the index, the files that
 * no longer match the index, and git's settings and attributes. It has to be read before the diff it is kept with, so
 * that a change in between makes the next mark differ.
 */
async function readCheckout(cwd: string): Promise<Checkout | null> {
  const [where, edited, settings] = await Promise.all([
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-path", "index", "HEAD", "--abbrev-ref", "HEAD", "--show-toplevel"]),
    git(cwd, ["diff-files", "-z"]),
    git(cwd, ["config", "--list", "-z"]),
  ]);
  const [gitFolder = "", index = "", head = "", branch = "", top = ""] = where.out.split("\n");
  if (!/^[0-9a-f]{40,64}$/.test(head)) return null;

  // Each edited file is an entry such as ":100644 100644 <hash> <hash> M" and then its path.
  const entries = edited.out.split("\0");
  const files = entries.filter((_, at) => at % 2 === 1);
  const hasSubmodule = entries.some((entry, at) => at % 2 === 0 && /^:(160000|\d+ 160000)/.test(entry));
  const folders = new Set([""]);
  for (const file of files) for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1)) folders.add(file.slice(0, at));
  const attributes = [
    join(gitFolder, "info/attributes"),
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git/attributes"),
    ...[...folders].map((folder) => join(top, folder, ".gitattributes")),
  ];
  const stamps = [index, ...files.map((file) => join(top, file)), ...attributes].map(fileStamp);
  const facts = [head, edited.out, settings.out, ...stamps].join("\n");
  const mark = top && edited.ok && !hasSubmodule ? new Bun.CryptoHasher("sha256").update(facts).digest("hex") : null;
  return { cwd, head, branch: branch === "HEAD" ? null : branch, gitFolder, countsRenamesItsWay: /(^|\0)diff\.renames\b/.test(settings.out), mark };
}

/** The commit a removed worktree would be made at: where its branch is now, or the one it had when the branch is gone. */
export async function removedTip({ repo, branch, head }: RemovedWorktree): Promise<{ commit: string; ref: string | null }> {
  const ref = branch === null ? null : `refs/heads/${branch}`;
  const tip = ref && (await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]));
  return tip && tip.ok ? { commit: tip.out, ref } : { commit: head, ref: null };
}

/** Reads what was checked out in a worktree KerfL removed. */
async function readRemoved(removed: RemovedWorktree): Promise<Checkout> {
  const { repo, branch } = removed;
  return { cwd: repo, head: (await removedTip(removed)).commit, branch, gitFolder: repo, countsRenamesItsWay: false, mark: null, removed };
}

const FOLDERS_REMEMBERED = 30;
/** The answers read for the newest mark of each folder, the folder asked about last at the end. */
const remembered = new Map<string, { mark: string; answers: Map<string, unknown> }>();

/** Gives the answer `ask` gave before when the folder's mark is still the same, else asks. A null answer is not kept. */
async function unlessKnown<T>({ cwd, mark }: Checkout, question: string, ask: () => Promise<T | null>): Promise<T | null> {
  if (mark === null) return ask();
  const last = remembered.get(cwd);
  const { answers } = last?.mark === mark ? last : { answers: new Map<string, unknown>() };
  remembered.delete(cwd);
  remembered.set(cwd, { mark, answers });
  if (remembered.size > FOLDERS_REMEMBERED) remembered.delete(remembered.keys().next().value!);
  if (answers.has(question)) return answers.get(question) as T;
  const answer = await ask();
  if (answer !== null) answers.set(question, answer);
  return answer;
}

interface LineCounts {
  files: number;
  added: number;
  removed: number;
}

/** Adds up what `git diff --numstat` prints: a line for each file, with its added and removed lines first. */
function addUp(numstat: string): LineCounts {
  const rows = numstat.split("\n").filter(Boolean).map((line) => line.split("\t"));
  const sum = (column: number) => rows.reduce((total, row) => total + (Number(row[column]) || 0), 0);
  return { files: rows.length, added: sum(0), removed: sum(1) };
}

/**
 * One reading of a folder for the page. Each part is a promise of its own, so nothing waits for a part it does not need.
 * With `withDiff` the uncommitted changes are read too, by the same git command that counts them. `removed` is set for a
 * worktree KerfL removed, where everything was committed.
 */
function readFolder(cwd: string, withDiff = false, removed: RemovedWorktree | null = null) {
  if (removed) {
    const checkout: Promise<Checkout | null> = readRemoved(removed);
    const base = checkout.then((at) => removedBase(at!));
    const status = base.then((from): FolderStatus | null => ({ branch: removed.branch, filesChanged: 0, linesAdded: 0, linesRemoved: 0, base: from, removed: true }));
    return { checkout, untracked: Promise.resolve<string[]>([]), base, uncommitted: Promise.resolve(NO_CHANGES), status };
  }
  const checkout = readCheckout(cwd);
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"]).then(({ out }) => (out ? out.split("\n") : []));
  const base = checkout.then((at) => (at?.branch ? branchBase(at, at.branch) : null));
  const uncommitted = checkout.then((at) => (at && withDiff ? trackedDiff(at, at.head) : null));
  const counts = checkout.then((at) =>
    at &&
    unlessKnown(at, "counts", async () => {
      const diff = at.countsRenamesItsWay ? null : await uncommitted;
      if (diff) return diff.counts;
      const numstat = await git(cwd, ["diff", "--numstat", at.head, "--"]);
      return numstat.ok ? addUp(numstat.out) : null;
    }),
  );
  const status = Promise.all([checkout, untracked, base, counts]).then(([at, files, from, changed]): FolderStatus | null => {
    if (!at) return null;
    const { files: edited, added, removed } = changed ?? { files: 0, added: 0, removed: 0 };
    return { branch: at.branch, filesChanged: edited + files.length, linesAdded: added, linesRemoved: removed, base: from };
  });
  return { checkout, untracked, base, uncommitted, status };
}

/**
 * The branch, its base and the uncommitted changes of a working folder, or null when it is not a git repository.
 * `removed` is set for a worktree KerfL removed, which is read from its repository.
 */
export async function folderStatus(cwd: string, removed: RemovedWorktree | null = null): Promise<FolderStatus | null> {
  return readFolder(cwd, false, removed).status;
}

interface RefMove {
  /** What the ref pointed at after the move. */
  commit: string;
  /** What moved it, in git's words, such as "commit: Fix it" or "merge main: Fast-forward". */
  action: string;
}

const REFLOG_LINE = /^[0-9a-f]+ ([0-9a-f]+) .*?> \d+ [+-]\d+(?:\t(.*))?$/;

/**
 * The moves of the branch `ref` git still remembers, newest first. They are read from the file git keeps them in under
 * `gitFolder`, the repository's own folder, because `git log` also opens every commit named there. Only a repository
 * that keeps its refs in the newer reftable format has no such file.
 */
async function reflog(gitFolder: string, ref: string): Promise<RefMove[]> {
  if (existsSync(join(gitFolder, "reftable"))) {
    const log = await git(gitFolder, ["log", "--walk-reflogs", "--format=%H %gs", ref, "--"]);
    if (!log.ok || !log.out) return [];
    return log.out.split("\n").map((line) => {
      const [commit = "", ...action] = line.split(" ");
      return { commit, action: action.join(" ") };
    });
  }
  const log = await readFile(join(gitFolder, "logs", ref), "utf8").catch(() => "");
  return log
    .split("\n")
    .flatMap((line) => {
      const [, commit, action = ""] = REFLOG_LINE.exec(line) ?? [];
      return commit ? [{ commit, action }] : [];
    })
    .reverse();
}

/** Where branch `name` is, here and on origin: either copy can be behind the other. */
async function branchTips(cwd: string, name: string): Promise<{ ref: string; commit: string }[]> {
  const refs = [`refs/heads/${name}`, `refs/remotes/origin/${name}`];
  const found = await git(cwd, ["for-each-ref", "--format=%(refname) %(objectname)", ...refs]);
  return found.out.split("\n").flatMap((line) => {
    const [ref = "", commit = ""] = line.split(" ");
    return refs.includes(ref) ? [{ ref, commit }] : [];
  });
}

/** The repository's default branch: the one origin names, else main or master, whichever there is. */
async function defaultBranch(cwd: string): Promise<string | null> {
  const origin = await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (origin.ok) return origin.out.slice("origin/".length);
  for (const name of ["main", "master"]) if ((await branchTips(cwd, name)).length > 0) return name;
  return null;
}

/** The branch the main working folder of the repository at `gitFolder` is on. */
export async function mainFolderBranch(gitFolder: string): Promise<string | null> {
  const branch = await git(gitFolder, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return branch.ok ? branch.out : null;
}

async function isAncestor(cwd: string, commit: string, of: string): Promise<boolean> {
  return commit === of || (await git(cwd, ["merge-base", "--is-ancestor", commit, of])).ok;
}

/** What `ref` pointed at before it had `commit`, or null when git no longer remembers. */
async function tipBefore(cwd: string, gitFolder: string, ref: string, commit: string): Promise<string | null> {
  const [moves, since] = await Promise.all([reflog(gitFolder, ref), git(cwd, ["rev-list", "--ancestry-path", `${commit}..${ref}`])]);
  const having = new Set([commit, ...since.out.split("\n")]);
  return moves.find((move) => !having.has(move.commit))?.commit ?? null;
}

const PLAIN_COMMIT = /^(commit(?! \(merge\))|cherry-pick|revert|am)\b/;
const MERGE_COMMIT = /^commit \(merge\)|: Merge made by /;

/** Where a branch last landed on a commit from elsewhere: cut, moved forward or rebased. */
function lastLanding(moves: RefMove[]): { action: string; on: string } | null {
  const landing = moves.find((move) => !PLAIN_COMMIT.test(move.action));
  return landing ? { action: landing.action, on: / onto ([0-9a-f]{40,64})$/.exec(landing.action)?.[1] ?? landing.commit } : null;
}

/**
 * The commit where the work of the branch at `head` starts, given its reflog and the `tips` of the branch it left.
 *
 * That is their merge-base, with two corrections. Once the work is merged the merge-base is `head` itself, so the
 * other branch is taken as it was before it had `head`. And when only the first part was merged, the start is where
 * the branch last landed on a commit from elsewhere, if that is earlier.
 */
async function workStart(cwd: string, gitFolder: string, head: string, moves: RefMove[], tips: { ref: string; commit: string }[]): Promise<string | null> {
  const landing = lastLanding(moves);
  let start = tips.some((tip) => tip.commit === head) ? head : (await git(cwd, ["merge-base", head, ...tips.map((tip) => tip.commit)])).out;
  if (!start) return null;
  if (start === head) {
    const ownWork = moves.length > 0 && (landing?.on !== head || MERGE_COMMIT.test(landing.action));
    if (!ownWork) return head;
    const before = (await Promise.all(tips.map((tip) => tipBefore(cwd, gitFolder, tip.ref, head)))).filter((tip) => tip !== null);
    if (before.length > 0) start = (await git(cwd, ["merge-base", head, ...before])).out || head;
  }
  return landing && (await isAncestor(cwd, landing.on, start)) ? landing.on : start;
}

/** The last answer per folder, so git walks the commits between a branch and its base only after one of them moved. */
const knownBases = new Map<string, { key: string; base: BranchBase | null }>();

/**
 * What the branch checked out in a folder is measured against. A branch KerfL made for a worktree is measured against the
 * branch it was cut from, else the one the repository's main working folder is on; any other against the default
 * branch. Null on the default branch itself and when none of those exists.
 */
async function branchBase({ cwd, head, gitFolder }: Checkout, branch: string): Promise<BranchBase | null> {
  const [standard, moves] = await Promise.all([defaultBranch(cwd), reflog(gitFolder, `refs/heads/${branch}`)]);
  if (branch === standard) return null;
  const made = branch.startsWith("kerfl/");
  const cut = made ? moves.findLast((move) => move.action.startsWith("branch: Created from ")) : undefined;
  const names = made ? [cut?.action.split(" refs/heads/")[1], await mainFolderBranch(gitFolder), standard] : [standard];
  for (const name of names) {
    if (!name || name === branch) continue;
    const tips = await branchTips(cwd, name);
    if (tips.length === 0) continue;

    const key = [branch, head, name, ...tips.map((tip) => tip.commit)].join(" ");
    const known = knownBases.get(cwd);
    if (known?.key === key) return known.base;
    const count = async (since: string) => {
      if (since === head) return { commits: 0, ahead: 0 };
      const [commits, ahead] = await Promise.all([
        git(cwd, ["rev-list", "--count", `${since}..${head}`]),
        git(cwd, ["rev-list", "--count", head, "--not", since, ...tips.map((tip) => tip.commit)]),
      ]);
      return { commits: Number(commits.out), ahead: Number(ahead.out) };
    };
    // Most often the work still starts where it did, so the commits since then are counted while that is found out.
    const likely = known?.base?.commit ?? lastLanding(moves)?.on;
    const [found, counted] = await Promise.all([workStart(cwd, gitFolder, head, moves, tips), likely ? count(likely) : null]);
    let commit = found;
    // The branch it was cut from may have been rewritten or replaced since; nothing before the cut is this branch's work.
    if (commit && cut && commit !== cut.commit && (await isAncestor(cwd, commit, cut.commit)) && (await isAncestor(cwd, cut.commit, head))) commit = cut.commit;
    const base = commit ? { name, commit, ...(counted && commit === likely ? counted : await count(commit)) } : null;
    knownBases.set(cwd, { key, base });
    return base;
  }
  return null;
}

/** Where the work of the branch checked out in `cwd` starts. Unlike `folderStatus` it does not count what is uncommitted. */
export async function branchStart(cwd: string): Promise<BranchBase | null> {
  const at = await readCheckout(cwd);
  return at?.branch ? branchBase(at, at.branch) : null;
}

/** What the branch of a removed worktree is measured against: as for any other while it is there, else as it was. */
async function removedBase(at: Checkout): Promise<BranchBase | null> {
  const { branch, base } = at.removed!;
  if (branch === null) return null;
  if ((await removedTip(at.removed!)).ref) return branchBase(at, branch);
  const count = base && (await git(at.cwd, ["rev-list", "--count", `${base.commit}..${at.head}`]));
  return base && count && count.ok ? { ...base, commits: Number(count.out), ahead: 0 } : null;
}

/** What a review needs to know of the repository a working folder is in. */
export interface WorkFolder {
  /** The commit checked out. */
  head: string;
  /** Where the work of the branch checked out starts, or null when there is nothing to measure it against. */
  base: string | null;
  /** The repository's own folder, which worktrees share. */
  gitFolder: string;
  /** Changes whenever a commit, a tracked file or a new file does; new files count by their size and time. */
  mark: string;
}

/** Reads a working folder's `WorkFolder`, or null when it is not a git repository with a commit. */
export async function workFolder(cwd: string): Promise<WorkFolder | null> {
  const [head, common, diff, untracked, status] = await Promise.all([
    git(cwd, ["rev-parse", "--verify", "HEAD"]),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(cwd, ["diff", "--no-ext-diff", "--binary", "HEAD"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard"]),
    folderStatus(cwd),
  ]);
  if (!head.ok || !common.ok) return null;
  const files = untracked.out.split("\n").map((file) => {
    const found = file ? statSync(join(cwd, file), { throwIfNoEntry: false }) : undefined;
    return `${file} ${found?.size} ${found?.mtimeMs}`;
  });
  const mark = new Bun.CryptoHasher("sha256").update([head.out, diff.out, ...files].join("\n")).digest("hex");
  return { head: head.out, base: status?.base?.commit ?? null, gitFolder: common.out, mark };
}

const DIFF_CHARS = 400_000;
/** `--full-index` because git otherwise searches the whole repository for how far each file's hash can be shortened. */
const DIFF_OPTIONS = ["--no-color", "--no-ext-diff", "--find-renames", "--shortstat", "--patch", "--full-index"];
const FULL_INDEX_LINE = /(\nindex [0-9a-f]{11})[0-9a-f]*(\.\.[0-9a-f]{11})[0-9a-f]*/g;

export interface FolderDiff {
  diff: string;
  untracked: string[];
  truncated: boolean;
  /** Counts of the whole diff, also when `diff` is cut short. Untracked files are not in them. */
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

type TrackedDiff = Omit<FolderDiff, "untracked">;

const NO_CHANGES: { diff: TrackedDiff; counts: LineCounts } = {
  diff: { diff: "", truncated: false, filesChanged: 0, linesAdded: 0, linesRemoved: 0 },
  counts: { files: 0, added: 0, removed: 0 },
};

/** Splits what git prints for `DIFF_OPTIONS` into its totals and the diff, cut at the size cap. */
function readDiff(out: string): TrackedDiff {
  const totals = /^ ?(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?$/m.exec(out);
  const diff = (totals ? out.slice(totals.index + totals[0].length).trimStart() : out).replace(FULL_INDEX_LINE, "$1$2");
  return {
    diff: diff.slice(0, DIFF_CHARS),
    truncated: diff.length > DIFF_CHARS,
    filesChanged: Number(totals?.[1] ?? 0),
    linesAdded: Number(totals?.[2] ?? 0),
    linesRemoved: Number(totals?.[3] ?? 0),
  };
}

/** The changes to a folder's tracked files since a commit, uncommitted ones included, or null when git does not have that commit. */
function trackedDiff(at: Checkout, since: string): Promise<{ diff: TrackedDiff; counts: LineCounts } | null> {
  return unlessKnown(at, `diff ${since}`, async () => {
    const { ok, out } = await git(at.cwd, ["diff", "--numstat", ...DIFF_OPTIONS, since, ...(at.removed ? [at.head] : []), "--"]);
    const numstat = /^(?:(?:\d+|-)\t.*\n)*/.exec(out)![0];
    return ok ? { diff: readDiff(out.slice(numstat.length)), counts: addUp(numstat) } : null;
  });
}

export interface BranchCommit {
  hash: string;
  subject: string;
  body: string;
  committedAt: number;
}

/** The commits `git log` finds for `range`, newest first. */
async function readCommits(cwd: string, range: string[]): Promise<BranchCommit[]> {
  const log = await git(cwd, ["log", "--format=%H%x1f%ct%x1f%s%x1f%b%x1e", ...range, "--"]);
  if (!log.ok) return [];
  return log.out.split("\x1e").flatMap((entry) => {
    const [hash = "", seconds, subject = "", body = ""] = entry.trim().split("\x1f");
    return hash ? [{ hash, subject, body: body.trim(), committedAt: Number(seconds) * 1000 }] : [];
  });
}

const COMMITS_SHOWN = 200;

/** One view of the diff tab, with the folder's status as it was read for it. */
export type FolderChanges = { folder: FolderStatus } & (
  | { view: "uncommitted" | "branch"; diff: FolderDiff }
  | { view: "commits"; commits: BranchCommit[] }
  | { view: "commit"; commit: BranchCommit; diff: FolderDiff }
);

/**
 * What the diff tab shows for a working folder. `asked` is "uncommitted", "branch" (everything since the branch's base,
 * uncommitted changes included), "commits" (the newest 200 since the base) or the hash of a commit, whose changes are
 * then against its first parent. Without it, and for a view the folder does not have, it is the uncommitted changes, or
 * the branch when it has commits and nothing is uncommitted. Null when there is no such commit or no git repository.
 * `removed` is set for a worktree KerfL removed: its branch and commits are read from its repository.
 */
export async function folderChanges(place: string, asked: string | null = null, removed: RemovedWorktree | null = null): Promise<FolderChanges | null> {
  const isCommit = asked !== null && /^[0-9a-f]{7,64}$/.test(asked);
  const { checkout, untracked, base, uncommitted, status } = readFolder(place, !isCommit && asked !== "branch" && asked !== "commits", removed);
  const cwd = removed?.repo ?? place;
  if (isCommit) {
    const [folder, [commit], shown] = await Promise.all([
      status,
      readCommits(cwd, ["-n", "1", asked]),
      git(cwd, ["show", "--format=", "-m", "--first-parent", ...DIFF_OPTIONS, asked, "--"]),
    ]);
    return folder && commit && shown.ok ? { folder, view: "commit", commit, diff: { ...readDiff(shown.out), untracked: [] } } : null;
  }
  if (asked === "commits") {
    const sinceStart = Promise.all([checkout, base]).then(([at, from]) => at && from && readCommits(cwd, ["-n", String(COMMITS_SHOWN), `${from.commit}..${at.head}`]));
    const [folder, commits] = await Promise.all([status, sinceStart]);
    if (folder && commits) return { folder, view: "commits", commits };
  }
  const since = async (commit: string | undefined) => {
    const at = await checkout;
    if (at?.removed && !commit) return NO_CHANGES;
    return at && trackedDiff(at, commit ?? at.head);
  };
  const sinceBase = () => base.then((from) => (from ? since(from.commit) : null));
  // The view asked for is read along with the status, which only then tells whether the folder has that view.
  const [folder, files, early] = await Promise.all([status, untracked, asked === "branch" ? sinceBase() : uncommitted]);
  if (!folder) return null;
  const branch = folder.base !== null && (asked === "branch" || (asked !== "uncommitted" && folder.filesChanged === 0 && folder.base.commits > 0));
  const read = branch === (asked === "branch") && early ? early : await (branch ? sinceBase() : since(undefined));
  return read && { folder, view: branch ? "branch" : "uncommitted", diff: { ...read.diff, untracked: files } };
}

const MENTION_LIMIT = 20_000;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", ".next", "target", ".venv", "__pycache__"]);

/**
 * The files and folders under `cwd` someone might mention with @, relative to it: git's own list in a
 * repository, so ignored files stay out, else a walk that skips hidden and generated folders. Folders end
 * in "/". At most 20,000 entries. `removed` is set for a worktree KerfL removed: these are the files it will have again.
 */
export async function mentionableFiles(cwd: string, removed: RemovedWorktree | null = null): Promise<string[]> {
  const listed = removed
    ? await git(removed.repo, ["ls-tree", "-r", "--name-only", `${(await removedTip(removed)).commit}:${removed.inside ?? ""}`])
    : await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  const files = listed.ok ? listed.out.split("\n").filter(Boolean).slice(0, MENTION_LIMIT) : await walkFolder(cwd);
  const folders = new Set<string>();
  for (const file of files) {
    for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1)) folders.add(file.slice(0, at + 1));
  }
  return [...folders, ...files];
}

const GUARDED_HOME_FOLDERS = ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public"];
const GUARDED_BUNDLE = /\.(photoslibrary|photolibrary|musiclibrary|tvlibrary|aplibrary)$/i;

/**
 * The folders macOS asks permission for before anyone reads them: the home folder's Desktop, Documents,
 * Downloads, Library and media folders, and other volumes. A walk never opens these by itself; a session
 * whose own folder lies inside one is still walked, since the user chose that folder.
 */
export function guardedFolders(home = homedir()): Set<string> {
  return new Set([...GUARDED_HOME_FOLDERS.map((name) => join(home, name)), "/Volumes"]);
}

/** Lists the files under `cwd` without opening hidden, generated or macOS-guarded folders. */
export async function walkFolder(cwd: string, guarded = guardedFolders()): Promise<string[]> {
  const root = cwd.replace(/\/+$/, "") || "/";
  const files: string[] = [];
  const pending = [""];
  while (pending.length > 0 && files.length < MENTION_LIMIT) {
    const folder = pending.shift()!;
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) continue;
      if (entry.isDirectory() && (guarded.has(join(root, folder, entry.name)) || GUARDED_BUNDLE.test(entry.name))) continue;
      if (entry.isDirectory()) pending.push(`${folder}${entry.name}/`);
      else if (entry.isFile()) files.push(`${folder}${entry.name}`);
    }
  }
  return files.slice(0, MENTION_LIMIT);
}
