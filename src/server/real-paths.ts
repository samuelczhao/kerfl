import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Account } from "./types.ts";

interface Link {
  link: string;
  real: string;
}

interface Word {
  text: string;
  at: number;
  /** Set when only a path inside the link counts, not the link itself. */
  inside?: true;
}

/** One simple command: the variables it sets, and the program with its operands. */
interface Command {
  assigned: Word[];
  run: Word[];
}

/** Commands that only read local files or print, `cp` aside, whose copy goes where the command says as before. */
const LOCAL_READERS = new Set(
  "sed cp cat head tail grep egrep fgrep rg wc sort uniq cut tr nl ls jq diff cd pwd echo printf date basename dirname stat file true".split(" "),
);
/** What `date` may be given to print a time. Anything else could set the Mac's clock. */
const DATE_PRINTS = /^(?:-[uR]|-I[a-z]*|-v[-+]?\d+[a-zA-Z]|["']?\+[^$]*)$/;
/** Options that have a local reader run another program, set a variable of the shell or, for `file`, write its list of file types. */
const DOES_MORE: Record<string, RegExp> = {
  rg: /^--(pre|hostname-bin)(=|$)/,
  sort: /^--co/,
  printf: /^-v/,
  file: /^-(-co|[a-zA-Z]*C)/,
};
const QUOTED = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
/**
 * What may run a command inside double quotes: a backtick, any `$` but that of a plain variable or `$?` or one that
 * stands for itself, and a line that goes on after a backslash, which could take a `$` and its bracket apart.
 */
const MAY_RUN_IN_QUOTES = /`|\\\n|\$(?!\{\w+\}|\w+(?![\w[])|[?"/\s|)]|$)/;
/** The same once nothing is left in single quotes. */
const DOUBLE_QUOTED = /\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"/g;
/** Joining two outputs, one shell word with its quotes, or one character that ends a command or redirects it. */
const TOKEN = /\d*>&\d|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\|;&<>])+|[|;&<>\n]/g;
/**
 * Words that make `sed` edit its files, `cp` take its target first and `sort` write a file, shortened options too.
 * For `sed` that includes a `w` in its script, whose file Claude Code does not check.
 */
const WRITES: Record<string, RegExp> = {
  sed: /^-(-i|[a-zA-Z]*[iI])|(^(-\w*e)?|[\s;{}\d$/,!gpI])w(\s+\S|[/.])/,
  cp: /^-(-t|[a-zA-Z]*t)/,
  sort: /^-(-o|[a-zA-Z]*o)/,
};
/** A word that is all variable, such as `$F` or `"${F}"`, and so may turn out to be an option or nothing. */
const VARIABLE = /^"?\$\{?(?!HOME\b)(\w*)[^/]*$/;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const SED_ADDRESS = String.raw`(?:/(?:\\.|[^/\\\n])*/|\+?\d+|\$)`;
const SED_PRINT = `(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?!?)?[pdq=]`;
/** No `[` in a substitution: `sed` takes a slash inside one as part of the pattern, so it would end elsewhere than here. */
const SED_REPLACE = String.raw`(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?!?)?s/(?:\\.|[^/\\\n])*/(?:\\.|[^/\\\n])*/[gp\d]*`;
/** A `sed` script that only prints, skips and replaces what it prints, so that no `w` in it can be a command. */
const SED_PRINTS = new RegExp(`^${SED_PRINT}(?:;${SED_PRINT})*$`);
const SED_PRINTS_REPLACED = new RegExp(`^(?!.*\\[)(?:${SED_PRINT}|${SED_REPLACE})(?:;(?:${SED_PRINT}|${SED_REPLACE}))*$`);
const CHANGES_FILES = /\bcp\s|>(?!(?:\s*\/dev\/null|&\d)(?:[\s;|&]|$))/;
/** An option as it is written, with nothing in it for the shell to work out. */
const PLAIN_OPTION = /^-(?:-?[\w=.,:+-]+)?$/;
/**
 * A word that the shell hands on as one word that is no option: all of it in quotes, or a path with no pattern in it.
 * The home folder at its start is the only variable it may hold. The plus sign is for what `date` prints.
 */
const PLAIN_OPERAND =
  /^\+?(?:'(?!-)[^']*'|"(?!-)(?:\$(?:HOME|\{HOME\})\/)?(?:\\[^$]|[^"\\$])*"|(?:[\w./~]|(?<=\+)%|\$(?:HOME|\{HOME\})\/)[^'"\\$*?[{]*)$/;
/** What a shell's own `printf` can be led to run although it stands in single quotes. */
const RUNS_IN_SINGLE_QUOTES = /^\+?'[^]*(?:\$\(|`|%n)/;

/** `path` with its links followed, as far as it exists. */
export function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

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

/** A line without what is in its single quotes, where nothing means anything to the shell. */
const withoutSingleQuoted = (line: string) => line.replace(QUOTED, (part) => (part.startsWith("'") ? "'" : part));

/** Whether a line has a bracket in double quotes, where it is only text as long as nothing else in them runs a command. */
function hasQuotedBracket(line: string): boolean {
  const text = withoutSingleQuoted(line);
  return !MAY_RUN_IN_QUOTES.test(text) && (text.match(DOUBLE_QUOTED) ?? []).some((part) => part.startsWith('"') && part.includes("("));
}

/**
 * The words of a line, one list per simple command, leaving out the files it is redirected to. Null for a line
 * with a comment, heredoc, subshell or command substitution, which could hide a command.
 */
function simpleCommands(line: string): Word[][] | null {
  const text = withoutSingleQuoted(line);
  const withoutBrackets = () => text.replace(DOUBLE_QUOTED, (part) => (part.startsWith('"') ? part.replaceAll("(", "") : part));
  const outsideQuotes = hasQuotedBracket(line) ? withoutBrackets() : text;
  if (/<<|[(`]|\$'|\$\{[\s|]|@P\}/.test(outsideQuotes)) return null;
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

const withoutQuotes = ({ text }: Word) => text.replace(/["'\\]/g, "");
const isOption = (word: Word) => /^-./.test(withoutQuotes(word));

/** The variables a line sets to a plain value, one that is neither empty nor an option. */
function plainVariables(assigned: Word[]): Set<string> {
  return new Set(assigned.flatMap(({ text }) => text.match(/^(\w+)=["']?(?:[\w./~]|\$\{?HOME\b)/)?.[1] ?? []));
}

/** Whether a local reader may write to a file it is given, `cp`'s target aside. */
function mayWrite([program, ...operands]: Word[], plain: Set<string>): boolean {
  if (program?.text === "uniq") return operands.filter((word) => !isOption(word)).length > 1;
  const writes = WRITES[program?.text ?? ""];
  if (!writes) return false;
  return operands.some((word) => {
    const variable = word.text.match(VARIABLE)?.[1];
    return writes.test(withoutQuotes(word)) || (variable !== undefined && !plain.has(variable));
  });
}

/** Whether a command is a local reader and used as one. */
function isLocalReader([program, ...operands]: Word[]): boolean {
  if (!program) return true;
  if (!LOCAL_READERS.has(program.text)) return false;
  if (program.text === "date") return operands.every(({ text }) => DATE_PRINTS.test(text));
  const runs = DOES_MORE[program.text];
  return !runs || !operands.some((word) => runs.test(withoutQuotes(word)));
}

/** A `sed` script as `sed` gets it from the shell, or null when that depends on a variable or on more than one quote. */
function sedScript(text: string): string | null {
  if (/^[\d,;pdq=]+$/.test(text)) return text;
  const single = text.match(/^'([^']*)'$/)?.[1];
  if (single !== undefined) return single;
  const double = text.match(/^"((?:\\[\s\S]|[^"\\])*)"$/)?.[1];
  if (double === undefined || /\$(?!\/|$)/.test(double.replace(/\\[\s\S]/g, ""))) return null;
  return double.replace(/\\([\\$"`])/g, "$1");
}

/** Whether a `sed` command is seen to only print: its options are known ones, and so is all that its scripts do. */
function sedOnlyPrints(operands: Word[]): boolean {
  let scriptNext = false;
  let hasScript = false;
  for (const word of operands) {
    if (!scriptNext && /^-(?:[nEru]+e?|e)$/.test(word.text)) {
      scriptNext = word.text.endsWith("e");
    } else if (scriptNext || !hasScript) {
      const script = sedScript(word.text);
      if (script === null || !(SED_PRINTS.test(script) || SED_PRINTS_REPLACED.test(script))) return false;
      hasScript = true;
      scriptNext = false;
    } else if (!PLAIN_OPERAND.test(word.text)) return false;
  }
  return true;
}

/**
 * Whether a line of local readers is plain enough to take it for one that only reads: no `cp`, no variable set, no file
 * but `/dev/null` behind `>` and none behind `<`, and every word a plain option or a plain operand, a `sed` script that only prints
 * aside.
 */
function onlyReads(line: string, commands: Command[]): boolean {
  if (CHANGES_FILES.test(line) || line.includes("\\\n") || line.replace(QUOTED, "").includes("<")) return false;
  return commands.every(({ assigned, run }) => {
    const [program, ...operands] = run;
    if (assigned.length > 0 || program?.text === "cp" || mayWrite(run, new Set())) return false;
    if (operands.some(({ text }) => RUNS_IN_SINGLE_QUOTES.test(text))) return false;
    if (program?.text === "sed") return sedOnlyPrints(operands);
    // `uniq` writes to a second file, and takes even an option for one after its first file or after `--`.
    if (program?.text === "uniq" && operands.some((word, at) => word.text === "--" || (!isOption(word) && at < operands.length - 1))) return false;
    return operands.every(({ text }) => PLAIN_OPTION.test(text) || PLAIN_OPERAND.test(text));
  });
}

/**
 * The files `sed` reads, or all but the last of `cp`'s, which is where it copies to. `cp` may copy a link as a link
 * and names the copy after it, so for `cp` the link itself does not count.
 */
function readOperands([program, ...operands]: Word[]): Word[] {
  if (program?.text === "sed") return operands;
  if (program?.text !== "cp") return [];
  return operands.filter((word) => !isOption(word)).slice(0, -1).map((word) => ({ ...word, inside: true }));
}

/**
 * `line` with the files that `sed` and `cp` read named by their real path instead of through a link in an
 * account's folder. Accounts can share one `projects` folder by linking to it, and Claude Code hands its agent
 * paths through that link. It takes those two for edits, and always asks about an edit that a link leads into
 * `.claude`, whatever the rules allow. With the real path it asks nothing.
 *
 * A line that runs anything but local readers is left alone, so that whatever stops it still stops it: when auto
 * mode has flagged a call that a hook then changes, Claude Code has the agent send it again instead of asking.
 * One with `date` or a bracket in double quotes is changed only when each of its words is plain, see `onlyReads`.
 *
 * This reads the line as well as it can and is no guard: it allows nothing, and Claude Code and auto mode judge the
 * line it hands on.
 */
export function withRealPaths(line: string, accounts: Account[], home = homedir()): string {
  const commands = simpleCommands(line)?.map((words): Command => {
    const program = words.findIndex(({ text }) => !ASSIGNMENT.test(text));
    return program < 0 ? { assigned: words, run: [] } : { assigned: words.slice(0, program), run: words.slice(program) };
  });
  if (!commands?.every(({ run }) => isLocalReader(run))) return line;
  if ((hasQuotedBracket(line) || commands.some(({ run }) => run[0]?.text === "date")) && !onlyReads(line, commands)) return line;
  const assigned = commands.flatMap((command) => command.assigned);
  const plain = plainVariables(assigned);
  const readOnly = commands.filter(({ run }) => !mayWrite(run, plain));
  const read = readOnly.flatMap(({ run }) => readOperands(run));
  if (read.length === 0) return line;
  if (readOnly.length === commands.length && !CHANGES_FILES.test(line)) read.push(...assigned);

  const spellings = accounts.flatMap((account) =>
    (account.configDir ? linksIn(account.configDir) : []).flatMap(({ link, real }) => {
      const starts = link.startsWith(`${home}/`) ? ["~", "$HOME", "${HOME}"] : [];
      return [link, ...starts.map((start) => start + link.slice(home.length))].map((path) => ({ path, real }));
    }),
  );
  let result = line;
  for (const { text, at, inside } of read.sort((a, b) => b.at - a.at)) {
    const start = text.match(/^(?:[A-Za-z_]\w*=)?["']?/)![0].length;
    const found = spellings.find(({ path }) => {
      const next = text[start + path.length] ?? "";
      return text.startsWith(path, start) && (inside ? next === "/" : !/[\w.-]/.test(next));
    });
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

/**
 * The folder Claude Code keeps a session's memory notes for: the main working folder of the repository that holds
 * `cwd`, which its linked worktrees share, or `cwd` itself outside a repository. Null when that is unclear, as for a
 * submodule.
 */
export function memoryProject(cwd: string): string | null {
  let folder: string;
  try {
    folder = realpathSync(cwd);
  } catch {
    return null;
  }
  for (let at = folder; ; at = dirname(at)) {
    const dotGit = join(at, ".git");
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return at;
      try {
        const gitFolder = resolve(at, readFileSync(dotGit, "utf8").match(/^gitdir: (.+)$/m)![1]!);
        const common = realpathSync(resolve(gitFolder, readFileSync(join(gitFolder, "commondir"), "utf8").trim()));
        return basename(common) === ".git" ? dirname(common) : null;
      } catch {
        return null;
      }
    }
    if (at === dirname(at)) return folder;
  }
}

/** Claude Code shortens a longer project name and adds a hash, which this leaves to it. */
const LONGEST_PROJECT_NAME = 200;

/**
 * The real path of a session's memory folder when the account's `projects` folder is a link, for Claude Code's
 * `autoMemoryDirectory` setting. Told the link's path, the agent writes its notes through the link, and Claude Code
 * asks before every edit through a link into a `.claude` folder, whatever the rules allow. Told the real path, it
 * writes the same files and asks nothing.
 *
 * Null, which leaves the setting out, when there is no link, the user chose a memory folder in their own settings,
 * or the project's folder is not where it should be, so that a misjudged name never starts notes in a new folder.
 */
export function realMemoryFolder({ configDir }: Account, cwd: string): string | null {
  const projects = configDir ? linkedProjects(configDir) : null;
  return projects ? memoryFolderIn(projects, configDir!, cwd) : null;
}

/** Where an account folder's `projects` leads when it is a link, else null. */
function linkedProjects(configDir: string): string | null {
  return linksIn(configDir).find(({ link }) => link === join(configDir, "projects"))?.real ?? null;
}

function memoryFolderIn(projects: string, configDir: string, cwd: string): string | null {
  const project = choseMemoryFolder(configDir) ? null : memoryProject(cwd);
  if (!project) return null;
  const name = project.replace(/[^a-zA-Z0-9]/g, "-");
  const folder = join(projects, name);
  return name.length <= LONGEST_PROJECT_NAME && existsSync(folder) ? join(folder, "memory") : null;
}

/**
 * Names a session's memory folder again by its real path, for a conversation that was summarized. The summary may
 * name the folder through the link of an account the session ran on before, and the agent goes by that rather than by
 * its settings, so each note it writes there is asked about. The session's account may be the one the links lead to,
 * which needs no setting of its own.
 *
 * Null when no account reaches the folder through a link, there are no notes in it yet, or `realMemoryFolder` would
 * leave the folder to Claude Code for another reason.
 */
export function memoryReminder(account: Account, accounts: Account[], cwd: string): string | null {
  const configDir = account.configDir ?? join(homedir(), ".claude");
  const projects = realPath(join(configDir, "projects"));
  if (!accounts.some((other) => other.configDir && linkedProjects(other.configDir) === projects)) return null;
  const folder = memoryFolderIn(projects, configDir, cwd);
  if (!folder || !existsSync(folder)) return null;
  return (
    `[From KerfL: your memory folder is ${folder}. The summary of this conversation may name it by another path, through a link. ` +
    "Read and write your notes by the path given here only: through the link, the user is asked about each one.]"
  );
}

function choseMemoryFolder(configDir: string): boolean {
  try {
    return "autoMemoryDirectory" in JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
  } catch {
    return false;
  }
}
