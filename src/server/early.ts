import { statSync } from "node:fs";
import { sep } from "node:path";
import { realPath } from "./real-paths.ts";

export interface Command {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  /** The vendor's id of the conversation the command reads when it starts and then adds to; none when it adds to a copy. */
  conversation?: string | null;
  /** The file with the conversation the command reads when it starts. */
  conversationFile?: string | null;
}

const start = ({ cmd, cwd, env }: Command) => Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
type Process = ReturnType<typeof start>;

/** Half of the messages that follow a reply come within 5 minutes of it, a third within 2; waiting 15 adds a tenth. */
const KEPT_MS = 300_000;
const STOP_GRACE_MS = 10_000;

/**
 * At most one, for the message that is most likely to come next, so that sessions left open do not each hold a process.
 * It has no process yet while the one before it on the same conversation is still exiting.
 */
let early: { command: Command; key: string; proc: Process | null; read?: number; timer?: ReturnType<typeof setTimeout> } | null = null;

/** The conversations whose last process has answered but not yet exited, which is when it writes its last lines. */
const leaving = new Map<string, Promise<unknown>>();

const isAlive = (proc: Process) => proc.exitCode === null && proc.signalCode === null;
/** Conversations only ever grow. The time of the file says less: a waiting process sets it anew without writing anything. */
const sizeOf = ({ conversationFile }: Command) => (conversationFile ? statSync(conversationFile, { throwIfNoEntry: false })?.size : undefined);
const keyOf = ({ cmd, cwd, env }: Command) => JSON.stringify([cmd, cwd, Object.entries(env).sort()]);

/** Has the next `startEarly` for the conversation wait until the process that just answered in it is gone. */
export function noteLeaving(conversation: string, exited: Promise<unknown>): void {
  leaving.set(conversation, exited);
  void exited.then(() => {
    if (leaving.get(conversation) === exited) leaving.delete(conversation);
  });
}

/**
 * Starts a command before its input is known, so that its slow start is over by the time `startOrTake` is asked for
 * exactly the same one. It is stopped when that has not happened five minutes after the last call for it.
 */
export function startEarly(command: Command): void {
  if (!isReady(command) && !(early && !early.proc && early.key === keyOf(command))) {
    stopEarly();
    const next: NonNullable<typeof early> = { command, key: keyOf(command), proc: null };
    const begin = () => {
      if (early !== next) return;
      next.read = sizeOf(command);
      next.proc = start(command);
    };
    early = next;
    const exiting = command.conversation ? leaving.get(command.conversation) : undefined;
    if (exiting) void exiting.then(begin);
    else begin();
  }
  clearTimeout(early!.timer);
  early!.timer = setTimeout(stopEarly, KEPT_MS);
}

/** Whether a process waits for exactly this command, and has read all there is of its conversation. */
function isReady(command: Command): boolean {
  return early?.key === keyOf(command) && early.proc !== null && isAlive(early.proc) && early.read === sizeOf(command);
}

/**
 * The process already started for exactly this command, or a new one. A new one for the same conversation adds to it
 * what the one started early has not read, so that one is stopped.
 */
export function startOrTake(command: Command): Process {
  if (isReady(command)) {
    const { proc, timer } = early!;
    clearTimeout(timer);
    early = null;
    return proc!;
  }
  if (command.conversation && early?.command.conversation === command.conversation) stopEarly();
  return start(command);
}

/** Stops the process started early if it was started in `folder` or in one inside it, which is about to go. */
export function stopEarlyIn(folder: string): void {
  if (early && `${realPath(early.command.cwd)}${sep}`.startsWith(`${realPath(folder)}${sep}`)) stopEarly();
}

/** Stops the process started early, if it was not taken. */
export function stopEarly(): void {
  if (!early) return;
  const { command, proc, timer } = early;
  clearTimeout(timer);
  early = null;
  if (!proc) return;
  if (command.conversation) noteLeaving(command.conversation, proc.exited);
  void end(proc);
}

/**
 * Closing its input lets Claude Code exit by itself: it stops its tool servers, and adds one line to the conversation,
 * its running cost, where a signal has it add three.
 */
async function end(proc: Process): Promise<void> {
  try {
    await proc.stdin.end();
  } catch {}
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (await Promise.race([proc.exited.then(() => true), Bun.sleep(STOP_GRACE_MS)])) return;
    proc.kill(signal);
  }
}
