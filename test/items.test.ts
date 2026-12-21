import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseNextStep } from "../src/server/mcp.ts";
import { sendableFile } from "../src/server/preview.ts";
import { terminalText } from "../src/server/terminal.ts";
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

test("a proposed task starts as a sub-session once, or is dismissed", async () => {
  const { Engine } = await import("../src/server/engine.ts");
  const { store, id } = storeWithSession();
  const engine = new Engine(store, { accounts: [{ id: "a", vendor: "claude" }] } as any, {});
  const proposal = engine.addItem(id, { kind: "proposal", title: "Fix typo", prompt: "Fix it.", worktree: false, status: "open", childId: null });
  const dismissed = engine.addItem(id, { kind: "proposal", title: "Other", prompt: "Other.", worktree: false, status: "open", childId: null });
  expect(await engine.answerProposal(id, dismissed.id, false)).toMatchObject({ status: "dismissed", childId: null });
  const started = await engine.answerProposal(id, proposal.id, true);
  expect(started).toMatchObject({ status: "started" });
  if (started.kind !== "proposal") throw new Error("not a proposal");
  expect(store.getSession(started.childId!)?.parentId).toBe(id);
  await expect(engine.answerProposal(id, proposal.id, true)).rejects.toThrow("already answered");
  expect(typeof engine.stopChild(id, started.childId!)).toBe("boolean");
  expect(() => engine.stopChild(started.childId!, id)).toThrow("its own sub-sessions");
});

test("a handed-off task continues in a copy of the conversation under its own title", async () => {
  const { Engine } = await import("../src/server/engine.ts");
  const { store, id } = storeWithSession();
  store.appendMessage(id, { role: "user", vendor: null, accountId: null, text: "build the thing" });
  const engine = new Engine(store, { accounts: [{ id: "a", vendor: "claude" }] } as any, {});
  const copy = engine.handOff(id, "Build the thing", "Finish step 3.");
  expect(copy).toMatchObject({ title: "Build the thing", parentId: null });
  expect(store.listMessages(copy.id).map((message) => message.text)).toContain("build the thing");
  expect(store.listMessages(copy.id).find((message) => message.role === "note")?.text).toContain("Finish step 3.");
  expect(store.listMessages(id).at(-1)?.text).toContain("Handed");
});

test("a terminal reads as the lines it ended up showing", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const shown = terminalText([bytes("\x1b[32m$\x1b[0m bun test\r\n"), bytes("running 10%\rrunning 100%\r\n"), bytes("12 pass\r\nab\bc\r\n\r\n")], 10);
  expect(shown).toBe("$ bun test\nrunning 100%\n12 pass\nac");
  expect(terminalText([bytes("one\r\ntwo\r\nthree\r\n")], 2)).toBe("two\nthree");
});

test("the @ file list never opens the folders macOS guards, unless the session works inside one", async () => {
  const { walkFolder } = await import("../src/server/git.ts");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-home-")));
  for (const path of ["Downloads/secret.pdf", "Pictures/Photos Library.photoslibrary/db", "Pictures/cat.png", "code/app.ts"]) {
    mkdirSync(join(home, dirname(path)), { recursive: true });
    writeFileSync(join(home, path), "x");
  }
  const guarded = new Set([join(home, "Downloads"), join(home, "Pictures")]);
  expect(await walkFolder(home, guarded)).toEqual(["code/app.ts"]);
  expect(await walkFolder(join(home, "Pictures"), guarded)).toEqual(["cat.png"]);
});
