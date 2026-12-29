import { startOrTake, type Command } from "./early.ts";
import { hideSecrets } from "./secrets.ts";
import type { Account } from "./types.ts";

const PASSTHROUGH_ENV = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "SSH_AUTH_SOCK"] as const;

/**
 * The environment a vendor CLI runs in: a small allowlist from this process plus the account's own values.
 * Nothing else is inherited, so a key or login meant for one account never reaches another.
 * @throws {Error} when one of those values was not looked up yet (see `withSecrets`), rather than run without it.
 */
export function childEnv(account: Account, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { TERM: "dumb" };
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  for (const [name, value] of Object.entries(account.env ?? {})) {
    if (typeof value !== "string") throw new Error(`${name} of the account "${account.label ?? account.id}" was not looked up.`);
  }
  return { ...env, ...extra, ...(account.env as Record<string, string> | undefined) };
}

export interface LineProcess {
  exitCode: number;
  stderrTail: string;
  aborted: boolean;
  /** Set when the run was over before its process was: settles once that has exited. */
  leaving?: Promise<unknown>;
}

/** A running command's stdin, left open for more input: `write` returns false once it is closed. */
export interface StdinPipe {
  write(text: string): boolean;
  end(): void;
}

const LINGER_MS = 60_000;
const STOP_GRACE_MS = 10_000;

/**
 * Runs a command, feeds it `stdin`, and calls `onLine` for each stdout line as it arrives. Stdin is closed after
 * `stdin` unless `keepStdinOpen` is given, which then receives the pipe and must end it. Once `finished` returns
 * true the run counts as over: the process is left to exit on its own (and stopped if it is still there a minute
 * later), so a slow shutdown does not hold up the caller. Once `cutOff` returns true the process is stopped
 * instead, and the run is over when it has exited, so nothing it leaves behind is still being written.
 * The secrets KerfL looked up for its accounts are taken out of everything the command prints.
 */
export async function runLines(options: Command & {
  stdin: string;
  signal: AbortSignal;
  onLine(line: string): void;
  keepStdinOpen?(pipe: StdinPipe): void;
  finished?(): boolean;
  cutOff?(): boolean;
}): Promise<LineProcess> {
  const proc = startOrTake(options);
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    proc.kill("SIGTERM");
  };
  if (options.signal.aborted) onAbort();
  else options.signal.addEventListener("abort", onAbort, { once: true });

  proc.stdin.write(options.stdin);
  let pipeOpen = Boolean(options.keepStdinOpen);
  const endPipe = () => {
    if (!pipeOpen) return;
    pipeOpen = false;
    try {
      void proc.stdin.end();
    } catch {}
  };
  if (options.keepStdinOpen) {
    proc.stdin.flush();
    options.keepStdinOpen({
      write(text) {
        if (!pipeOpen) return false;
        try {
          proc.stdin.write(text);
          proc.stdin.flush();
          return true;
        } catch {
          return false;
        }
      },
      end: endPipe,
    });
  } else {
    await proc.stdin.end();
  }

  const stderrPromise = new Response(proc.stderr).text();
  const decoder = new TextDecoder();
  let buffer = "";
  let finishedEarly = false;
  read: for await (const chunk of proc.stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) options.onLine(hideSecrets(line));
      if (options.cutOff?.()) {
        proc.kill("SIGTERM");
        const force = setTimeout(() => proc.kill("SIGKILL"), STOP_GRACE_MS);
        const exitCode = await proc.exited;
        clearTimeout(force);
        endPipe();
        options.signal.removeEventListener("abort", onAbort);
        return { exitCode, stderrTail: "", aborted };
      }
      if (options.finished?.()) {
        finishedEarly = true;
        break read;
      }
      newline = buffer.indexOf("\n");
    }
  }
  if (finishedEarly) {
    endPipe();
    options.signal.removeEventListener("abort", onAbort);
    const linger = setTimeout(() => proc.kill("SIGTERM"), LINGER_MS);
    void proc.exited.then(() => clearTimeout(linger));
    return { exitCode: 0, stderrTail: "", aborted, leaving: proc.exited };
  }
  if (buffer.trim()) options.onLine(hideSecrets(buffer.trim()));

  const exitCode = await proc.exited;
  endPipe();
  options.signal.removeEventListener("abort", onAbort);
  const stderr = hideSecrets(await stderrPromise);
  return { exitCode, stderrTail: stderr.slice(-2000), aborted };
}

const CHANGE_CHARS = 6000;
const CHANGE_CONTEXT = 2;

/**
 * What a tool call's input says beyond its summary: the agent's own description of the call, and for a file
 * edit the lines it removes ("-") and adds ("+") with a little unchanged context (" ").
 */
export function toolDetail(name: string, input: unknown): { title?: string; change?: string } {
  if (!input || typeof input !== "object") return {};
  const record = input as Record<string, unknown>;
  const detail: { title?: string; change?: string } = {};
  if (typeof record.description === "string" && name === "Bash") detail.title = truncate(record.description, 160);
  const edits = name === "Edit" ? [record] : name === "MultiEdit" && Array.isArray(record.edits) ? (record.edits as Record<string, unknown>[]) : [];
  const lines = edits.flatMap((edit) => lineChange(String(edit.old_string ?? ""), String(edit.new_string ?? "")));
  if (name === "Write" && typeof record.content === "string") lines.push(...record.content.replace(/\n$/, "").split("\n").map((line) => `+${line}`));
  if (lines.length > 0) detail.change = truncate(lines.join("\n"), CHANGE_CHARS);
  return detail;
}

const DIFF_MAX_LINES = 400;

/**
 * The lines that differ between two texts, matched by longest common subsequence, with unchanged lines more
 * than a little way from any change left out. Texts too long to match line by line show as removed then added.
 */
function lineChange(before: string, after: string): string[] {
  const old = before.split("\n");
  const now = after.split("\n");
  if (old.length > DIFF_MAX_LINES || now.length > DIFF_MAX_LINES) return [...old.map((line) => `-${line}`), ...now.map((line) => `+${line}`)];
  const common = Array.from({ length: old.length + 1 }, () => new Array<number>(now.length + 1).fill(0));
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = now.length - 1; j >= 0; j--) {
      common[i]![j] = old[i] === now[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length || j < now.length) {
    if (i < old.length && j < now.length && old[i] === now[j]) {
      lines.push(` ${old[i++]}`);
      j++;
    } else if (i < old.length && (j === now.length || common[i + 1]![j]! >= common[i]![j + 1]!)) {
      lines.push(`-${old[i++]}`);
    } else {
      lines.push(`+${now[j++]}`);
    }
  }
  const near = lines.map((_, index) => lines.slice(Math.max(0, index - CHANGE_CONTEXT), index + CHANGE_CONTEXT + 1).some((line) => line[0] !== " "));
  return lines.filter((_, index) => near[index]);
}

/** One line describing a tool call's input: its command, path or query when it has one, else its JSON. */
export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const asked = Array.isArray(record.questions) ? (record.questions[0] as { question?: unknown } | undefined)?.question : undefined;
  if (typeof asked === "string") return truncate(asked, 240);
  if (typeof record.plan === "string") return truncate(record.plan.split("\n").find((line) => line.trim()) ?? "", 240);
  const key = SUMMARY_KEYS.find((name) => typeof record[name] === "string" && record[name]);
  const firstText = Object.values(record).find((value): value is string => typeof value === "string" && value.trim() !== "");
  return truncate(key ? String(record[key]) : (firstText ?? JSON.stringify(record)), 240);
}

/** The input fields that say what a tool call is about, in the order to look for them. */
const SUMMARY_KEYS = [
  "command",
  "file_path",
  "notebook_path",
  "pattern",
  "url",
  "skill",
  "description",
  "prompt",
  "query",
  "title",
  "subject",
  "name",
  "path",
];

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
