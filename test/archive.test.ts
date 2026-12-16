import { expect, test } from "bun:test";
import { Store } from "../src/server/store.ts";

test("archiving keeps a session and its sub-sessions with a time, and bringing them back clears it", () => {
  const store = new Store(":memory:");
  const base = { cwd: "/tmp", vendor: "claude" as const, accountId: "claude-a", model: null, access: "auto" as const };
  const parent = store.createSession({ title: "Parent", ...base });
  const child = store.createSession({ title: "Child", ...base, parentId: parent.id });
  const other = store.createSession({ title: "Other", ...base });
  expect(parent.archivedAt).toBeNull();

  store.setArchived([parent.id, ...store.listDescendants(parent.id).map((session) => session.id)], 1234);
  expect(store.listSessions().map((session) => [session.title, session.archivedAt]).sort()).toEqual([
    ["Child", 1234],
    ["Other", null],
    ["Parent", 1234],
  ]);
  expect(store.listMessages(child.id)).toEqual([]);

  store.setArchived([parent.id, child.id], null);
  expect(store.getSession(parent.id)?.archivedAt).toBeNull();
  expect(store.getSession(other.id)?.archivedAt).toBeNull();
});
