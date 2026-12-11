async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  const out = (await new Response(proc.stdout).text()).trim();
  return { ok: (await proc.exited) === 0, out };
}

/**
 * Snapshots the tracked files of a working folder under `refs/switchboard/<name>` without touching the
 * folder, the index or the stash list. Untracked files are not included. Returns the ref, or null when
 * the folder is not a git repository with at least one commit.
 */
export async function checkpointWorkingFolder(cwd: string, name: string): Promise<string | null> {
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok) return null;
  const stash = await git(cwd, ["stash", "create", `switchboard ${name}`]);
  const commit = stash.ok && stash.out ? stash.out : head.out;
  const ref = `refs/switchboard/${name}`;
  const saved = await git(cwd, ["update-ref", ref, commit]);
  return saved.ok ? ref : null;
}
