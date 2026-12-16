import type { Account } from "./types.ts";

const PASSTHROUGH_ENV = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "SSH_AUTH_SOCK"] as const;

/**
 * The environment a vendor CLI runs in: a small allowlist from this process plus the account's own values.
 * Nothing else is inherited, so a key or login meant for one account never reaches another.
 */
export function childEnv(account: Account, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { TERM: "dumb" };
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return { ...env, ...extra, ...(account.env ?? {}) };
}

export interface LineProcess {
  exitCode: number;
  stderrTail: string;
  aborted: boolean;
}

/** A running command's stdin, left open for more input: `write` returns false once it is closed. */
export interface StdinPipe {
  write(text: string): boolean;
  end(): void;
}

/**
 * Runs a command, feeds it `stdin`, and calls `onLine` for each stdout line as it arrives. Stdin is closed after
 * `stdin` unless `keepStdinOpen` is given, which then receives the pipe and must end it.
 */
export async function runLines(options: {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  signal: AbortSignal;
  onLine(line: string): void;
  keepStdinOpen?(pipe: StdinPipe): void;
}): Promise<LineProcess> {
  const proc = Bun.spawn(options.cmd, {
    cwd: options.cwd,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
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
  for await (const chunk of proc.stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) options.onLine(line);
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) options.onLine(buffer.trim());

  const exitCode = await proc.exited;
  endPipe();
  options.signal.removeEventListener("abort", onAbort);
  const stderr = await stderrPromise;
  return { exitCode, stderrTail: stderr.slice(-2000), aborted };
}

/** One line describing a tool call's input: its command, path or query when it has one, else its JSON. */
export function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const asked = Array.isArray(record.questions) ? (record.questions[0] as { question?: unknown } | undefined)?.question : undefined;
  if (typeof asked === "string") return truncate(asked, 240);
  if (typeof record.plan === "string") return truncate(record.plan.split("\n").find((line) => line.trim()) ?? "", 240);
  const key = ["command", "file_path", "pattern", "url", "description", "prompt", "query"].find((name) => typeof record[name] === "string");
  return truncate(key ? String(record[key]) : JSON.stringify(record), 240);
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
