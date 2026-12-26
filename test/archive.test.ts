import { expect, test } from "bun:test";
import { Engine } from "../src/server/engine.ts";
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

test("a session comes back with what was archived together with it, not with what was put away before or with reviewers", async () => {
  const store = new Store(":memory:");
  const engine = new Engine(store, { port: 0, accounts: [{ id: "claude-a", vendor: "claude", label: "Claude A" }] }, {});
  const base = { cwd: "/tmp", vendor: "claude" as const, accountId: "claude-a", model: null, access: "auto" as const };
  const lead = store.createSession({ title: "Lead", ...base });
  const earlier = store.createSession({ title: "Earlier", ...base, parentId: lead.id });
  const part = store.createSession({ title: "Part", ...base, parentId: lead.id });
  const below = store.createSession({ title: "Below", ...base, parentId: part.id });
  store.createSession({ title: "Review", ...base, parentId: part.id, reviewOf: part.id });
  const open = () => store.listSessions().filter(({ archivedAt }) => archivedAt === null).map(({ title }) => title).sort();
  store.setArchived([earlier.id], 1234);

  engine.archiveSession(lead.id);
  expect(open()).toEqual([]);
  expect(store.requireSession(earlier.id).archivedAt).toBe(1234);

  engine.bringBack(lead.id);
  expect(open()).toEqual(["Below", "Lead", "Part"]);
  engine.bringBack(earlier.id);
  expect(open()).toEqual(["Below", "Earlier", "Lead", "Part"]);
  engine.bringBack(below.id);
  expect(open()).toHaveLength(4);
});
