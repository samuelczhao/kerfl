import { expect, test } from "bun:test";
import type { GatewayModel } from "../src/server/model-list.ts";
import { byCompany, compactTokens, matches, priceWords, shortContextWords } from "../src/web/model-words.ts";

const model = (id: string, name = id, context: number | null = 200_000): GatewayModel => ({ id, name, context, priceIn: 1, priceOut: 2 });

test("a price is in dollars with its cents, and no more digits than it needs", () => {
  expect([0.6, 15, 0.075, 0.02475, 1234.5, 0, null].map(priceWords)).toEqual(["$0.60", "$15.00", "$0.075", "$0.0248", "$1,234.50", "free", "–"]);
});

test("a context size is told in thousands or millions of tokens", () => {
  expect([900, 32_768, 200_000, 1_048_576].map(compactTokens)).toEqual(["900", "33k", "200k", "1.0M"]);
});

test("only a model that holds less than the account counts on is warned of", () => {
  expect(shortContextWords(model("a", "a", 32_768), 200_000)).toBe("Holds less than the 200k this account counts on: a long conversation fails here");
  expect(shortContextWords(model("a", "a", 200_000), 200_000)).toBeNull();
  expect(shortContextWords(model("a", "a", null), 200_000)).toBeNull();
  expect(shortContextWords(model("a", "a", 32_768), null)).toBeNull();
});

test("what the user types is looked for word by word in the id and the name", () => {
  const texts = ["acorn/pro-1.5:free", "Acorn Labs: Acorn Pro 1.5 (free)"];
  for (const typed of ["", "pro", "PRO acorn", "labs 1.5", "n/pro-1", "  free  "]) expect(matches(typed.trim(), ...texts)).toBe(true);
  for (const typed of ["pro 2", "birch", "acornpro"]) expect(matches(typed, ...texts)).toBe(false);
});

test("models stand together by company, under the name most of them give it, in the order of those names", () => {
  const groups = byCompany([model("~acorn/latest", "Acorn Labs: Latest"), model("acorn/one", "Acorn Labs: One"), model("acorn/two", "Two"), model("x-elm/one", "Birch: One"), model("plain"), model("cedar/one", "Unnamed")]);
  expect(groups.map(({ title, models }) => [title, models.map(({ id }) => id)])).toEqual([
    ["Acorn Labs", ["~acorn/latest", "acorn/one", "acorn/two"]],
    ["Birch", ["x-elm/one"]],
    ["cedar", ["cedar/one"]],
    ["Others", ["plain"]],
  ]);
});
