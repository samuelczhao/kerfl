import { expect, test } from "bun:test";
import type { TodoItem, TodoStatus } from "../src/server/types.ts";
import { forUserWords, standsFor, todoCounts } from "../src/web/todo-words.ts";

const HOUR = 60 * 60 * 1000;
const items = (...statuses: TodoStatus[]): TodoItem[] => statuses.map((status, index) => ({ text: `Item ${index}`, status, since: 0 }));
const words = (list: TodoItem[], working = false) => todoCounts(list, working).map((count) => count.words).join(" · ");

test("the header says what is on the list, what needs the user first", () => {
  expect(words(items("done", "waiting", "in_progress", "needs_user", "in_progress"), true)).toBe("1 needs you · 2 in progress · 1 waiting");
  expect(words(items("needs_user", "needs_user", "pending"), true)).toBe("2 need you · 1 to do");
  expect(todoCounts(items("needs_user", "waiting"), true).map((count) => count.forUser)).toEqual([true, false]);
});

test("nothing is in progress while nobody works on it", () => {
  expect(words(items("done", "in_progress", "pending"))).toBe("2 to do");
  expect(words(items("done", "in_progress", "pending"), true)).toBe("1 in progress · 1 to do");
});

test("with every step done it says so, and what is left for later", () => {
  expect(words(items("done", "done"))).toBe("All steps done");
  expect(words(items("done", "later", "later"))).toBe("All steps done · 2 for later");
  expect(words(items("later"))).toBe("1 for later");
  expect(words(items("done", "later", "waiting"))).toBe("1 waiting");
  expect(words([])).toBe("");
});

test("an item says how many days it has stood once that is more than one", () => {
  const after = (hours: number) => standsFor({ since: 1000 }, 1000 + hours * HOUR);
  expect([after(0), after(23), after(24)]).toEqual([null, null, null]);
  expect([after(25), after(47), after(49), after(24 * 12 + 1)]).toEqual(["1 day", "1 day", "2 days", "12 days"]);
});

test("the line for the user names two items and counts the rest", () => {
  expect(forUserWords([])).toBe("");
  expect(forUserWords(["Pick a colour"])).toBe("Pick a colour");
  expect(forUserWords(["Pick a colour", "Send the photo", "Sign", "Pay"])).toBe("Pick a colour; Send the photo and 2 more");
});
