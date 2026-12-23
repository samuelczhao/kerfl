import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addWorktree, folderChanges, folderStatus, type FolderChanges, type FolderDiff } from "../src/server/git.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-changes-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.toString().trim();
}

/** Commits `file` with `text`, and returns the commit's hash. */
function commit(cwd: string, file: string, text = `${file}\n`): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", `add ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

let made = 0;

/** A repository on `main` with one commit. */
function repository(): string {
  const path = join(root, `repo-${++made}`);
  mkdirSync(path);
  git(path, "init", "-b", "main");
  commit(path, "base.txt", "one\ntwo\nthree\nfour\n");
  return path;
}

/** A worktree made the way KerfL makes one for a sub-session of a session in `cwd`. */
async function worktree(cwd: string): Promise<string> {
  const name = `work-${++made}`;
  await addWorktree(cwd, join(root, name), `kerfl/${name}`);
  return join(root, name);
}

const base = async (cwd: string) => (await folderStatus(cwd))!.base;

async function diffOf(cwd: string, view?: string): Promise<{ view: FolderChanges["view"]; diff: FolderDiff }> {
  const changes = await folderChanges(cwd, view);
  if (!changes || !("diff" in changes)) throw new Error("no diff");
  return changes;
}

async function subjects(cwd: string): Promise<string[]> {
  const changes = await folderChanges(cwd, "commits");
  return changes?.view === "commits" ? changes.commits.map((entry) => entry.subject) : [];
}

test("a worktree with commits and uncommitted changes shows each view", async () => {
  const repo = repository();
  const cut = git(repo, "rev-parse", "HEAD");
  const tree = await worktree(repo);
  const first = commit(tree, "one.txt");
  commit(tree, "two.txt");
  commit(repo, "elsewhere.txt");
  writeFileSync(join(tree, "one.txt"), "edited\n");
  writeFileSync(join(tree, "loose.txt"), "loose\n");

  expect(await base(tree)).toEqual({ name: "main", commit: cut, commits: 2, ahead: 2 });

  const opened = await diffOf(tree);
  expect(opened.view).toBe("uncommitted");
  expect(opened.diff.diff).toContain("+edited");
  expect(opened.diff.diff).not.toContain("two.txt");
  expect(opened.diff).toMatchObject({ untracked: ["loose.txt"], filesChanged: 1, linesAdded: 1, linesRemoved: 1 });

  const branch = await diffOf(tree, "branch");
  expect(branch.view).toBe("branch");
  expect(branch.diff.diff).toContain("+edited");
  expect(branch.diff.diff).toContain("two.txt");
  expect(branch.diff.diff).not.toContain("elsewhere.txt");
  expect(branch.diff).toMatchObject({ untracked: ["loose.txt"], filesChanged: 2, truncated: false });

  expect(await subjects(tree)).toEqual(["add two.txt", "add one.txt"]);
  const one = await folderChanges(tree, first);
  expect(one).toMatchObject({ view: "commit", commit: { hash: first, subject: "add one.txt" }, diff: { filesChanged: 1, untracked: [] } });
  expect((await diffOf(tree, first)).diff.diff).toContain("+one.txt");
});

test("the diff opens on the branch when everything is committed", async () => {
  const tree = await worktree(repository());
  expect((await diffOf(tree)).view).toBe("uncommitted");
  commit(tree, "one.txt");
  expect((await diffOf(tree)).view).toBe("branch");
});

test("a branch with nothing ahead has an empty branch view", async () => {
  const repo = repository();
  commit(repo, "second.txt");
  const tree = await worktree(repo);
  const head = git(repo, "rev-parse", "HEAD");
  expect(await base(tree)).toEqual({ name: "main", commit: head, commits: 0, ahead: 0 });
  expect((await diffOf(tree, "branch")).diff).toMatchObject({ diff: "", filesChanged: 0 });
  expect(await subjects(tree)).toEqual([]);

  const moved = commit(repo, "third.txt");
  git(tree, "merge", "--ff-only", "main");
  expect(await base(tree)).toEqual({ name: "main", commit: moved, commits: 0, ahead: 0 });
});

test("the default branch and a folder outside a repository have no branch view", async () => {
  const repo = repository();
  writeFileSync(join(repo, "loose.txt"), "loose\n");
  expect(await base(repo)).toBeNull();
  expect((await diffOf(repo, "branch")).view).toBe("uncommitted");
  expect((await diffOf(repo, "commits")).view).toBe("uncommitted");

  const plain = join(root, "plain");
  mkdirSync(plain);
  expect(await folderStatus(plain)).toBeNull();
  expect(await folderChanges(plain)).toBeNull();
});

test("another branch is measured against the default branch, by origin's copy when that is newer", async () => {
  const origin = repository();
  const clone = join(root, `clone-${++made}`);
  git(root, "clone", origin, clone);
  const newer = commit(origin, "newer.txt");
  git(clone, "fetch");
  git(clone, "checkout", "--no-track", "-b", "topic", "origin/main");
  commit(clone, "topic.txt");
  expect(await base(clone)).toEqual({ name: "main", commit: newer, commits: 1, ahead: 1 });
});

test("a branch that took main in shows only its own work", async () => {
  const repo = repository();
  const merging = await worktree(repo);
  commit(merging, "one.txt");
  const taken = commit(repo, "elsewhere.txt");
  git(merging, "merge", "main");
  expect(await base(merging)).toMatchObject({ commit: taken, ahead: 2 });
  expect((await diffOf(merging, "branch")).diff.diff).not.toContain("elsewhere.txt");
  const merge = await diffOf(merging, git(merging, "rev-parse", "HEAD"));
  expect(merge.diff.diff).toContain("elsewhere.txt");
  expect(merge.diff.diff).not.toContain("one.txt");
});

test("a merged branch still shows its work", async () => {
  const repo = repository();
  const cut = git(repo, "rev-parse", "HEAD");
  const tree = await worktree(repo);
  commit(tree, "one.txt");
  commit(tree, "two.txt");
  const branch = git(tree, "branch", "--show-current");
  commit(repo, "elsewhere.txt");
  git(repo, "merge", "--no-ff", branch);
  commit(repo, "later.txt");
  expect(await base(tree)).toEqual({ name: "main", commit: cut, commits: 2, ahead: 0 });
  expect(await diffOf(tree)).toMatchObject({ view: "branch", diff: { filesChanged: 2 } });

  // A second round after the merge is shown with the first.
  commit(tree, "three.txt");
  expect(await base(tree)).toEqual({ name: "main", commit: cut, commits: 3, ahead: 1 });
  git(repo, "merge", "--no-ff", branch);
  expect(await base(tree)).toEqual({ name: "main", commit: cut, commits: 3, ahead: 0 });
});

test("a branch that was rebased, or moved forward first, and then merged shows only its own work", async () => {
  const repo = repository();
  const [rebased, forwarded] = [await worktree(repo), await worktree(repo)];
  commit(rebased, "one.txt");
  const onto = commit(repo, "elsewhere.txt");
  git(rebased, "rebase", "main");
  git(forwarded, "merge", "--ff-only", "main");
  commit(forwarded, "two.txt");
  git(repo, "merge", "--ff-only", git(rebased, "branch", "--show-current"));
  git(repo, "merge", "--no-ff", git(forwarded, "branch", "--show-current"));
  for (const tree of [rebased, forwarded]) expect(await base(tree)).toEqual({ name: "main", commit: onto, commits: 1, ahead: 0 });
});

test("a merged branch whose last step was a merge still shows all its work", async () => {
  const repo = repository();
  const cut = git(repo, "rev-parse", "HEAD");
  const lead = await worktree(repo);
  const child = await worktree(lead);
  commit(child, "child.txt");
  commit(lead, "lead.txt");
  git(lead, "merge", "--no-ff", git(child, "branch", "--show-current"));
  git(repo, "merge", "--no-ff", git(lead, "branch", "--show-current"));
  expect(await base(lead)).toEqual({ name: "main", commit: cut, commits: 3, ahead: 0 });

  const updated = await worktree(repo);
  commit(updated, "one.txt");
  const taken = commit(repo, "elsewhere.txt");
  git(updated, "merge", "main");
  git(repo, "merge", "--ff-only", git(updated, "branch", "--show-current"));
  expect(await base(updated)).toEqual({ name: "main", commit: taken, commits: 2, ahead: 0 });
  expect((await diffOf(updated, "branch")).diff).toMatchObject({ filesChanged: 1, linesAdded: 1 });
});

test("a worktree cut from another session's worktree is measured against that one's branch", async () => {
  const repo = repository();
  const lead = await worktree(repo);
  const cut = commit(lead, "lead.txt");
  const child = await worktree(lead);
  commit(child, "child.txt");
  const name = git(lead, "branch", "--show-current");
  expect(await base(child)).toEqual({ name, commit: cut, commits: 1, ahead: 1 });

  // The lead rewrites the commit the child was cut from; the child's work still starts at the cut.
  git(lead, "commit", "--amend", "-m", "add lead.txt, reworded");
  expect(await base(child)).toEqual({ name, commit: cut, commits: 1, ahead: 1 });
});

test("renamed, deleted and added files are marked in the diff", async () => {
  const repo = repository();
  commit(repo, "gone.txt");
  const tree = await worktree(repo);
  git(tree, "mv", "base.txt", "renamed.txt");
  git(tree, "rm", "gone.txt");
  git(tree, "commit", "-m", "move and delete");
  commit(tree, "fresh.txt");
  const { diff } = await diffOf(tree, "branch");
  expect(diff.diff).toContain("rename from base.txt\nrename to renamed.txt");
  expect(diff.diff).toContain("diff --git a/gone.txt b/gone.txt\ndeleted file mode");
  expect(diff.diff).toContain("diff --git a/fresh.txt b/fresh.txt\nnew file mode");
  expect(diff.filesChanged).toBe(3);
});

test("a diff over the size cap is cut short in every view and still counts every file", async () => {
  const tree = await worktree(repository());
  const lines = "0123456789\n".repeat(30_000);
  for (const file of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(tree, file), lines);
  git(tree, "add", ".");
  const expected = { truncated: true, filesChanged: 3, linesAdded: 90_000, linesRemoved: 0 };
  expect((await diffOf(tree)).diff).toMatchObject(expected);
  git(tree, "commit", "-m", "big");
  for (const view of ["branch", git(tree, "rev-parse", "HEAD")]) {
    const { diff } = await diffOf(tree, view);
    expect(diff).toMatchObject(expected);
    expect(diff.diff.length).toBe(400_000);
    expect(diff.diff.startsWith("diff --git a/a.txt b/a.txt")).toBe(true);
  }
});
