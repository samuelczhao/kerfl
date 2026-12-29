import { expect, test } from "bun:test";
import { parseTodos } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import { carriedOver, waitWords } from "../src/server/todos.ts";
import type { TodoStep } from "../src/server/types.ts";

const DAY = 24 * 60 * 60 * 1000;

function list() {
  const store = new Store(":memory:");
  const { id } = store.createSession({ title: "Recipes", cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "auto" });
  /** Keeps a list as KerfL did before it had more than three states and noted when they changed. */
  const keepOld = (items: object[], updatedAt: number) => store["db"].run("UPDATE sessions SET todos = ?, updated_at = ? WHERE id = ?", [JSON.stringify(items), updatedAt, id]);
  return { store, id, keepOld };
}

test("an agent can say that an item needs the user, waits or is for later", () => {
  const items = [
    { text: " Pick a colour ", status: "needs_user" },
    { text: "Order the samples", status: "waiting", waits_for: "for the printer's price" },
    { text: "Delete the old branches", status: "later" },
  ];
  expect(parseTodos(items)).toEqual([
    { text: "Pick a colour", status: "needs_user" },
    { text: "Order the samples", status: "waiting", waitsFor: "for the printer's price" },
    { text: "Delete the old branches", status: "later" },
  ]);
});

test("the three states from before are taken as they were, and what only a waiting item has is dropped from others", () => {
  const items = ["pending", "in_progress", "done"].map((status) => ({ text: status, status }));
  expect(parseTodos(items)).toEqual(items as TodoStep[]);
  expect(parseTodos([{ text: "Build", status: "done", waits_for: "nothing" }])).toEqual([{ text: "Build", status: "done" }]);
});

test("a waiting item that does not say what for is refused, and so is a state KerfL does not know", () => {
  expect(() => parseTodos([{ text: "Order the samples", status: "waiting" }])).toThrow("“Order the samples” is waiting, so it needs waits_for");
  expect(() => parseTodos([{ text: "Order the samples", status: "waiting", waits_for: " " }])).toThrow("waits_for");
  expect(() => parseTodos([{ text: "Ship it", status: "finished" }])).toThrow("one of pending, in_progress, done, needs_user, waiting, later.");
});

test("an item keeps the time its state last changed while its words and state stay the same", () => {
  const { store, id } = list();
  store.setTodos(id, [{ text: "Build", status: "in_progress" }, { text: "Pick a colour", status: "needs_user" }], 1 * DAY);
  store.setTodos(id, [{ text: "Pick a colour", status: "needs_user" }, { text: "Build", status: "done" }, { text: "Write the docs", status: "pending" }], 3 * DAY);
  expect(store.getTodos(id)).toEqual([
    { text: "Pick a colour", status: "needs_user", since: 1 * DAY },
    { text: "Build", status: "done", since: 3 * DAY },
    { text: "Write the docs", status: "pending", since: 3 * DAY },
  ]);
});

test("what an item waits for can be put in other words without starting its time again", () => {
  const { store, id } = list();
  store.setTodos(id, [{ text: "Order the samples", status: "waiting", waitsFor: "the price" }], DAY);
  expect(store.setTodos(id, [{ text: "Order the samples", status: "waiting", waitsFor: "the new price" }], 2 * DAY)).toEqual([
    { text: "Order the samples", status: "waiting", waitsFor: "the new price", since: DAY },
  ]);
});

test("a list from before KerfL noted times has stood since its session last did something, also after it is sent again", () => {
  const { store, id, keepOld } = list();
  keepOld([{ text: "Build", status: "in_progress" }, { text: "Test", status: "pending" }], 5 * DAY);
  expect(store.getTodos(id)).toEqual([
    { text: "Build", status: "in_progress", since: 5 * DAY },
    { text: "Test", status: "pending", since: 5 * DAY },
  ]);
  store.setTodos(id, [{ text: "Build", status: "done" }, { text: "Test", status: "pending" }], 9 * DAY);
  expect(store.getTodos(id).map(({ since }) => since)).toEqual([9 * DAY, 5 * DAY]);
});

test("what needs the user is found across sessions, and an item that only mentions the state is not", () => {
  const { store, id } = list();
  const { id: other } = store.createSession({ title: "Garden", cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "auto" });
  store.setTodos(id, [{ text: "Pick a colour", status: "needs_user" }, { text: "Build", status: "pending" }], DAY);
  store.setTodos(other, [{ text: 'Rename "needs_user"', status: "pending" }], DAY);
  expect([...store.todosForUser()]).toEqual([[id, [{ text: "Pick a colour", status: "needs_user", since: DAY }]]]);
});

test("a new request clears a list with nothing open, apart from what is for later", () => {
  const done: TodoStep = { text: "Build", status: "done" };
  const later: TodoStep = { text: "Tidy up", status: "later" };
  expect(carriedOver([done, done])).toEqual([]);
  expect(carriedOver([done, later])).toEqual([later]);
  for (const status of ["pending", "in_progress", "needs_user", "waiting"] as const) {
    const items = [done, { text: "Open", status }, later];
    expect(carriedOver(items)).toEqual(items);
  }
});

test("what an item waits for reads well after the word waiting, however the agent put it", () => {
  const words = (waitsFor: string) => waitWords({ text: "Order", status: "waiting", waitsFor });
  expect(words("the printer's price")).toBe("for the printer's price");
  expect(words("for the printer's price")).toBe("for the printer's price");
  expect(words("until Tuesday 10:00")).toBe("until Tuesday 10:00");
  expect(words("waiting for the build")).toBe("for the build");
  expect(words("Waits on the design")).toBe("on the design");
  expect(words("format check")).toBe("for format check");
  expect(words("after the release")).toBe("after the release");
  expect(words("once the build is green")).toBe("once the build is green");
  expect(words("by Friday")).toBe("by Friday");
  expect(words("input from the printer")).toBe("for input from the printer");
});
