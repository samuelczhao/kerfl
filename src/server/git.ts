import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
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
 * Creates a git worktree at `path` on a new branch cut from the current commit of the repository at `cwd`.
 * @throws {Error} when `cwd` is not a git repository with a commit, or git refuses the worktree.
 */
export async function addWorktree(cwd: string, path: string, branch: string): Promise<void> {
  const proc = Bun.spawn(["git", "-C", cwd, "worktree", "add", "-b", branch, path, "HEAD"], { stdout: "ignore", stderr: "pipe" });
  const stderr = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) throw new Error(`Could not create a worktree: ${stderr.trim().split("\n").at(-1) ?? "git failed"}`);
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

export interface FolderStatus {
  branch: string | null;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

/** The branch and uncommitted changes of a working folder, or null when it is not a git repository. */
export async function folderStatus(cwd: string): Promise<FolderStatus | null> {
  const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch.ok) return null;
  const [numstat, untracked] = await Promise.all([
    git(cwd, ["diff", "--numstat", "HEAD"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  const rows = numstat.out ? numstat.out.split("\n").map((line) => line.split("\t")) : [];
  return {
    branch: branch.out === "HEAD" ? null : branch.out,
    filesChanged: rows.length + (untracked.out ? untracked.out.split("\n").length : 0),
    linesAdded: rows.reduce((sum, row) => sum + (Number(row[0]) || 0), 0),
    linesRemoved: rows.reduce((sum, row) => sum + (Number(row[1]) || 0), 0),
  };
}

const DIFF_CHARS = 400_000;

export interface FolderDiff {
  diff: string;
  untracked: string[];
  truncated: boolean;
}

/** The uncommitted changes of a working folder against its last commit, or null when it is not a git repository with a commit. */
export async function folderDiff(cwd: string): Promise<FolderDiff | null> {
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok) return null;
  const [diff, untracked] = await Promise.all([
    git(cwd, ["diff", "--no-color", "--no-ext-diff", "HEAD"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  return {
    diff: diff.out.slice(0, DIFF_CHARS),
    untracked: untracked.out ? untracked.out.split("\n") : [],
    truncated: diff.out.length > DIFF_CHARS,
  };
}

const MENTION_LIMIT = 20_000;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", ".next", "target", ".venv", "__pycache__"]);

/**
 * The files and folders under `cwd` someone might mention with @, relative to it: git's own list in a
 * repository, so ignored files stay out, else a walk that skips hidden and generated folders. Folders end
 * in "/". At most 20,000 entries.
 */
export async function mentionableFiles(cwd: string): Promise<string[]> {
  const listed = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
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
