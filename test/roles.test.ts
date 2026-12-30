import { expect, test } from "bun:test";
import { FOR_USER_RULE, sessionGuidance } from "../src/server/roles.ts";

test("leads and sub-sessions alike are told what goes on the to-do list and in which state", () => {
  for (const parentId of [null, "lead"]) {
    const guidance = sessionGuidance({ parentId });
    expect(guidance).toContain("Mark what waits for the user needs_user, and ask the question itself in the chat");
    expect(guidance).toContain("When your turn ends, leave nothing in_progress unless something still runs for it");
  }
});

test("leads and sub-sessions alike are told what an item for the user has to carry, and leads what to do with one of a sub-session", () => {
  for (const part of ["what exactly to do or decide, where, what you recommend and what happens then", "files are", "links the page", "answers are", "Never write an item that only names a thing the user would have to go and find"]) expect(FOR_USER_RULE).toContain(part);
  for (const parentId of [null, "lead"]) expect(sessionGuidance({ parentId })).toContain(FOR_USER_RULE);
  expect(sessionGuidance({ parentId: null })).toContain("What a sub-session has on its list for the user reaches you with its detail, links, files and answers.");
});

test("leads and sub-sessions alike are told that KerfL tells the user of a sign-in that ran out", () => {
  for (const parentId of [null, "lead"]) expect(sessionGuidance({ parentId })).toContain("From then on do not ask the user to sign in again: carry on with what does not need the sign-in");
});

test("leads and sub-sessions alike are told how to read saved output without a card", () => {
  for (const parentId of [null, "lead"]) {
    const guidance = sessionGuidance({ parentId });
    expect(guidance).toContain("open it with the Read tool, or use grep, head, tail or sed -n with line numbers.");
    expect(guidance).toContain("Do not read such a file with a text pattern in sed, and do not cp it");
  }
});
