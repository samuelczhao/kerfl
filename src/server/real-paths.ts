import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Account } from "./types.ts";

interface Link {
  link: string;
  real: string;
}

interface Word {
  text: string;
  at: number;
}

/** Commands that only read local files or print, `cp` aside, whose copy goes where the command says as before. */
const LOCAL_READERS = new Set(
  "sed cp cat head tail grep egrep fgrep rg wc sort uniq cut tr nl ls jq diff cd pwd echo printf basename dirname stat file true".split(" "),
);
const QUOTED = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
/** Joining two outputs, one shell word with its quotes, or one character that ends a command or redirects it. */
const TOKEN = /\d*>&\d|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\|;&<>])+|[|;&<>\n]/g;
const WRITES_TO_OPERANDS = /^(-[a-zA-Z]*[it]|--in-place|--target)/;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const CHANGES_FILES = /\bcp\s|>(?!\s*\/dev\/null|&\d)/;

/** The links directly inside an account's folder, such as `~/.claude-b/projects`, and where each one leads. */
function linksIn(folder: string): Link[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isSymbolicLink()) return [];
      const link = join(folder, entry.name);
      try {
        const real = realpathSync(link);
        return /^[\w./-]+$/.test(real) ? [{ link, real }] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/**
 * The words of a line, one list per simple command, leaving out the files it is redirected to. Null for a line
 * with a comment, heredoc, subshell or command substitution, which could hide a command.
 */
function simpleCommands(line: string): Word[][] | null {
  const outsideQuotes = line.replace(QUOTED, (part) => (part.startsWith("'") ? "'" : part));
  if (/<<|[(`]|\$'/.test(outsideQuotes)) return null;
  const commands: Word[][] = [[]];
  let redirected = false;
  for (const { 0: text, index: at } of line.matchAll(TOKEN)) {
    const words = commands.at(-1)!;
    if (/^\d*>&\d$/.test(text)) continue;
    if (/^[|;&\n]$/.test(text)) {
      commands.push([]);
      redirected = false;
    } else if (text === "<" || text === ">") {
      if (/^\d+$/.test(words.at(-1)?.text ?? "")) words.pop();
      redirected = true;
    } else if (redirected) redirected = false;
    else if (text.startsWith("#")) return null;
    else words.push({ text, at });
  }
  return commands;
}

/** The words `sed` only reads, or all but the last of `cp`'s, which is where it copies to. */
function readOperands([program, ...operands]: Word[]): Word[] {
  if (operands.some(({ text }) => WRITES_TO_OPERANDS.test(text))) return [];
  if (program?.text === "sed") return operands;
  return program?.text === "cp" ? operands.slice(0, -1) : [];
}

/**
 * `line` with the files that `sed` and `cp` read named by their real path instead of through a link in an
 * account's folder. Accounts can share one `projects` folder by linking to it, and Claude Code hands its agent
 * paths through that link. It takes those two for edits, and always asks about an edit that a link leads into
 * `.claude`, whatever the rules allow. With the real path it asks nothing.
 *
 * A line that runs anything but local readers is left alone, so that whatever stops it still stops it: when auto
 * mode has flagged a call that a hook then changes, Claude Code has the agent send it again instead of asking.
 */
export function withRealPaths(line: string, accounts: Account[], home = homedir()): string {
  const commands = simpleCommands(line)?.map((words) => {
    const program = words.findIndex(({ text }) => !ASSIGNMENT.test(text));
    return program < 0 ? { assigned: words, run: [] } : { assigned: words.slice(0, program), run: words.slice(program) };
  });
  if (!commands?.every(({ run }) => !run[0] || LOCAL_READERS.has(run[0].text))) return line;
  const read = commands.flatMap(({ run }) => readOperands(run));
  if (read.length === 0) return line;
  const writes = CHANGES_FILES.test(line) || commands.some(({ run }) => run[0]?.text === "sed" && readOperands(run).length === 0);
  if (!writes) read.push(...commands.flatMap(({ assigned }) => assigned));

  const spellings = accounts.flatMap((account) =>
    (account.configDir ? linksIn(account.configDir) : []).flatMap(({ link, real }) => {
      const starts = link.startsWith(`${home}/`) ? ["~", "$HOME", "${HOME}"] : [];
      return [link, ...starts.map((start) => start + link.slice(home.length))].map((path) => ({ path, real }));
    }),
  );
  let result = line;
  for (const { text, at } of read.sort((a, b) => b.at - a.at)) {
    const start = text.match(/^(?:[A-Za-z_]\w*=)?["']?/)![0].length;
    const found = spellings.find(({ path }) => text.startsWith(path, start) && !/[\w.-]/.test(text[start + path.length] ?? ""));
    if (found) result = result.slice(0, at + start) + found.real + result.slice(at + start + found.path.length);
  }
  return result;
}

/** Answers Claude Code's hook before a Bash call: in auto mode, the same command with real paths. */
export function bashHookReply(event: unknown, accounts: Account[]): object {
  const { permission_mode: mode, tool_input: input } = (event ?? {}) as { permission_mode?: unknown; tool_input?: Record<string, unknown> };
  if (mode !== "auto" || typeof input?.command !== "string") return {};
  const command = withRealPaths(input.command, accounts);
  return command === input.command ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input, command } } };
}
