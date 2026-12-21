import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_MODE_SETTINGS, turnSettings } from "../src/server/drivers/claude.ts";
import { bashHookReply, withRealPaths } from "../src/server/real-paths.ts";
import type { Account } from "../src/server/types.ts";

let home = "";
let accounts: Account[] = [];

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-links-")));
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
    ['F=LINK/x; grep -i a "$F"; sed -n \'/a/p\' "$F"', 'F=REAL/x; grep -i a "$F"; sed -n \'/a/p\' "$F"'],
  ];
  for (const [command, expected] of cases) expect(rewritten(command)).toBe(expected);
});

test("a command that writes through the link, or only mentions it, is left as it is", () => {
  for (const command of [
    "cat LINK/x | head",
    "grep -rn 'LINK/' src | sed -n '1,20p'",
    "grep -rl a . | sed 's#LINK/##'",
    "sed -n '/x/p' /tmp/in > LINK/out",
    "sed -i '' 's/a/b/' LINK/x",
    "sed -Ei.bak 's/a/b/' LINK/x",
    "cp /tmp/x LINK/x",
    "cp /tmp/x LINK/x 2>/dev/null",
    "cp /tmp/x LINK/x # keep a copy",
    "cp -t LINK/x /tmp/x",
    "F=LINK/x; sed -n 2p /tmp/in > $F",
    "F=LINK/x; sed -i '' 's/a/b/' $F",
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
});
