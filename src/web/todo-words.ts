import type { TodoItem, TodoStatus } from "../server/types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const many = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Part of the line that says what is on a list; `forUser` marks the part that is about the user. */
export interface TodoCount {
  words: string;
  forUser: boolean;
}

/**
 * What is on a list, in words: "1 needs you", "2 in progress", "1 waiting". A step counts as in progress only while
 * someone is `working` on it, and else as still to do. With nothing open it says that all is done, or what was put off.
 */
export function todoCounts(items: TodoItem[], working: boolean): TodoCount[] {
  const count = (...statuses: TodoStatus[]) => items.filter((item) => statuses.includes(item.status)).length;
  const forUser = count("needs_user");
  const active = working ? count("in_progress") : 0;
  const part = (number: number, words: string, forUser = false): TodoCount[] => (number > 0 ? [{ words: `${number} ${words}`, forUser }] : []);
  const open = [
    ...part(forUser, `${forUser === 1 ? "needs" : "need"} you`, true),
    ...part(active, "in progress"),
    ...part(count("pending", "in_progress") - active, "to do"),
    ...part(count("waiting"), "waiting"),
  ];
  if (open.length > 0) return open;
  return [...(count("done") > 0 ? [{ words: "All steps done", forUser: false }] : []), ...part(count("later"), "for later")];
}

/** What the lists of a session have for the user to do, in a line: the first two, and how many more. */
export function forUserWords(texts: string[]): string {
  return `${texts.slice(0, 2).join("; ")}${texts.length > 2 ? ` and ${texts.length - 2} more` : ""}`;
}

/** How long an item has stood as it does, such as "3 days", or null up to a day. */
export function standsFor(item: Pick<TodoItem, "since">, now: number): string | null {
  return now - item.since > DAY_MS ? many(Math.floor((now - item.since) / DAY_MS), "day") : null;
}
