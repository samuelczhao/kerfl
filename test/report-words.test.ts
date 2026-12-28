import { expect, test } from "bun:test";
import type { CardRecord } from "../src/server/cards.ts";
import type { FolderStatus } from "../src/server/git.ts";
import { accountWords, cardWords, countWords, fieldTime, folderWords } from "../src/web/report-words.ts";

const folder = (filesChanged: number, base: Partial<NonNullable<FolderStatus["base"]>> | null): FolderStatus => ({
  branch: "work",
  filesChanged,
  linesAdded: 0,
  linesRemoved: 0,
  base: base && { name: "main", commit: "abc", commits: 0, ahead: 0, ...base },
});

test("the counts name only the groups there are, most urgent first", () => {
  expect(countWords(["finished", "needs_you", "finished", "stuck", "needs_you"])).toBe("2 need you, 1 stuck, 2 finished");
  expect(countWords(["needs_you", "working"])).toBe("1 needs you, 1 still working");
  expect(countWords([])).toBe("");
});

test("a folder's work is said in commits ahead of its base and files not committed", () => {
  expect(folderWords(null)).toBe("");
  expect(folderWords(folder(0, null))).toBe("");
  expect(folderWords(folder(2, { commits: 3, ahead: 3 }))).toBe("3 commits ahead of main, 2 files not committed");
  expect(folderWords(folder(1, { commits: 1, ahead: 0 }))).toBe("1 commit, all in main, 1 file not committed");
});

test("the accounts say where a session ran and whether it switched", () => {
  expect(accountWords([])).toBe("");
  expect(accountWords(["Work"])).toBe("on Work");
  expect(accountWords(["Work", "Home", "Work"])).toBe("switched from Work to Home, then Work");
});

test("a card that is over says how it ended, and after how long where that is known", () => {
  const card = (ending: CardRecord["ending"]) =>
    cardWords({ id: "card", sessionId: "s", title: "Release", tool: "Bash", summary: "make", toolUseId: null, askedAt: 0, endedAt: 3 * 3_600_000, ending });
  expect(card("allowed")).toBe("You answered after 3 hours.");
  expect(card("always_allowed")).toBe("You answered after 3 hours.");
  expect(card("refused")).toBe("You said no after 3 hours.");
  expect(card("ran_out")).toBe("Not allowed: nobody answered in 3 hours.");
  expect(card("cut_off")).toBe("Never answered: KerfL restarted.");
  expect(card("stopped")).toBe("Never answered: the session was stopped after 3 hours.");
  expect(card("withdrawn")).toBe("Never answered: the agent stopped waiting after 3 hours.");
});

test("a time fills the start field in the user's own time zone and reads back the same", () => {
  const at = new Date(2026, 2, 3, 9, 5).getTime();
  expect(fieldTime(at)).toBe("2026-03-03T09:05");
  expect(new Date(fieldTime(at)).getTime()).toBe(at);
});
