import { expect, test } from "bun:test";
import { AWAY_MS, isBack, noteHere, noteSent, readPresence } from "../src/web/away.ts";

const HOUR = 60 * 60_000;
const EVENING = new Date(2026, 2, 3, 22, 0).getTime();
const at = (hours: number) => EVENING + hours * HOUR;

test("the first visit is no return, and neither is a short break", () => {
  const first = noteHere(null, EVENING);
  expect(first).toEqual({ hereAt: EVENING, leftAt: null, offered: false });
  expect(isBack(null, EVENING)).toBe(false);
  expect(isBack(first, EVENING + AWAY_MS - 1)).toBe(false);
  expect(noteHere(first, at(1))).toEqual({ hereAt: at(1), leftAt: null, offered: false });
});

test("after a long absence the report is on offer from the last sign of the user", () => {
  const before = noteHere(null, EVENING);
  expect(isBack(before, EVENING + AWAY_MS)).toBe(true);
  const back = noteHere(before, at(10));
  expect(back).toEqual({ hereAt: at(10), leftAt: EVENING, offered: true });
  expect(noteHere(back, at(11))).toEqual({ hereAt: at(11), leftAt: EVENING, offered: true });
});

test("a short look in the night does not cut the report short, unless it was opened then", () => {
  const look = noteHere(noteHere(null, EVENING), at(4));
  expect(noteHere(look, at(10)).leftAt).toBe(EVENING);
  expect(noteHere({ ...look, offered: false }, at(10))).toEqual({ hereAt: at(10), leftAt: at(4), offered: true });
});

test("a message sent from elsewhere moves the start, or shows that the user was not away at all", () => {
  const back = noteHere(noteHere(null, EVENING), at(10));
  expect(noteSent(back, null)).toEqual(back);
  expect(noteSent(back, at(-1))).toEqual(back);
  expect(noteSent(back, at(2))).toEqual({ ...back, leftAt: at(2) });
  expect(noteSent(back, at(9))).toMatchObject({ leftAt: at(9), offered: false });
});

test("what the page kept is read back, and anything else is as if nothing was kept", () => {
  const kept = { hereAt: EVENING, leftAt: at(-20), offered: true };
  expect(readPresence(JSON.stringify(kept))).toEqual(kept);
  for (const broken of [null, "", "null", "{}", '{"hereAt":"now"}', "[1"]) expect(readPresence(broken)).toBeNull();
});
