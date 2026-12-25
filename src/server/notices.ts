import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { truncate } from "./spawn.ts";
import type { Notice, Store } from "./store.ts";
import type { SentNotice } from "../web/news.ts";

/** While a session keeps saying the same thing with no longer pause than this, the user sees it once. */
export const REPEAT_MS = 5 * 60_000;
/** How many notifications a session can show within `FLOOD_MS`. */
export const MAX_NOTICES = 5;
export const FLOOD_MS = 5 * 60_000;
const NOTICE_CHARS = 300;
/** How long an open window has to fetch a notice before it is shown without the window. */
const WINDOW_MS = 5_000;
const POST_TIMEOUT_MS = 10_000;
/** KerfL's tools an agent closes a turn with, by the names Claude Code and Codex give them. The others do work. */
const CLOSING_TOOLS = ["notify", "wrap_up", "update_todos", "mark_chapter", "send_file"].flatMap((name) => [`mcp__kerfl__${name}`, `kerfl.${name}`]);

/** Why a notice was not shown. */
export interface Refusal {
  /** What macOS or the app said, such as "denied". */
  reason: string;
  /** False when macOS does not let KerfL notify at all. True is no proof that it does: the app may have failed to ask. */
  allowed: boolean;
}

/** Shows a notice as a macOS notification without KerfL's window; resolves with null when macOS took it. */
export type PostNotice = (notice: Notice) => Promise<Refusal | null>;

/**
 * The notifications that agents and their scripts send the user, under the session's title and KerfL's logo. Each one
 * waits in the store until something takes it to show it, and only one taker gets it, so it is shown once: the page in
 * KerfL's window, or `post` while there is no window. With neither, it waits for the next page that opens. It leaves the
 * store when the taker reports that it is shown. One that macOS refuses waits for the next try, which comes with the
 * next notice, when a window opens, and when macOS lets KerfL notify again.
 */
export class Notices {
  /** What each session said lately, and when it last said it. */
  private readonly said = new Map<string, Map<string, number>>();
  private readonly shownAt = new Map<string, number[]>();
  /** The last notice of each session, and whether its agent may have nothing to add to it: a script knows nothing of that. */
  private readonly newest = new Map<string, { notice: Notice; mayBeLast: boolean }>();
  private readonly windows = new Set<() => void>();
  private readonly browsers = new Set<() => void>();
  /** The notices that were taken and not reported on yet, each with the others it was taken with. */
  private readonly out = new Map<number, Notice[]>();
  /** Those who sent a notice and wait to hear what became of it. */
  private readonly senders = new Map<number, (answer: string) => void>();
  private refused: string | null | undefined;

  /** `changed` is called when `blocked` does. */
  constructor(
    private readonly store: Store,
    private readonly post: PostNotice | null,
    private readonly changed: () => void = () => {},
    private readonly windowMs = WINDOW_MS,
  ) {}

  /** What macOS says when it does not let KerfL notify, null when it does, and undefined until KerfL has heard. */
  get blocked(): string | null | undefined {
    return this.refused;
  }

  /**
   * Shows the user `message` from the session, and resolves with what became of it, in words for whoever sent it: the
   * session's agent, or a script it left running.
   * @throws {Error} when the message is empty, or the session has shown too many in a short time.
   */
  async add(sessionId: string, message: string, from: "agent" | "script", now = Date.now()): Promise<string> {
    this.store.requireSession(sessionId);
    const text = truncate(message.trim(), NOTICE_CHARS);
    if (!text) throw new Error("message is required.");

    const said = this.said.get(sessionId) ?? new Map<string, number>();
    this.said.set(sessionId, said);
    for (const [earlier, at] of said) if (now - at >= REPEAT_MS) said.delete(earlier);
    if (said.has(text)) {
      said.set(text, now);
      return "Left out: this session said the same a short time ago.";
    }

    const shownAt = (this.shownAt.get(sessionId) ?? []).filter((at) => now - at < FLOOD_MS);
    if (shownAt.length >= MAX_NOTICES) throw new Error(`Not shown: this session already sent ${MAX_NOTICES} notifications in ${FLOOD_MS / 60_000} minutes. Send fewer, for what the user has to know.`);
    this.shownAt.set(sessionId, [...shownAt, now]);
    said.set(text, now);
    const notice = this.store.addNotice(sessionId, text, now, MAX_NOTICES);
    this.newest.set(sessionId, { notice, mayBeLast: from === "agent" });
    return this.deliver(notice.id);
  }

  /** The last notice the session sent since the engine started, which KerfL's own notifications must not repeat. */
  latest(sessionId: string): SentNotice | null {
    const newest = this.newest.get(sessionId);
    if (!newest) return null;
    const { id, text, at } = newest.notice;
    return { id, text, at, lastWord: newest.mayBeLast && this.store.onlyAnsweredSince(sessionId, at, CLOSING_TOOLS) };
  }

  /** Notes that the session's agent starts on something its last notice cannot have been about, such as its next turn. */
  moreNews(sessionId: string): void {
    const newest = this.newest.get(sessionId);
    if (newest) newest.mayBeLast = false;
  }

  /**
   * Hands over every waiting notice, oldest first, for a page to show and to `report` on. What it does not report on in
   * time is shown without it, or waits again.
   */
  take(): Notice[] {
    const taken = this.takeWaiting();
    if (taken.length > 0) setTimeout(() => this.takeBack(taken), this.windowMs);
    return taken;
  }

  /**
   * Notes what became of the notice `id`: `refusal` says why it was not shown. Without an `id` it is only news of whether
   * KerfL may notify. A report from a browser (`inApp` false) says nothing about that, since a browser has a permission
   * of its own.
   */
  report(id: number | null, refusal: Refusal | null, inApp = true): void {
    if (id !== null) {
      this.out.delete(id);
      if (!refusal) this.store.deleteNotice(id);
      else console.error(`A notification was not shown, and is kept: ${refusal.reason}`);
      this.answer(id, refusal ? `Kept, not shown: ${whyKept(refusal)}` : "KerfL sent it to the user as a notification.");
    }
    if (inApp && !refusal?.allowed) this.setBlocked(refusal?.reason ?? null);
  }

  /** Calls `nudge` when there are notices to take, at once if some wait. `inApp` says it is the page in KerfL's window. */
  listen(inApp: boolean, nudge: () => void): () => void {
    const pages = inApp ? this.windows : this.browsers;
    pages.add(nudge);
    if (this.waiting().length > 0) nudge();
    return () => pages.delete(nudge);
  }

  private waiting(): Notice[] {
    return this.store.listNotices().filter((notice) => !this.out.has(notice.id));
  }

  private takeWaiting(): Notice[] {
    const taken = this.waiting();
    for (const notice of taken) this.out.set(notice.id, taken);
    return taken;
  }

  private takeBack(taken: Notice[]): void {
    const unheard = taken.filter((notice) => this.out.get(notice.id) === taken);
    for (const notice of unheard) this.out.delete(notice.id);
    // A browser is not told of them again: a page that cannot show them would take them over and over.
    if (this.post && unheard.length > 0) void this.showWithoutWindow();
  }

  private answer(id: number, answer: string): void {
    this.senders.get(id)?.(answer);
    this.senders.delete(id);
  }

  private setBlocked(blocked: string | null): void {
    if (blocked === this.refused) return;
    this.refused = blocked;
    if (blocked) console.error(`macOS does not let KerfL show notifications: ${blocked}`);
    this.changed();
    if (!blocked && this.waiting().length > 0) for (const nudge of this.windows) nudge();
  }

  private async deliver(id: number): Promise<string> {
    if (!this.post && this.windows.size + this.browsers.size === 0) return "Kept: KerfL's window is not open. It shows this when it next opens.";
    const answer = new Promise<string>((resolve) => this.senders.set(id, resolve));
    setTimeout(() => this.answer(id, "Kept: nothing has shown it yet. KerfL tries again with the next one, and when its window opens."), 3 * this.windowMs);
    if (this.windows.size > 0) {
      for (const nudge of this.windows) nudge();
      setTimeout(() => {
        if (this.senders.has(id)) void this.showWithoutWindow();
      }, this.windowMs);
    } else void this.showWithoutWindow();
    return answer;
  }

  private async showWithoutWindow(): Promise<void> {
    if (!this.post) {
      if (this.waiting().length > 0) for (const nudge of this.browsers) nudge();
      return;
    }
    let refusal: Refusal | null = null;
    for (const notice of this.takeWaiting()) {
      // While KerfL may not notify, the others need no try of their own.
      if (!refusal || refusal.allowed) refusal = await this.post(notice).catch((error) => ({ reason: String(error), allowed: true }));
      this.report(notice.id, refusal);
    }
  }
}

function whyKept({ reason, allowed }: Refusal): string {
  if (allowed) return `macOS did not take it (${reason}). KerfL tries again with the next one, and when its window opens.`;
  return `macOS does not let KerfL show notifications (${reason}). KerfL shows it once the user turns them on in System Settings → Notifications → KerfL.`;
}

/** The program of the KerfL.app the compiled engine is part of, or null when the engine runs outside the app. */
export function appProgram(engine = process.execPath): string | null {
  const program = join(dirname(engine), "..", "MacOS", "KerfL");
  return existsSync(program) ? program : null;
}

/**
 * Shows notices through KerfL.app's own program, which posts one and exits without opening a window. macOS goes by the
 * app a program belongs to, so the notification has KerfL's name and logo, and a click on it opens KerfL. When macOS does
 * not take one, the program says why on its last line of standard error, and exits with 1 if KerfL may not notify.
 */
export function postThrough(program: string, timeout = POST_TIMEOUT_MS): PostNotice {
  return async (notice) => {
    const shown = Bun.spawn([program, "--notify", JSON.stringify({ id: String(notice.id), title: notice.title, body: notice.text, session: notice.sessionId })], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout,
    });
    const [said, code] = await Promise.all([new Response(shown.stderr).text(), shown.exited]);
    if (code === 0) return null;
    const why = said.trim().split("\n").pop();
    return { reason: why || (shown.signalCode ? `KerfL's program did not answer (${shown.signalCode})` : `KerfL's program ended with ${code}`), allowed: code !== 1 };
  };
}
