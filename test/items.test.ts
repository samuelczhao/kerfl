import { expect, test } from "bun:test";
import { parseNextStep } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";

function storeWithSession() {
  const store = new Store(":memory:");
  const session = store.createSession({ title: "t", cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "full" });
  return { store, id: session.id };
}

test("an item sits after the latest message, and keeps its own fields when changed", () => {
  const { store, id } = storeWithSession();
  store.appendMessage(id, { role: "user", vendor: null, accountId: null, text: "hi" });
  const item = store.addItem(id, { kind: "next_step", recap: "Done.", ask: null, actions: [] });
  expect(item).toMatchObject({ kind: "next_step", afterSeq: 1, recap: "Done." });
  store.updateItem({ ...item, recap: "Changed." });
  expect(store.listItems(id)).toEqual([{ ...item, recap: "Changed." }]);
  expect(store.getItem(id, item.id + 1)).toBeNull();
});

test("the end-of-turn box keeps at most two buttons, and only with a question", () => {
  expect(parseNextStep({ recap: " Built it. ", actions: ["Ship it"] })).toEqual({ kind: "next_step", recap: "Built it.", ask: null, actions: [] });
  const step = parseNextStep({ recap: "Built it.", ask: "Ship it?", actions: ["Ship it", "", "Wait", "Never"] });
  expect(step.actions).toEqual(["Ship it", "Wait"]);
  expect(() => parseNextStep({ recap: "  " })).toThrow("recap is required.");
});
