import { expect, test } from "bun:test";
import { keepEnds, readMessages, reportBody, shareOut } from "../src/server/reports.ts";

const lines = (label: string, chars: number) => Array.from({ length: Math.ceil(chars / 50) + 1 }, (_, index) => `${label} line ${index}`.padEnd(49, ".")).join("\n").slice(0, chars);

test("a report that fits is every reply of the turn, in order", () => {
  expect(reportBody(["Reading the code.", "Tests pass.", "Done: fixed it."], 6000)).toBe("Reading the code.\n\nTests pass.\n\nDone: fixed it.");
});

test("a report too long drops the earliest narration first and keeps the final reply whole", () => {
  const final = `Result: the parser reads quoted fields.\n${lines("final", 2500)}\n48 tests pass. Commit 1a2b3c4.\nLeft: pick a name for the option.`;
  const replies = [lines("first", 2000), lines("second", 2000), lines("third", 1500), final];

  const body = reportBody(replies, 6000);

  expect(body.length).toBeLessThanOrEqual(6000);
  expect(body.endsWith(final)).toBe(true);
  expect(body).toContain(replies[2]!);
  expect(body).not.toContain("first line 0");
  expect(body).not.toContain("second line 0");
  expect(body.startsWith("[2 earlier replies from this turn (4,000 characters) left out. read_session has them.]")).toBe(true);
});

test("a final reply too long by itself keeps its start and its end, and says what was left out", () => {
  const final = `Result first.\n${lines("middle", 9000)}\nLeft: pick a name for the option.`;

  const body = reportBody([lines("narration", 1000), final], 6000);

  expect(body.length).toBeLessThanOrEqual(6000);
  expect(body.startsWith("[1 earlier reply from this turn (1,000 characters) left out.")).toBe(true);
  expect(body).toContain("Result first.");
  expect(body.endsWith("Left: pick a name for the option.")).toBe(true);
  expect(body).toMatch(/\[… [\d,]+ characters of this reply left out here\. read_session with last: 1 returns it whole\.\]/);
});

test("cutting the middle keeps within the limit, falls on line breaks and counts what it left out", () => {
  const text = lines("row", 10_000);
  let left = 0;
  const cut = keepEnds(text, 3000, (chars) => {
    left = chars;
    return `[${chars} left out]`;
  });

  expect(cut.length).toBeLessThanOrEqual(3000);
  const [head, , tail] = cut.split("\n\n");
  expect(text.startsWith(head!)).toBe(true);
  expect(text.endsWith(tail!)).toBe(true);
  expect(head!.endsWith(".")).toBe(true);
  expect(tail!.startsWith("row line")).toBe(true);
  expect(head!.length + left + tail!.length).toBe(text.length);
});

test("read_session's budget goes first to whole short messages, and the rest to the long ones", () => {
  expect(shareOut([100, 30_000, 200], 24_000, 4_000)).toEqual([100, 23_700, 200]);
  expect(shareOut([30_000, 30_000], 24_000, 4_000)).toEqual([12_000, 12_000]);
  expect(shareOut(Array(10).fill(9_000), 24_000, 4_000)).toEqual(Array(10).fill(4_000));
});

test("read_session gives a long report whole beside short messages, and cuts a huge one in the middle", () => {
  const report = `${lines("report", 9000)}\nLeft: pick a name for the option.`;
  const huge = `Huge start.\n${lines("huge", 40_000)}\nHuge end.`;

  const read = readMessages([
    { role: "user", text: "merge main" },
    { role: "assistant", text: report },
  ]);
  expect(read).toBe(`user: merge main\n\nassistant: ${report}`);

  const one = readMessages([{ role: "assistant", text: huge }]);
  expect(one.length).toBeLessThanOrEqual(24_000 + "assistant: ".length);
  expect(one).toContain("Huge start.");
  expect(one.endsWith("Huge end.")).toBe(true);
  expect(one).toMatch(/\[… [\d,]+ characters left out here\. read_session shows at most 24,000 characters of a message\.\]/);
});
