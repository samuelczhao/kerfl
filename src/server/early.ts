export interface Command {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  /** The vendor's id of the conversation the command reads when it starts and then adds to. */
  conversation?: string | null;
}

const start = ({ cmd, cwd, env }: Command) => Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
type Process = ReturnType<typeof start>;

const KEPT_MS = 120_000;
const STOP_GRACE_MS = 10_000;

/** At most one, for whichever message is being typed, so that drafts left in several sessions do not each hold a process. */
let early: { proc: Process; key: string; conversation?: string | null; timer?: ReturnType<typeof setTimeout> } | null = null;

const hasEnded = (proc: Process) => proc.exitCode !== null || proc.signalCode !== null;
const keyOf = ({ cmd, cwd, env }: Command) => JSON.stringify([cmd, cwd, Object.entries(env).sort()]);

/**
 * Starts a command before its input is known, so that its slow start is over by the time `startOrTake` is asked for
 * exactly the same one. It is stopped when that has not happened two minutes after the last call for it.
 */
export function startEarly(command: Command): void {
  const key = keyOf(command);
  if (early?.key !== key || hasEnded(early.proc)) {
    stopEarly();
    early = { proc: start(command), key, conversation: command.conversation };
  }
  clearTimeout(early.timer);
  early.timer = setTimeout(stopEarly, KEPT_MS);
}

/**
 * The process already started for exactly this command, or a new one. A new one for the same conversation adds to it
 * what the one started early has not read, so that one is stopped.
 */
export function startOrTake(command: Command): Process {
  if (early?.key !== keyOf(command) || hasEnded(early.proc)) {
    if (command.conversation && early?.conversation === command.conversation) stopEarly();
    return start(command);
  }
  const { proc, timer } = early;
  clearTimeout(timer);
  early = null;
  return proc;
}

/** Stops the process started early, if it was not taken. */
export function stopEarly(): void {
  if (!early) return;
  const { proc, timer } = early;
  clearTimeout(timer);
  early = null;
  proc.kill("SIGTERM");
  const force = setTimeout(() => proc.kill("SIGKILL"), STOP_GRACE_MS);
  void proc.exited.then(() => clearTimeout(force));
}
