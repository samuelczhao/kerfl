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

/** Shows a notice as a macOS notification without KerfL's window; resolves false when macOS did not take it. */
export type PostNotice = (notice: Notice) => Promise<boolean>;

/**
 * The notifications that agents and their scripts send the user, under the session's title and KerfL's logo. Each one
 * waits in the store until something takes it to show it, and only one taker gets it, so it is shown once: the page in
 * KerfL's window, or `post` while there is no window. With neither, it waits for the next page that opens.
 */
export class Notices {
  /** What each session said lately, and when it last said it. */
  private readonly said = new Map<string, Map<string, number>>();
  private readonly shownAt = new Map<string, number[]>();
  /** The last notice of each session, and whether its agent may have nothing to add to it: a script knows nothing of that. */
  private readonly newest = new Map<string, { notice: Notice; mayBeLast: boolean }>();
  private readonly windows = new Set<() => void>();
  private readonly browsers = new Set<() => void>();

  constructor(
    private readonly store: Store,
    private readonly post: PostNotice | null,
    private readonly windowMs = WINDOW_MS,
  ) {}

  /**
   * Shows the user `message` from the session, and returns what became of it, in words for whoever sent it: the
   * session's agent, or a script it left running.
   * @throws {Error} when the message is empty, or the session has shown too many in a short time.
   */
  add(sessionId: string, message: string, from: "agent" | "script", now = Date.now()): string {
    this.store.requireSession(sessionId);
    const text = truncate(message.trim(), NOTICE_CHARS);
    if (!text) throw new Error("message is required.");

    const said = this.said.get(sessionId) ?? new Map<string, number>();
    this.said.set(sessionId, said);
    for (const [earlier, at] of said) if (now - at >= REPEAT_MS) said.delete(earlier);
    if (said.has(text)) {
      said.set(text, now);
      return "Not shown again: this session said the same a short time ago.";
    }

    const shownAt = (this.shownAt.get(sessionId) ?? []).filter((at) => now - at < FLOOD_MS);
    if (shownAt.length >= MAX_NOTICES) throw new Error(`Not shown: this session already showed ${MAX_NOTICES} notifications in ${FLOOD_MS / 60_000} minutes. Send fewer, for what the user has to know.`);
    this.shownAt.set(sessionId, [...shownAt, now]);
    said.set(text, now);
    this.newest.set(sessionId, { notice: this.store.addNotice(sessionId, text, now, MAX_NOTICES), mayBeLast: from === "agent" });
    return this.deliver();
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

  /** Hands over every waiting notice, oldest first, for the caller to show. */
  take(): Notice[] {
    return this.store.takeNotices();
  }

  /** Calls `nudge` when there are notices to take, at once if some wait. `inApp` says it is the page in KerfL's window. */
  listen(inApp: boolean, nudge: () => void): () => void {
    const pages = inApp ? this.windows : this.browsers;
    pages.add(nudge);
    if (this.store.hasNotices()) nudge();
    return () => pages.delete(nudge);
  }

  private deliver(): string {
    if (this.windows.size > 0) {
      for (const nudge of this.windows) nudge();
      setTimeout(() => void this.showWithoutWindow(), this.windowMs);
    } else void this.showWithoutWindow();
    if (this.post || this.windows.size + this.browsers.size > 0) return "KerfL shows it to the user.";
    return "Kept: KerfL's window is not open. It shows this when it next opens.";
  }

  private async showWithoutWindow(): Promise<void> {
    if (!this.post) {
      if (this.store.hasNotices()) for (const nudge of this.browsers) nudge();
      return;
    }
    for (const notice of this.take()) {
      const shown = await this.post(notice).catch((error) => {
        console.error("Could not show a notification:", error);
        return false;
      });
      if (!shown) this.store.keepNotice(notice);
    }
  }
}

/** The program of the KerfL.app the compiled engine is part of, or null when the engine runs outside the app. */
export function appProgram(engine = process.execPath): string | null {
  const program = join(dirname(engine), "..", "MacOS", "KerfL");
  return existsSync(program) ? program : null;
}

/**
 * Shows notices through KerfL.app's own program, which posts one and exits without opening a window. macOS goes by the
 * app a program belongs to, so the notification has KerfL's name and logo, and a click on it opens KerfL.
 */
export function postThrough(program: string): PostNotice {
  return async (notice) => {
    const shown = Bun.spawn([program, "--notify", JSON.stringify({ id: String(notice.id), title: notice.title, body: notice.text, session: notice.sessionId })], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: POST_TIMEOUT_MS,
    });
    return (await shown.exited) === 0;
  };
}
