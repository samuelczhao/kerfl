import { afterAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addWorktree, folderChanges, folderStatus } from "../src/server/git.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-reads-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Runs git as someone outside KerfL would. */
function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.toString().trim();
}

function write(cwd: string, file: string, text: string): void {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
}

let made = 0;

/** A repository on `main` with four files in one commit. */
function repository(): string {
  const path = join(root, `repo-${++made}`);
  mkdirSync(path);
  git(path, "init", "-b", "main");
  for (const file of ["a.txt", "b.txt", "src/c.txt", "src/deep/d.txt"]) write(path, file, "one\ntwo\nthree\nfour\n");
  git(path, "add", ".");
  git(path, "commit", "-m", "start");
  return path;
}

async function worktree(cwd: string): Promise<string> {
  const name = `work-${++made}`;
  await addWorktree(cwd, join(root, name), `kerfl/${name}`);
  return join(root, name);
}

/** Asks git itself. It takes no lock, so asking does not touch the index and cannot make KerfL look again. */
async function ask(cwd: string, ...args: string[]): Promise<string> {
  const run = Bun.spawn(["git", "--no-optional-locks", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  return (await new Response(run.stdout).text()).trim();
}

/** Every view of the folder as KerfL reads it now. */
async function read(cwd: string) {
  const [status, uncommitted, branch] = await Promise.all([folderStatus(cwd), folderChanges(cwd, "uncommitted"), folderChanges(cwd, "branch")]);
  const shown = (changes: typeof branch) => (changes && "diff" in changes ? { diff: changes.diff.diff, untracked: changes.diff.untracked } : null);
  return { status, withViews: [uncommitted?.folder, branch?.folder], uncommitted: shown(uncommitted), branch: shown(branch) };
}

/** Reads every view of the folder, checks each against what git says at this moment, and reads it all once more. */
async function expectRight(cwd: string, after: string): Promise<void> {
  const seen = await read(cwd);
  const diffFrom = (commit: string) => ask(cwd, "diff", "--find-renames", "--no-color", "--abbrev=11", "--patch", commit, "--");
  const [numstat, others, branch, uncommitted, sinceBase] = await Promise.all([
    ask(cwd, "diff", "--numstat", "HEAD"),
    ask(cwd, "ls-files", "--others", "--exclude-standard"),
    ask(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
    diffFrom("HEAD"),
    diffFrom(seen.status?.base?.commit ?? "HEAD"),
  ]);
  const rows = numstat.split("\n").filter(Boolean).map((line) => line.split("\t"));
  const untracked = others.split("\n").filter(Boolean);
  const sum = (column: number) => rows.reduce((total, row) => total + (Number(row[column]) || 0), 0);
  const status = { branch: branch === "HEAD" ? null : branch, filesChanged: rows.length + untracked.length, linesAdded: sum(0), linesRemoved: sum(1) };
  expect({ after, ...seen }).toMatchObject({ after, status, withViews: [status, status], uncommitted: { diff: uncommitted, untracked }, branch: { diff: sinceBase, untracked } });
  expect({ after, ...(await read(cwd)) }).toEqual({ after, ...seen });
}

/** Makes each change after the folder was read twice, so a kept answer would show, and reads again at once. */
async function eachIsSeen(cwd: string, changes: Record<string, () => void>): Promise<void> {
  await expectRight(cwd, "the start");
  for (const [what, change] of Object.entries(changes)) {
    change();
    await expectRight(cwd, what);
  }
}

test("each change to the files is seen by the next read", async () => {
  const tree = await worktree(repository());
  await eachIsSeen(tree, {
    "a file edited": () => appendFileSync(join(tree, "a.txt"), "five\n"),
    "the same file edited again": () => appendFileSync(join(tree, "a.txt"), "six\n"),
    "an edit of the same length": () => writeFileSync(join(tree, "a.txt"), readFileSync(join(tree, "a.txt"), "utf8").replace("five", "FIVE")),
    "an edit that sets the old time back": () => {
      const old = new Date(1_700_000_000_000);
      writeFileSync(join(tree, "a.txt"), "one\nTWO\nthree\nfour\nFIVE\nsix\n");
      utimesSync(join(tree, "a.txt"), old, old);
    },
    "a file replaced by a rename, as editors do": () => {
      write(tree, "a.txt.tmp", "one\ntwo\n");
      renameSync(join(tree, "a.txt.tmp"), join(tree, "a.txt"));
    },
    "the edit undone": () => write(tree, "a.txt", "one\ntwo\nthree\nfour\n"),
    "a new file": () => write(tree, "new.txt", "new\n"),
    "a new file in a new folder": () => write(tree, "fresh/deep/new.txt", "new\n"),
    "another new file in that folder": () => write(tree, "fresh/deep/newer.txt", "new\n"),
    "a new file deleted": () => rmSync(join(tree, "new.txt")),
    "a tracked file deleted": () => rmSync(join(tree, "src/c.txt")),
    "a folder replaced by a file": () => {
      rmSync(join(tree, "src"), { recursive: true });
      write(tree, "src", "now a file\n");
    },
    "a file made executable": () => chmodSync(join(tree, "b.txt"), 0o755),
    "a file replaced by a link": () => {
      rmSync(join(tree, "b.txt"));
      symlinkSync("a.txt", join(tree, "b.txt"));
    },
    "a file with an unusual name": () => write(tree, "déjà vu\t1.txt", "new\n"),
  });
});

test("each step in git is seen by the next read", async () => {
  const repo = repository();
  const tree = await worktree(repo);
  const branch = git(tree, "branch", "--show-current");
  await eachIsSeen(tree, {
    "a file edited": () => appendFileSync(join(tree, "a.txt"), "five\n"),
    "the edit staged": () => void git(tree, "add", "a.txt"),
    "edited on top of what is staged": () => appendFileSync(join(tree, "a.txt"), "six\n"),
    "a commit": () => void git(tree, "commit", "-am", "first"),
    "a rename staged": () => void git(tree, "mv", "b.txt", "src/renamed.txt"),
    "a commit with only what is staged": () => (write(tree, "a.txt", "one\n"), void git(tree, "commit", "-m", "second")),
    "the commit amended": () => void git(tree, "commit", "--amend", "-am", "second, with more"),
    "a commit taken back, its changes kept": () => void git(tree, "reset", "--soft", "HEAD~1"),
    "nothing staged any more": () => void git(tree, "reset"),
    "all thrown away": () => (git(tree, "reset", "--hard"), void git(tree, "clean", "-fd")),
    "another branch": () => void git(tree, "checkout", "-b", "other", "HEAD~1"),
    "a commit there": () => (write(tree, "other.txt", "other\n"), git(tree, "add", "."), void git(tree, "commit", "-m", "other")),
    "no branch": () => void git(tree, "checkout", "--detach"),
    "the first branch again": () => void git(tree, "checkout", branch),
    "a merge": () => void git(tree, "merge", "--no-edit", "other"),
    "a commit made and undone": () => (git(tree, "commit", "--allow-empty", "-m", "empty"), void git(tree, "reset", "--hard", "HEAD~1")),
  });
  await expectRight(repo, "the main folder");
});

test("a merge conflict is counted as git counts it, and its end is seen", async () => {
  const repo = repository();
  const tree = await worktree(repo);
  await eachIsSeen(tree, {
    "a merge that stopped on a conflict": () => {
      write(tree, "a.txt", "ours\n");
      git(tree, "commit", "-am", "ours");
      write(repo, "a.txt", "theirs\n");
      git(repo, "commit", "-am", "theirs");
      expect(() => git(tree, "merge", "main")).toThrow();
    },
    "the conflict resolved": () => (write(tree, "a.txt", "both\n"), void git(tree, "add", "a.txt")),
    "the merge committed": () => void git(tree, "commit", "-m", "merged"),
  });
});

test("what is ignored, and how files are compared, is seen when it changes", async () => {
  const repo = repository();
  const tree = await worktree(repo);
  const settings = join(root, `more-settings-${made}`);
  write(tree, "a.txt", "one\ntwo\nthree\nfour\nfive\n");
  write(tree, "src/deep/d.txt", "one\n");
  write(tree, "notes.log", "log\n");
  await eachIsSeen(tree, {
    "an ignore file": () => write(tree, ".gitignore", "*.log\n"),
    "a rule in the ignore file": () => write(tree, ".gitignore", "*.out\n"),
    "a rule in the repository's own list": () => appendFileSync(join(repo, ".git/info/exclude"), "*.log\n"),
    "attributes at the top": () => write(tree, ".gitattributes", "a.txt binary\n"),
    "attributes of the same length": () => write(tree, ".gitattributes", "b.txt binary\n"),
    "attributes in a folder, ignored by git": () => {
      appendFileSync(join(repo, ".git/info/exclude"), ".gitattributes\n");
      write(tree, "src/deep/.gitattributes", "d.txt binary\n");
    },
    "those attributes edited": () => write(tree, "src/deep/.gitattributes", "e.txt binary\n"),
    "the repository's own attributes": () => write(repo, ".git/info/attributes", "a.txt binary\n"),
    "a rename": () => void git(tree, "mv", "b.txt", "moved.txt"),
    "renames counted as two files": () => void git(tree, "config", "diff.renames", "false"),
    "another setting": () => (rmSync(join(repo, ".git/info/attributes")), void git(tree, "config", "diff.context", "1")),
    "a setting in another file": () => (writeFileSync(settings, ""), void git(tree, "config", "include.path", settings)),
    "a setting changed in that other file": () => writeFileSync(settings, "[diff]\n\tnoprefix = true\n"),
  });
});

test("a change inside a submodule is seen", async () => {
  const [repo, part] = [repository(), repository()];
  git(repo, "submodule", "add", part, "part");
  git(repo, "commit", "-m", "add a part");
  const inside = join(repo, "part");
  await eachIsSeen(repo, {
    "a file in it edited": () => appendFileSync(join(inside, "a.txt"), "five\n"),
    "that edit committed there": () => void git(inside, "commit", "-am", "in the part"),
    "another commit there": () => void git(inside, "commit", "--allow-empty", "-m", "again"),
    "the part moved on here": () => void git(repo, "commit", "-am", "move the part on"),
  });
});

test("a session in a folder inside the repository shows what it did before", async () => {
  const repo = repository();
  const inside = join(repo, "src");
  await eachIsSeen(inside, {
    "an edit outside that folder": () => appendFileSync(join(repo, "a.txt"), "five\n"),
    "a second edit outside it": () => appendFileSync(join(repo, "a.txt"), "six\n"),
    "a new file outside it": () => write(repo, "new.txt", "new\n"),
    "a new file inside it": () => write(repo, "src/new.txt", "new\n"),
  });
  expect((await folderStatus(inside))?.filesChanged).toBe(2);
});

test("a repository made, emptied or taken away is seen", async () => {
  const path = join(root, `later-${++made}`);
  mkdirSync(path);
  expect(await folderStatus(path)).toBeNull();
  git(path, "init", "-b", "main");
  expect(await folderStatus(path)).toBeNull();
  write(path, "a.txt", "one\n");
  git(path, "add", ".");
  git(path, "commit", "-m", "start");
  await expectRight(path, "the first commit");
  write(path, "a.txt", "two\n");
  await expectRight(path, "an edit");
  renameSync(join(path, ".git"), join(root, `taken-${made}`));
  expect(await folderStatus(path)).toBeNull();
});

test("the branch's distance from main follows main as it moves", async () => {
  const repo = repository();
  const tree = await worktree(repo);
  const cut = git(repo, "rev-parse", "HEAD");
  const step = (cwd: string, file: string) => (write(cwd, file, "x\n"), git(cwd, "add", "."), git(cwd, "commit", "-m", file), git(cwd, "rev-parse", "HEAD"));
  const base = async () => [await folderStatus(tree), await folderStatus(tree)].map((status) => status?.base);
  expect(await base()).toEqual(Array(2).fill({ name: "main", commit: cut, commits: 0, ahead: 0 }));
  step(tree, "one.txt");
  expect(await base()).toEqual(Array(2).fill({ name: "main", commit: cut, commits: 1, ahead: 1 }));
  step(tree, "two.txt");
  expect(await base()).toEqual(Array(2).fill({ name: "main", commit: cut, commits: 2, ahead: 2 }));
  const moved = step(repo, "elsewhere.txt");
  expect(await base()).toEqual(Array(2).fill({ name: "main", commit: cut, commits: 2, ahead: 2 }));
  git(tree, "merge", "--no-edit", "main");
  expect(await base()).toEqual(Array(2).fill({ name: "main", commit: moved, commits: 3, ahead: 3 }));
  step(tree, "three.txt");
  expect(await base()).toEqual(Array(2).fill({ name: "main", commit: moved, commits: 4, ahead: 4 }));
  git(repo, "merge", "--ff-only", git(tree, "branch", "--show-current"));
  expect((await base())[0]).toMatchObject({ name: "main", ahead: 0 });
});

test("a run of random changes is right after every step", async () => {
  let random = Number(process.env.KERFL_TEST_SEED ?? 20261223);
  const next = (max: number) => (random = (random * 48271) % 2147483647) % max;
  const repo = repository();
  const tree = await worktree(repo);
  const file = () => ["a.txt", "b.txt", "src/c.txt", "src/deep/d.txt", "n1.txt", "src/n2.txt", "more/n3.txt"][next(7)]!;
  const attempt = (...args: string[]) => {
    try {
      git(tree, ...args);
    } catch {
      // Some steps do not apply in some states, such as a commit of nothing; the state is still checked.
    }
  };
  const steps: ((name: string) => void)[] = [
    (name) => write(tree, name, `${next(3)}\ntwo\n${next(3)}\nfour\n`),
    (name) => existsSync(join(tree, name)) && appendFileSync(join(tree, name), `${next(9)}\n`),
    (name) => rmSync(join(tree, name), { force: true }),
    (name) => attempt("add", name),
    (name) => attempt("checkout", "HEAD", "--", name),
    () => attempt("add", "-A"),
    () => attempt("commit", "-m", "step"),
    () => attempt("commit", "-am", "step"),
    () => attempt("reset", "-q", ["--soft", "--mixed", "--hard"][next(3)]!, "HEAD~1"),
    () => attempt("checkout", "-q", "-B", `other-${next(2)}`),
    () => attempt("checkout", "-q", "--detach"),
    () => attempt("status"),
    () => write(tree, ".gitignore", ["n1.txt\n", "more\n", "none\n"][next(3)]!),
  ];
  for (let at = 0; at < Number(process.env.KERFL_TEST_STEPS ?? 40); at++) {
    const which = next(steps.length);
    const name = file();
    steps[which]!(name);
    await expectRight(tree, `step ${at}: ${which} ${name}`);
  }
}, 60_000);

test("a folder where nothing changed is read without asking git for a diff", async () => {
  const tree = await worktree(repository());
  write(tree, "one.txt", "one\n");
  git(tree, "add", ".");
  git(tree, "commit", "-m", "one");
  appendFileSync(join(tree, "a.txt"), "five\n");
  const views = [undefined, "uncommitted", "branch"];
  for (const view of views) await folderChanges(tree, view);

  const asked: string[] = [];
  const spawn = Bun.spawn;
  const watched = (command: string[], options: object) => {
    asked.push(command[3]!);
    return spawn(command, options);
  };
  Object.assign(Bun, { spawn: watched });
  try {
    await folderStatus(tree);
    for (const view of views) await folderChanges(tree, view);
  } finally {
    Object.assign(Bun, { spawn });
  }
  expect(asked).toContain("ls-files");
  expect(asked.filter((command) => ["diff", "merge-base", "rev-list", "log", "show"].includes(command))).toEqual([]);
});
