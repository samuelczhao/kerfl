/** A notification a session sent the user itself, as the engine reports it with the session. */
export interface SentNotice {
  id: number;
  text: string;
  /** When it was sent, in ms. */
  at: number;
  /** Its agent sent it and has only answered since, so that its turn ended is no news beside it. */
  lastWord: boolean;
}

/** What KerfL has to say about a session, and which of the session's own notices it takes the place of. */
export interface News {
  body: string;
  replaces: string | null;
}

/** For this long after a session's own notice, what KerfL says about the session may well be about the same. */
export const SAME_EVENT_MS = 60_000;

/**
 * Keeps one event from giving two notifications, when a session sent one itself just before KerfL notifies about it.
 * The end of a turn is left out when the agent's own notice was its last word. Anything else is shown, since it may be
 * other news or wait on the user, but in the place of the notice and with its words.
 */
export function besideNotice(news: string, finished: boolean, notice: SentNotice | null, now: number): News | null {
  if (finished && notice?.lastWord) return null;
  if (!notice || now - notice.at > SAME_EVENT_MS) return { body: news, replaces: null };
  return { body: `${news}\n${notice.text}`, replaces: String(notice.id) };
}
