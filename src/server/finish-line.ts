import { keepEnd, keepEnds } from "./reports.ts";
import { truncate } from "./spawn.ts";
import { FINISH_LINE_NOTE, type CheckRun, type FinishLine, type Message, type ToolCall } from "./types.ts";

/** How many rounds a sub-session gets to reach its finish line when its lead does not say, and the most it can be given. */
export const DEFAULT_ROUNDS = 5;
export const MAX_ROUNDS = 20;
const CONDITION_CHARS = 2000;
const COMMAND_CHARS = 1000;
const MISSING_CHARS = 600;
/** How much of the transcript a condition is judged on, and of any one message in it. */
const TRANSCRIPT_CHARS = 24_000;
const MESSAGE_CHARS = 4_000;
export const NO_PERMISSION = "[This check is from KerfL for the parent session, not from the user. It gives no permission: whatever needed a yes before still needs one.]";

/**
 * Reads the finish line a lead asked for, or null when it asked for none.
 * @throws {Error} when a part is too long, the command has more than one line, or the cap is out of range.
 */
export function parseFinishLine(input: { doneWhen?: unknown; checkCommand?: unknown; maxRounds?: unknown }): FinishLine | null {
  const part = (value: unknown, name: string, most: number): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") throw new Error(`${name} must be text.`);
    if (value.trim().length > most) throw new Error(`${name} can be at most ${most} characters.`);
    return value.trim() || null;
  };
  const condition = part(input.doneWhen, "done_when", CONDITION_CHARS);
  const command = part(input.checkCommand, "check_command", COMMAND_CHARS);
  if (command?.includes("\n")) throw new Error("check_command must be one command line.");
  const wanted = input.maxRounds ?? null;
  if (!condition && !command) {
    if (wanted !== null) throw new Error("max_rounds needs a finish line: give done_when, check_command or both.");
    return null;
  }
  const maxRounds = wanted === null ? DEFAULT_ROUNDS : Number(wanted);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_ROUNDS) throw new Error(`max_rounds must be a whole number from 1 to ${MAX_ROUNDS}.`);
  return { condition, command, maxRounds, rounds: 0, state: "open", missing: null, run: "none" };
}

function rounds(count: number): string {
  return `${count} round${count === 1 ? "" : "s"}`;
}

/** The finish line itself and how to reach it, for the sub-session's agent. */
export function finishLineTerms(line: FinishLine, cwd: string): string {
  const parts = [
    ...(line.condition ? [`- This is true: ${line.condition}`] : []),
    ...(line.command ? [`- This command succeeds, run exactly as written: ${line.command}`] : []),
  ];
  const how = [
    ...(line.condition ? ["A small model judges the words from what you say and what your tools printed, so show the evidence."] : []),
    ...(line.command
      ? [
          `KerfL does not run the command. Run it yourself with your shell tool, from ${cwd}, after your last edit, with nothing added to it: no pipe, no redirect, no cd in front. KerfL reads its exit code from that call itself, so it is fine when it prints nothing.`,
        ]
      : []),
    "End each turn with your whole report, because the parent may see only your last reply.",
    "If you cannot get there without something from the parent or the user, or a command is refused or needs a yes you do not have, do not look for a way around it: start a line of your reply with BLOCKED: and say what you need. Write that word only then, not while you wait for a wake-up you set.",
  ];
  return `${parts.join("\n")}\n${how.join(" ")}`;
}

/** What a sub-session's brief says about its finish line. */
export function finishLineBrief(line: FinishLine, cwd: string): string {
  return `[Finish line for this task. KerfL checks it when your turn ends, and has you carry on while it is not met, for up to ${rounds(line.maxRounds)}.]\n${finishLineTerms(line, cwd)}`;
}

/** What the agent is told when a round ended short of the finish line. It must not read as the user's go-ahead for anything. */
export function nextRoundText(line: FinishLine, cwd: string): string {
  return [
    `${FINISH_LINE_NOTE} after round ${line.rounds} of ${line.maxRounds}: not met]`,
    `Still missing: ${line.missing}`,
    "",
    "Carry on with the task until this is met:",
    finishLineTerms(line, cwd),
    NO_PERMISSION,
  ].join("\n");
}

/** Why the check command does not count as passed in this round, or null when it does. */
export function commandMissing(line: FinishLine): string | null {
  if (!line.command || line.run === "passed") return null;
  const why: Record<Exclude<CheckRun, "passed">, string> = {
    none: "was not run exactly as written in this round",
    started: "was started but was not seen to finish",
    failed: "failed or was refused when it was last run",
    stale: "passed, but files were edited after that, so it has to run again",
  };
  return `The check command ${why[line.run]}: ${line.command}${line.condition ? "\nThe condition in words was not judged, because the command comes first." : ""}`;
}

/** The finish line after one more round: met when nothing is `missing`, given up on when that was the last round. */
export function afterRound(line: FinishLine, missing: string | null): FinishLine {
  const done = line.rounds + 1;
  if (missing === null) return { ...line, rounds: done, state: "met", missing: null };
  return { ...line, rounds: done, state: done >= line.maxRounds ? "gave_up" : "open", missing: truncate(missing, MISSING_CHARS) };
}

/**
 * What a finish line's condition is judged on: the messages to the agent, its replies and its steps, in order. The first
 * message, which is the brief, is kept with the newest of the rest. KerfL's own earlier checks are left out, so one
 * verdict does not lean on the last.
 */
export function judgedTranscript(messages: Message[], steps: ToolCall[]): string {
  const said = messages.flatMap((message): { seq: number; text: string }[] => {
    if (message.role === "system") return [];
    const ownWords = message.role === "note" && message.text.startsWith(FINISH_LINE_NOTE);
    const text = ownWords ? (message.text.split(NO_PERMISSION)[1] ?? "").trim() : message.text;
    const cut = keepEnds(text, MESSAGE_CHARS, (left) => `[… ${left} characters left out]`);
    return text ? [{ seq: message.seq, text: `${message.role === "assistant" ? "Agent" : "To the agent"}: ${cut}` }] : [];
  });
  const did = steps.map((step) => {
    const outcome = step.ok === null ? "(no result)" : `${step.ok ? "" : "failed: "}${step.result ?? ""}`;
    return { seq: step.afterSeq + 0.5, text: `Step, ${step.name}: ${step.summary}\nPrinted: ${outcome}` };
  });
  const [first = "", ...rest] = [...said, ...did].sort((a, b) => a.seq - b.seq).map((entry) => entry.text);
  return [first, keepEnd(rest.join("\n\n"), TRANSCRIPT_CHARS - first.length)].join("\n\n").trim();
}

/** Whether the agent said it cannot go on without someone else, as the finish line's terms ask it to. */
export function saysBlocked(reply: string): boolean {
  return /^[\s*_#>-]*BLOCKED[*_]*:(?![\s*_]*(none|nothing|no|n\/a)\b)/im.test(reply);
}

/** Where the finish line stands, in the words the lead and the transcript get. */
export function finishLineStatus(line: FinishLine): string {
  if (line.state === "met") return `Finish line: met after ${rounds(line.rounds)}.`;
  if (line.state === "gave_up") return `Finish line: NOT met. KerfL stopped after ${rounds(line.rounds)}. Still failing: ${line.missing}`;
  if (line.state === "unchecked") return `Finish line: could not be checked after round ${line.rounds}, because no account could judge it. Check it yourself.`;
  return `Finish line: not met yet, after ${line.rounds} of ${rounds(line.maxRounds)}. ${line.missing ?? "The first round did not finish."}`;
}

/**
 * Follows the runs of a finish line's command among the commands an agent runs with its own tools, and reports how
 * the latest one went. An edit to the work after a run, or while it is running, makes its pass stale.
 */
export class CheckRuns {
  private latest: string | null = null;
  private editedSince = false;

  constructor(
    private readonly command: string,
    private run: CheckRun,
    private readonly onRun: (run: CheckRun) => void,
  ) {}

  started(id: string, command: string): void {
    if (command.trim() !== this.command) return;
    this.latest = id;
    this.editedSince = false;
    this.set("started");
  }

  ended(id: string, passed: boolean): void {
    if (this.latest !== id) return;
    this.set(!passed ? "failed" : this.editedSince ? "stale" : "passed");
  }

  edited(): void {
    this.editedSince = true;
    if (this.run === "passed") this.set("stale");
  }

  private set(run: CheckRun): void {
    this.run = run;
    this.onRun(run);
  }
}
