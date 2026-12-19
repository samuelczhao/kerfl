import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseNextStep } from "../src/server/mcp.ts";
import { sendableFile } from "../src/server/preview.ts";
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

test("an agent can show any viewable file except one in a hidden folder or a key", () => {
  const root = realpathSync(mkdtempSync(`${tmpdir()}/kerfl-send-`));
  writeFileSync(`${root}/chart.svg`, "<svg/>");
  mkdirSync(`${root}/.secret`);
  writeFileSync(`${root}/.secret/shot.png`, "png");
  writeFileSync(`${root}/server.key`, "key");
  expect(sendableFile("chart.svg", root)).toEqual({ path: `${root}/chart.svg`, contentType: "image/svg+xml" });
  expect(sendableFile(`${root}/chart.svg`, "/somewhere/else")?.path).toBe(`${root}/chart.svg`);
  expect(sendableFile(".secret/shot.png", root)).toBeNull();
  expect(sendableFile("server.key", root)).toBeNull();
  expect(sendableFile("missing.png", root)).toBeNull();
});
