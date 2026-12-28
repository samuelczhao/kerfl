import { expect, test } from "bun:test";
import { sessionGuidance } from "../src/server/roles.ts";

test("leads and sub-sessions alike are told how to read saved output without a card", () => {
  for (const parentId of [null, "lead"]) {
    const guidance = sessionGuidance({ parentId });
    expect(guidance).toContain("open it with the Read tool, or use grep, head, tail or sed -n with line numbers.");
    expect(guidance).toContain("Do not read such a file with a text pattern in sed, and do not cp it");
  }
});
