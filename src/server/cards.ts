/**
 * How a card ended. The user allowed it, once or from then on, or refused it. Or nobody answered: its time ran out,
 * KerfL restarted, the session was stopped, or the agent no longer waited, as when its turn failed by itself.
 */
export type CardEnding = "allowed" | "always_allowed" | "refused" | "ran_out" | "cut_off" | "stopped" | "withdrawn";

/** A card the user was shown: a step to allow, a question, a plan or a request to use apps. Times are in ms. */
export interface CardRecord {
  id: string;
  sessionId: string;
  /** The session's title as it is now. */
  title: string;
  tool: string;
  /** The command, file path or question it was about, cut to one short line. */
  summary: string;
  /** The agent's own id of the tool call, which finds it in the agent's transcript; null when it gave none. */
  toolUseId: string | null;
  askedAt: number;
  /** Null while it waits. For one cut off by a restart, when KerfL was back: nothing noted when it went away. */
  endedAt: number | null;
  ending: CardEnding | null;
}

/** How long a card waits before that is worth telling the user afterwards. */
export const LONG_WAIT_MS = 10 * 60 * 1000;

const ANSWERED: ReadonlySet<CardEnding> = new Set(["allowed", "always_allowed", "refused"]);

/** Whether a card that is over held its session up: it waited long, or it ended without an answer. */
export function heldUp({ askedAt, endedAt, ending }: CardRecord): boolean {
  if (endedAt === null || ending === null) return false;
  return !ANSWERED.has(ending) || endedAt - askedAt >= LONG_WAIT_MS;
}
