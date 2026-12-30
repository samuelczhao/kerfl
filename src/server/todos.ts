import type { TodoItem, TodoStep } from "./types.ts";

/** How much an item that needs the user can carry. The explanation is a few sentences, and the rest is what a card has room for. */
export const DETAIL_CHARS = 800;
export const MAX_LINKS = 5;
export const MAX_FILES = 5;
export const MAX_ANSWERS = 3;

/**
 * Dates the items of a new list: one that the list before has with the same words and status has stood since then. An
 * item that needs the user also notes where it was asked: now, after message `lastSeq`, unless it did so before; and what
 * its lead knows of it, which is out of date once its detail, links, files or answers say something else.
 */
export function withSince(before: TodoItem[], steps: TodoStep[], now: number, lastSeq: number): TodoItem[] {
  return steps.map((step) => {
    const alike = before.filter(({ text, status }) => text === step.text && status === step.status);
    const carries = forUserInWords([step]);
    const stood = alike.find((item) => forUserInWords([item]) === carries) ?? alike[0];
    const item: TodoItem = { ...step, since: stood?.since ?? now };
    if (step.status !== "needs_user") return item;
    const told = stood?.leadTold === true ? forUserInWords([stood]) : stood?.leadTold;
    return { ...item, askedAfter: stood?.askedAfter ?? lastSeq, ...(told ? { leadTold: told === carries || told } : {}) };
  });
}

/** Whether there is something about an item that its session's lead does not know: that it needs the user, or what it carries by now. */
export const newToLead = ({ status, leadTold }: TodoItem): boolean => status === "needs_user" && leadTold !== true;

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

/** The address of a link an agent gave, or null when it does not lead to a web page. */
export function webAddress(url: string): URL | null {
  try {
    const address = new URL(url);
    return /^https?:$/.test(address.protocol) ? address : null;
  } catch {
    return null;
  }
}

/** Items that need the user, with all they carry, as lines for another agent that may answer them or pass them on. */
export function forUserInWords(items: TodoStep[]): string {
  const lines = ({ text, detail, links = [], files = [], answers = [] }: TodoStep) => [
    `- ${text}`,
    ...(detail ? [`  detail: ${detail.replace(/\s*\n\s*/g, " ")}`] : []),
    ...links.map(({ label, url }) => `  link: ${label}: ${url}`),
    ...files.map(({ path }) => `  file: ${path}`),
    ...(answers.length > 0 ? [`  answers: ${answers.map((answer) => `“${answer}”`).join(", ")}`] : []),
  ];
  return items.flatMap(lines).join("\n");
}
