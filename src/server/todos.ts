import type { TodoItem, TodoStep } from "./types.ts";

/** Dates the items of a new list: one that the list before has with the same words and status has stood since then. */
export function withSince(before: TodoItem[], steps: TodoStep[], now: number): TodoItem[] {
  return steps.map((step) => ({ ...step, since: before.find(({ text, status }) => text === step.text && status === step.status)?.since ?? now }));
}

/**
 * Reads a list as the store keeps it. Items from before KerfL noted when they changed have stood at least since their
 * session last did something, at `updatedAt`.
 */
export function readTodos(kept: string | null, updatedAt: number): TodoItem[] {
  return kept ? (JSON.parse(kept) as (TodoStep & { since?: number })[]).map((item) => ({ ...item, since: item.since ?? updatedAt })) : [];
}

/** What stays of a list when the user asks for something new: all of it while something on it is open, else what was put off for later. */
export function carriedOver<T extends TodoStep>(items: T[]): T[] {
  return items.every(({ status }) => status === "done" || status === "later") ? items.filter(({ status }) => status === "later") : items;
}

/** What a waiting item waits for, as it reads after "waiting": "for the printer's price", "until Tuesday". */
export function waitWords({ waitsFor = "" }: TodoStep): string {
  const what = waitsFor.replace(/^wait(s|ing)?\s+/i, "");
  return /^(for|until|till|on|after|once|when|while|by|before|at|in)\b/i.test(what) ? what : `for ${what}`;
}
