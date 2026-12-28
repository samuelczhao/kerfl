import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_MODE_SETTINGS, turnSettings } from "../src/server/drivers/claude.ts";
import { bashHookReply, memoryProject, memoryReminder, realMemoryFolder, withRealPaths } from "../src/server/real-paths.ts";
import type { Account } from "../src/server/types.ts";

let home = "";
let accounts: Account[] = [];

beforeAll(() => {
  // A name in hex: one that ends in "pw" or the like would read as a write in a sed script, and no line would be rewritten.
  const folder = join(tmpdir(), `kerfl-links-${randomUUID()}`);
  mkdirSync(folder);
  home = realpathSync(folder);
  for (const folder of [".claude/projects", ".claude/skills", ".claude-b/jobs"]) mkdirSync(join(home, folder), { recursive: true });
  symlinkSync(join(home, ".claude/projects"), join(home, ".claude-b/projects"));
  symlinkSync(join(home, ".claude/skills"), join(home, ".claude-b/skills"));
  symlinkSync(join(home, "gone"), join(home, ".claude-b/broken"));
  accounts = [
    { id: "claude-a", vendor: "claude" },
    { id: "claude-b", vendor: "claude", configDir: join(home, ".claude-b") },
    { id: "claude-c", vendor: "claude", configDir: join(home, ".claude-missing") },
  ];
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

/** Runs a command written with LINK and REAL for the two names of the projects folder, and gives it back that way. */
function rewritten(command: string): string {
  const link = join(home, ".claude-b/projects");
  const real = join(home, ".claude/projects");
  return withRealPaths(command.replaceAll("LINK", link).replaceAll("REAL", real), accounts, home).replaceAll(link, "LINK").replaceAll(real, "REAL");
}

test("a file that sed or cp reads through an account folder link is named by its real path", () => {
  const cases: [string, string][] = [
    ["sed -n '/^== PART TWO/,$p' LINK/a/out.txt | head -c 30000", "sed -n '/^== PART TWO/,$p' REAL/a/out.txt | head -c 30000"],
    ["sed -n '/a|b;c/p' \"LINK/a b.txt\" 2>/dev/null", "sed -n '/a|b;c/p' \"REAL/a b.txt\" 2>/dev/null"],
    ["sed 's/a/b/' ~/.claude-b/projects/out.txt", "sed 's/a/b/' REAL/out.txt"],
    ['sed -n 2,9p "$HOME/.claude-b/projects/x" ${HOME}/.claude-b/projects/y', 'sed -n 2,9p "REAL/x" REAL/y'],
    ["cd /tmp && sed -n '/a/p' LINK/x 2>&1 | sort", "cd /tmp && sed -n '/a/p' REAL/x 2>&1 | sort"],
    ["sed -n '/a/p' LINK/x > /tmp/x", "sed -n '/a/p' REAL/x > /tmp/x"],
    ["cp LINK/x LINK/y /tmp/out 2>/dev/null", "cp REAL/x REAL/y /tmp/out 2>/dev/null"],
    ["cp -Rp LINK/ /tmp/out", "cp -Rp REAL/ /tmp/out"],
    ["sed -n '$p' LINK/x", "sed -n '$p' REAL/x"],
    ["sed -e 's/a/i/' LINK/x", "sed -e 's/a/i/' REAL/x"],
    ["sed -n '/how to water plants/,$p' LINK/x", "sed -n '/how to water plants/,$p' REAL/x"],
    ["R=1,5p; F=\"LINK/x\"; sed -n \"$R\" \"${F}\"", "R=1,5p; F=\"REAL/x\"; sed -n \"$R\" \"${F}\""],
    ['F=LINK/x; grep -i a "$F"; sed -n \'/a/p\' "$F"', 'F=REAL/x; grep -i a "$F"; sed -n \'/a/p\' "$F"'],
  ];
  for (const [command, expected] of cases) expect(rewritten(command)).toBe(expected);
});

test("a bracket in double quotes is only text on a line that writes nothing, so what sed reads there is named by its real path", () => {
  const cases: [string, string][] = [
    [`echo "part (1)"; sed -n '/a/p' LINK/x`, `echo "part (1)"; sed -n '/a/p' REAL/x`],
    ['sed -n "/foo(/,/bar/p" LINK/x | head -50', 'sed -n "/foo(/,/bar/p" REAL/x | head -50'],
    [String.raw`sed -n "/^## (a)$/,\$p" LINK/x`, String.raw`sed -n "/^## (a)$/,\$p" REAL/x`],
    ['sed -n "/foo(/p;5q" "LINK/a (1).txt" 2>/dev/null', 'sed -n "/foo(/p;5q" "REAL/a (1).txt" 2>/dev/null'],
    [`grep -nE "^(a|b)" LINK/x; sed -n '/a/,/b/p' LINK/x`, `grep -nE "^(a|b)" LINK/x; sed -n '/a/,/b/p' REAL/x`],
    [`grep -n "\\(a\\|b\\)" /tmp/x | head -5; sed -n 1,40p LINK/x`, `grep -n "\\(a\\|b\\)" /tmp/x | head -5; sed -n 1,40p REAL/x`],
    [`date; cd "$HOME/a b" && ls -la; sed -n '/^== PART TWO (/,$p' LINK/x 2>&1 | head -c 30000`, `date; cd "$HOME/a b" && ls -la; sed -n '/^== PART TWO (/,$p' REAL/x 2>&1 | head -c 30000`],
    [`sed -E 's/(a|b)/c/g' LINK/x | grep "c ("`, `sed -E 's/(a|b)/c/g' REAL/x | grep "c ("`],
    ['jq -r ".[] | select(.a)" /tmp/x; sed -n 5p "LINK/x(1)"', 'jq -r ".[] | select(.a)" /tmp/x; sed -n 5p "REAL/x(1)"'],
    [`uniq -c /tmp/x; sort -u "/tmp/a*"; echo "(a)"; sed -n 1p \${HOME}/.claude-b/projects/x`, `uniq -c /tmp/x; sort -u "/tmp/a*"; echo "(a)"; sed -n 1p REAL/x`],
    [`rg -n "foo\\(" src; sed -n '/a/p' LINK/x | sort -k2,2n | uniq -c`, `rg -n "foo\\(" src; sed -n '/a/p' REAL/x | sort -k2,2n | uniq -c`],
    [`echo "(a)"; sed -ne '/a/p' LINK/x`, `echo "(a)"; sed -ne '/a/p' REAL/x`],
  ];
  for (const [command, expected] of cases) expect(rewritten(command)).toBe(expected);
});

test("a line stays as it is when its double quotes could run a command", () => {
  for (const quoted of [
    "$(./deploy.sh)",
    "($(./deploy.sh))",
    "(`./deploy.sh`)",
    "`./deploy.sh`",
    "$((a[0]))",
    "( $[a[0]]",
    "( ${ ./deploy.sh; }",
    "${ ./deploy.sh; }",
    "${| ./deploy.sh; }",
    "${(e)F}",
    "( ${F@P}",
    "${F@P}",
    "( ${F:-a}",
    "( ${!F}",
    "( $F[1]",
    "( $@",
    "$\\\n(./deploy.sh)",
    "\\\\$(./deploy.sh)",
  ]) {
    const command = `echo "${quoted}"; sed -n '/a/p' LINK/x`;
    expect(rewritten(command)).toBe(command);
  }
});

test("a line with date or a bracket in double quotes stays as it is when anything else on it writes, or may", () => {
  for (const command of [
    "cp LINK/x /tmp/out",
    "cp</dev/null LINK/x /tmp/out",
    "cp>/dev/null a /tmp/out; sed -n 1p LINK/x",
    "printf '%n' 'x[$(touch /tmp/out)]'; sed -n 1p LINK/x",
    "printf '%5n' 'x[`touch /tmp/out`]'; sed -n 1p LINK/x",
    "echo ${F:='x[$(touch /tmp/out)]'} ${!F}; sed -n 1p LINK/x",
    "cat < ${F:='x[$(touch /tmp/out)]'}${!F}; sed -n 1p LINK/x",
    "echo $F; sed -n 1p LINK/x",
    'echo "a $F"; sed -n 1p LINK/x',
    'grep "^a$" /tmp/x; sed -n 1p LINK/x',
    "cat *; sed -n 1p LINK/x",
    "echo {a,b}; sed -n 1p LINK/x",
    "sed -n 1p LINK/x > /tmp/out",
    "sed -n 1p LINK/x > LINK/out",
    "echo a > /tmp/out; sed -n 1p LINK/x",
    "echo a >&2x; sed -n 1p LINK/x",
    "echo a 2>/dev/nullx; sed -n 1p LINK/x",
    "sed -i '' 's/a/b/' LINK/x",
    "sed -n 'w /tmp/out' LINK/x",
    "sed -n 's|a|b|w /tmp/out' LINK/x",
    "sed -n 1p LINK/x -\\\ni",
    "sed -n 1p LINK/x {-i,-e}",
    "sed -n 1p LINK/x | sort -o /tmp/out",
    "sed -n 1p LINK/x | sort {-o,/tmp/out}",
    "sed -n 1p LINK/x | sort -$X /tmp/out",
    "sed -n 1p LINK/x | sort *",
    "sed -n 1p LINK/x | uniq - /tmp/out",
    "uniq ./*; sed -n 1p LINK/x",
    "uniq a?; sed -n 1p LINK/x",
    "uniq a[bc]; sed -n 1p LINK/x",
    "uniq a{,b}; sed -n 1p LINK/x",
    "uniq a -v; sed -n 1p LINK/x",
    "uniq - -v; sed -n 1p LINK/x",
    "uniq -- -a -v; sed -n 1p LINK/x",
    "sort a{,-o,x}; sed -n 1p LINK/x",
    "sort ~/a*; sed -n 1p LINK/x",
    "sed -n 1p LINK/x a{,-i}",
    "sed -n 1p LINK/*",
    "F=LINK/x; F=-i; sed 1p $F /tmp/in",
    "F=LINK/x; sed -n 1p $F",
    "PATH=/tmp/bin; sed -n 1p LINK/x",
    "sed -n 1p LINK/x; file -C -m /tmp/magic",
    "sed -n 1p LINK/x; printf -v F a",
    "sed -n 1p < LINK/x",
  ]) {
    for (const start of ["date", 'echo "(a)"']) expect(rewritten(`${start}; ${command}`)).toBe(`${start}; ${command}`);
  }
  for (const command of [
    "date > /tmp/out; sed -n 1p LINK/x",
    "date >> LINK/out; sed -n 1p LINK/x",
    "sed -n 1p LINK/x; date | sort -o /tmp/out",
    'cp "LINK/a (1).txt" /tmp/out',
    "cp LINK/x /tmp/out; echo \"done (1)\"",
    "echo \"(a)\" > /tmp/out; sed -n '/a/p' LINK/x",
    "echo \"(a)\" >> LINK/out; sed -n '/a/p' LINK/x",
    "echo \"(a)\"; sed -n '/a/p' LINK/x | sort -o /tmp/out",
    "sed -i '' \"s/(a)/b/\" LINK/x",
    'sed -n "s|(a)|b|w /tmp/out" LINK/x',
    'sed -n "s(a(b(w /tmp/out" LINK/x',
    'sed -n "/(a/w /tmp/out" LINK/x',
    'sed -n "/(/{p;w /tmp/out\n}" LINK/x',
    'sed -n "/a\\\\\\/w out(/p" LINK/x',
    'sed -n "/a(/p\nw /tmp/out" LINK/x',
    'sed -n "s/[/]/(/w /tmp/out" LINK/x',
    'sed "s/(a)/b/e" LINK/x',
    'sed -n "/(a/p$F" LINK/x',
    'sed -n "/(a/"p LINK/x',
    "echo \"(a)\"; sed -n 's|a|b|w /tmp/out' LINK/x",
    "echo \"(a)\"; sed -f /tmp/script LINK/x",
    "echo \"(a)\"; sed -n '/a/p' LINK/x --in-place",
    'F="x -i (a)"; sed 5p $F LINK/x',
    "echo \"(a)\"; ./deploy.sh; sed -n '/a/p' LINK/x",
    "(echo \"a\"); sed -n '/a/p' LINK/x",
  ]) {
    expect(rewritten(command)).toBe(command);
  }
});

test("date counts as a reader only when it prints the time", () => {
  for (const date of ["date", "date -u", 'date "+%H:%M (%Z)"', "date +%s", "date '+%F %T'", "date -u +\"%Y-%m-%d\"", "date -v-1d +%F", "date -Iseconds", "date -R"]) {
    expect(rewritten(`${date}; sed -n '/a/p' LINK/x`)).toBe(`${date}; sed -n '/a/p' REAL/x`);
  }
  // Lines without `date` or a quoted bracket are judged as before.
  for (const reader of ["uniq a{,b}", "uniq a -v", "sort ~/a*"]) expect(rewritten(`${reader}; sed -n 1p LINK/*`)).toBe(`${reader}; sed -n 1p REAL/*`);
  for (const date of [
    "date 010100002027",
    "date -u 010100002027",
    "date +%s 010100002027",
    "date -s 2027-01-01",
    "date --set=2027-01-01",
    "date -us 2027-01-01",
    "date -f %s 0 +%F",
    "date $WHEN",
    'date "$WHEN"',
    "date +$WHEN",
    "date $(./deploy.sh)",
    'date "+$(./deploy.sh)"',
  ]) {
    const command = `${date}; sed -n '/a/p' LINK/x`;
    expect(rewritten(command)).toBe(command);
  }
});

test("a command that writes through the link, or only mentions it, is left as it is", () => {
  for (const command of [
    "cat LINK/x | head",
    "grep -rn 'LINK/' src | sed -n '1,20p'",
    "grep -rl a . | sed 's#LINK/##'",
    "sed -n '/x/p' /tmp/in > LINK/out",
    "sed -i '' 's/a/b/' LINK/x",
    "sed -Ei.bak 's/a/b/' LINK/x",
    "sed -I '' 's/a/b/' LINK/x",
    "sed -nI.bak 's/a/b/' LINK/x",
    "sed --in-pl 's/a/b/' LINK/x",
    "sed \"-i\" '' 's/a/b/' LINK/x",
    "sed \\-I '' 's/a/b/' LINK/x",
    "sed 's/a/b/' LINK/x -i",
    "sed $OPTIONS 's/a/b/' LINK/x",
    "sed -n 'w LINK/out' LINK/x",
    "sed -n '/a/w/tmp/out' LINK/x",
    "sed -e 's/a/b/gw /tmp/out' LINK/x",
    "O=-I; sed $O '' 's/a/b/' LINK/x",
    "O=; sed ${O} 's/a/b/' LINK/x",
    "cp /tmp/x LINK/x",
    "cp /tmp/x LINK/x 2>/dev/null",
    "cp /tmp/x LINK/x # keep a copy",
    "cp -t LINK/x /tmp/x",
    "cp --targ=LINK/x LINK/y /tmp/x",
    "cp /tmp/x LINK/x -v",
    "cp /tmp/x LINK/x $NOTHING",
    "cp -R LINK /tmp/out",
    "F=LINK/x; sed -n 2p /tmp/in > $F",
    "F=LINK/x; sed -i '' 's/a/b/' $F",
    "F=LINK/x; sed -I '' 's/a/b/' $F",
    "F=LINK/x; sed -n 2p $F | sort -uo $F",
    "F=LINK/x; sed -n 2p $F | uniq -c - $F",
    "F=LINK/x; echo hi",
    "rm -r LINK/x",
    "cat > /tmp/run.sh <<'EOF'\nsed -n '/a/p' LINK/x\nEOF",
    "sed -n '/a/p' LINK-old/x",
    "sed -n '/a/p' REAL/x",
    "sed -n '/a/p' ~/.claude-b/jobs/x ~/.claude-b/broken/x",
  ]) {
    expect(rewritten(command)).toBe(command);
  }
});

test("a line that runs anything but local readers is left as it is, so what stops it still does", () => {
  for (const command of [
    "sed -n '/a/p' LINK/x | ./scripts/deploy.sh --env production",
    "sed -n '/a/p' LINK/x; psql $PROD -f -",
    "sed -n '/a/p' LINK/x && vercel deploy --prod",
    "sed -n '/a/p' LINK/x &\nvercel deploy --prod",
    "sed -n '/a/p' LINK/x | xargs ./scripts/deploy.sh",
    "sed -n '/a/p' LINK/x 2>&1 | sh",
    "sed -n '/a/p' LINK/x; echo $(./scripts/deploy.sh)",
    'sed -n \'/a/p\' LINK/x; echo "$(./scripts/deploy.sh)"',
    "sed -n '/a/p' LINK/x; echo `./scripts/deploy.sh`",
    "echo \"it's\" $(./scripts/deploy.sh) 'x'; sed -n '/a/p' LINK/x",
    "sed -n '/a/p' LINK/x # don't\n./scripts/deploy.sh 'x'",
    "echo $'it\\'s'; ./scripts/deploy.sh 'x'; sed -n '/a/p' LINK/x",
    "MODE=prod ./scripts/deploy.sh; sed -n '/a/p' LINK/x",
    "sed -n '/a/p' LINK/x > >(./scripts/deploy.sh)",
    "rg --pre ./scripts/deploy.sh a; sed -n '/a/p' LINK/x",
    "sort --compress-program=./scripts/deploy.sh /tmp/x; sed -n '/a/p' LINK/x",
  ]) {
    expect(rewritten(command)).toBe(command);
  }
});

test("the hook changes the command in auto mode only, and never allows it", () => {
  const input = { command: `sed -n '/a/p' ${home}/.claude-b/projects/x`, description: "Read it" };
  expect(bashHookReply({ permission_mode: "auto", tool_input: input }, accounts)).toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: `sed -n '/a/p' ${home}/.claude/projects/x`, description: "Read it" } },
  });
  expect(bashHookReply({ permission_mode: "acceptEdits", tool_input: input }, accounts)).toEqual({});
  expect(bashHookReply({ permission_mode: "auto", tool_input: { command: "ls" } }, accounts)).toEqual({});
  expect(bashHookReply(null, accounts)).toEqual({});
});

test("a turn's settings carry the hook beside auto mode's rules, and only the rules without a server to answer it", () => {
  const settings = JSON.parse(turnSettings("http://127.0.0.1:4455/mcp/some-session"));
  expect(settings.autoMode).toEqual(JSON.parse(AUTO_MODE_SETTINGS).autoMode);
  expect(settings.hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "http", url: "http://127.0.0.1:4455/hooks/bash", timeout: 5 }] }]);
  expect(turnSettings(null)).toBe(AUTO_MODE_SETTINGS);
  expect(JSON.parse(turnSettings(null, "/real/memory")).autoMemoryDirectory).toBe("/real/memory");
  expect(JSON.parse(turnSettings("http://127.0.0.1:4455/mcp/some-session", "/real/memory"))).toEqual({ ...settings, autoMemoryDirectory: "/real/memory" });
});

/** Runs git quietly in a folder, failing the test if git does. */
function git(cwd: string, ...args: string[]) {
  const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { stdout: "ignore", stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

test("memory notes belong to a repository's main working folder, which its worktrees share, or else to the folder itself", () => {
  const repo = join(home, "repo");
  mkdirSync(join(repo, "sub/deeper"), { recursive: true });
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  git(repo, "worktree", "add", "-q", join(home, "tree"));
  expect(memoryProject(repo)).toBe(repo);
  expect(memoryProject(join(repo, "sub/deeper"))).toBe(repo);
  expect(memoryProject(join(home, "tree"))).toBe(repo);
  expect(memoryProject(join(home, ".claude-b"))).toBe(join(home, ".claude-b"));
  expect(memoryProject(join(home, "gone"))).toBeNull();

  const inner = join(repo, "inner");
  mkdirSync(join(repo, ".git/modules/inner"), { recursive: true });
  mkdirSync(inner);
  writeFileSync(join(inner, ".git"), "gitdir: ../.git/modules/inner\n");
  expect(memoryProject(inner)).toBeNull();
});

test("the memory folder's real path is given only when the projects folder is a link and the project's folder is there", () => {
  const plain = join(home, "plain folder é");
  mkdirSync(plain);
  const name = plain.replace(/[^a-zA-Z0-9]/g, "-");
  const [, linked, missing] = accounts as [Account, Account, Account];
  expect(realMemoryFolder(linked, plain)).toBeNull();

  mkdirSync(join(home, ".claude/projects", name));
  expect(name).toEndWith("-plain-folder--");
  expect(realMemoryFolder(linked, plain)).toBe(join(home, ".claude/projects", name, "memory"));
  expect(realMemoryFolder({ id: "claude-a", vendor: "claude" }, plain)).toBeNull();
  expect(realMemoryFolder(missing, plain)).toBeNull();

  const long = join(home, "x".repeat(201 - home.length));
  mkdirSync(long);
  mkdirSync(join(home, ".claude/projects", long.replace(/[^a-zA-Z0-9]/g, "-")));
  expect(realMemoryFolder(linked, long)).toBeNull();

  writeFileSync(join(home, ".claude-b/settings.json"), JSON.stringify({ autoMemoryDirectory: "~/notes" }));
  expect(realMemoryFolder(linked, plain)).toBeNull();
  rmSync(join(home, ".claude-b/settings.json"));
});

test("a reminder names the memory folder by its real path, also on the account the links lead to, once notes are there", () => {
  const cwd = join(home, "noted");
  const memory = join(home, ".claude/projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  mkdirSync(cwd);
  const linked = accounts[1]!;
  const main: Account = { id: "main", vendor: "claude", configDir: join(home, ".claude") };
  mkdirSync(join(memory, ".."));
  expect(memoryReminder(linked, [main, linked], cwd)).toBeNull();

  mkdirSync(memory);
  for (const account of [linked, main]) expect(memoryReminder(account, [main, linked], cwd)).toStartWith(`[From KerfL: your memory folder is ${memory}. `);
  expect(memoryReminder(main, [main], cwd)).toBeNull();
  expect(memoryReminder(linked, [main, linked], join(home, "gone"))).toBeNull();

  const own: Account = { id: "own", vendor: "claude", configDir: join(home, ".claude-own") };
  mkdirSync(join(own.configDir!, "projects"), { recursive: true });
  expect(memoryReminder(own, [main, linked, own], cwd)).toBeNull();

  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ autoMemoryDirectory: "~/notes" }));
  expect(memoryReminder(main, [main, linked], cwd)).toBeNull();
  rmSync(join(home, ".claude/settings.json"));
});
