import { expect, test } from "bun:test";
import { settledEnd } from "../src/web/settled.ts";

/** What can be drawn for good once `text` has arrived. */
const settled = (text: string) => text.slice(0, settledEnd(text, 0));

test("a paragraph is settled once the next one starts", () => {
  expect(settled("one\ntwo")).toBe("");
  expect(settled("one\n\n")).toBe("");
  expect(settled("one\n\ntwo")).toBe("one\n\n");
  expect(settled("one\n\ntwo\n \t\nthree")).toBe("one\n\ntwo\n \t\n");
});

test("a list stays open across blank lines, since what follows may belong to it", () => {
  expect(settled("- a\n\n- b")).toBe("");
  expect(settled("1. a\n\n2. b\n\n   more")).toBe("");
  expect(settled("- a\n\n- b\n\nafter")).toBe("- a\n\n- b\n\n");
});

test("nothing inside a code fence is settled until the fence is closed", () => {
  expect(settled("one\n\n```ts\nlet a;\n\nlet b;")).toBe("one\n\n");
  expect(settled("```ts\nlet a;\n\nlet b;\n```\n\ntwo")).toBe("```ts\nlet a;\n\nlet b;\n```\n\n");
});

test("carries on from what was settled before", () => {
  const text = "one\n\ntwo\n\nthree";
  expect(settledEnd(text, 5)).toBe(10);
  expect(settledEnd(text, 10)).toBe(10);
});
