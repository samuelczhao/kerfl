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
