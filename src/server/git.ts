import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  const out = (await new Response(proc.stdout).text()).trim();
  return { ok: (await proc.exited) === 0, out };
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
