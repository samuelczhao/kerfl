/** How long KerfL must see nothing of the user before they count as having been away. */
export const AWAY_MS = 3 * 60 * 60 * 1000;

/** When the user was last at KerfL, as the page keeps it in the browser. Times are in ms. */
export interface Presence {
  /** When they last moved the pointer over KerfL, typed or scrolled in it, or brought it to the front. */
  hereAt: number;
  /** When their last absence began, or null before the first one. */
  leftAt: number | null;
  /** Whether the report on that absence is on offer: they have neither opened it nor put it away. */
  offered: boolean;
}

/** Reads what the page kept, or null when there is nothing usable. */
export function readPresence(kept: string | null): Presence | null {
  try {
    const { hereAt, leftAt, offered } = JSON.parse(kept ?? "") as Partial<Presence>;
    return typeof hereAt === "number" ? { hereAt, leftAt: typeof leftAt === "number" ? leftAt : null, offered: offered === true } : null;
  } catch {
    return null;
  }
}

/** Whether a sign of the user at `now` ends an absence. */
export function isBack(before: Presence | null, now: number): boolean {
  return before !== null && now - before.hereAt >= AWAY_MS;
}

/**
 * Takes in a sign of the user at `now`. An absence began with the sign before it, unless an earlier report is still on
 * offer: a short look at KerfL in the night must not cut the report on that night short.
 */
export function noteHere(before: Presence | null, now: number): Presence {
  if (!before || !isBack(before, now)) return { leftAt: before?.leftAt ?? null, offered: before?.offered ?? false, hereAt: now };
  return { hereAt: now, leftAt: before.offered && before.leftAt !== null ? before.leftAt : before.hereAt, offered: true };
}

/**
 * Takes in, just after the user came back, when they last sent a message to any session. They may have sent it from
 * another window, or since a report they left unopened, and have known until then what their sessions did.
 */
export function noteSent(back: Presence, sentAt: number | null): Presence {
  if (sentAt === null || back.leftAt === null || sentAt <= back.leftAt) return back;
  return { ...back, leftAt: sentAt, offered: back.offered && back.hereAt - sentAt >= AWAY_MS };
}
