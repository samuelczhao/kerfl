import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjectName, importClaudeAppSessions, listClaudeAppSessions } from "../src/server/claude-app.ts";
import { parseClaudeTurns } from "../src/server/drivers/claude.ts";
import { Store } from "../src/server/store.ts";
import type { Account } from "../src/server/types.ts";

const line = (entry: Record<string, unknown>) => `${JSON.stringify(entry)}\n`;
const said = (type: "user" | "assistant", text: string, at: string, extra: Record<string, unknown> = {}) =>
  line({ type, timestamp: at, ...extra, message: type === "user" ? { content: text } : { model: "claude-opus-5-5", content: [{ type: "text", text }] } });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "kerfl-claude-app-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const gone = join(repo, ".claude", "worktrees", "removed-one");
  const configDir = join(root, "claude-config");
  const app = join(root, "app");
  const current = join(app, "login-a", "org-a");
  const older = join(app, "login-b", "org-b");
  mkdirSync(current, { recursive: true });
  mkdirSync(older, { recursive: true });

  const record = (folder: string, fields: Record<string, unknown>) => writeFileSync(join(folder, `${fields.sessionId}.json`), JSON.stringify({ recordKind: "ccd", ...fields }));
  record(current, { sessionId: "local_parent", cliSessionId: "native-parent", cwd: repo, title: "Parent", model: "claude-fable-5-2", effort: "xhigh", permissionMode: "auto", lastActivityAt: Date.parse("2026-12-16T18:48:00Z") });
  record(current, { sessionId: "local_child", cliSessionId: "native-child", cwd: gone, title: "Child", model: "claude-opus-5-5", effort: "high", permissionMode: "default", lastActivityAt: 3000, spawnedFrom: { sessionId: "local_parent" } });
  record(current, { sessionId: "local_archived", cliSessionId: "native-archived", cwd: repo, title: "Archived", isArchived: true, lastActivityAt: 4000 });
  record(older, { sessionId: "local_other_login", cliSessionId: "native-other", cwd: repo, title: "Other login", lastActivityAt: 1000 });

  const parentFile = join(configDir, "projects", claudeProjectName(repo), "native-parent.jsonl");
  const childFile = join(configDir, "projects", claudeProjectName(gone), "native-child.jsonl");
  mkdirSync(join(parentFile, ".."), { recursive: true });
  mkdirSync(join(childFile, ".."), { recursive: true });
  writeFileSync(
    parentFile,
    said("user", "<system-reminder>\nnote for the agent\n</system-reminder>\nplan the release", "2026-12-01T10:00:00Z") +
      said("assistant", "Here is the plan.", "2026-12-01T10:00:05Z") +
      said("user", "Summary of the earlier part", "2026-12-01T10:01:00Z", { isCompactSummary: true }) +
      said("user", "go", "2026-12-01T10:02:00Z"),
  );
  writeFileSync(childFile, said("user", "check the install", "2026-12-02T09:00:00Z") + said("assistant", "It installs.", "2026-12-02T09:00:09Z"));
  const accounts: Account[] = [{ id: "claude-a", vendor: "claude", configDir }];
  return { app, repo, gone, configDir, parentFile, accounts };
}

test("lists the open sessions of the login the Claude app used last, parents first", async () => {
  const { app } = fixture();
  const sessions = await listClaudeAppSessions(app);
  expect(sessions.map((session) => session.title)).toEqual(["Parent", "Child"]);
  expect(sessions[0]).toMatchObject({ model: "fable", effort: "xhigh", access: "auto", parentAppId: null });
  expect(sessions[1]).toMatchObject({ model: "opus", effort: "high", access: "ask", parentAppId: "local_parent" });
});

test("reading a conversation drops system reminders and compaction summaries", () => {
  const { parentFile } = fixture();
  const raw = require("node:fs").readFileSync(parentFile, "utf8");
  expect(parseClaudeTurns(raw, 0).map((turn) => [turn.role, turn.text])).toEqual([
    ["user", "plan the release"],
    ["assistant", "Here is the plan."],
    ["user", "go"],
  ]);
});

test("opens each session with its conversation, resumes it as a fork, and brings over later turns until KerfL runs its own", async () => {
  const { app, repo, configDir, parentFile, accounts } = fixture();
  const store = new Store(":memory:");
  const sessions = await listClaudeAppSessions(app);

  expect(await importClaudeAppSessions(store, accounts, sessions, () => false)).toEqual({ opened: 2, updated: 0, skipped: [] });
  const parent = store.findImported("local_parent")!.session;
  const child = store.findImported("local_child")!.session;
  expect(parent).toMatchObject({ title: "Parent", cwd: repo, accountId: "claude-a", model: "fable", access: "auto", parentId: null, createdAt: Date.parse("2026-12-01T10:00:00Z") });
  expect(child).toMatchObject({ parentId: parent.id, cwd: repo });
  expect(store.listMessages(parent.id).map((message) => message.text)).toEqual(["plan the release", "Here is the plan.", "go"]);
  expect(store.getCursor(parent.id, "claude")).toMatchObject({ nativeSessionId: "native-parent", seenSeq: 3, forkOnResume: true });
  expect(existsSync(join(configDir, "projects", claudeProjectName(repo), "native-child.jsonl"))).toBe(true);

  appendFileSync(parentFile, said("assistant", "Released.", "2026-12-01T10:03:00Z"));
  expect(await importClaudeAppSessions(store, accounts, sessions, () => false)).toEqual({ opened: 0, updated: 1, skipped: [] });
  expect(store.listMessages(parent.id).at(-1)?.text).toBe("Released.");
  expect(store.getCursor(parent.id, "claude").seenSeq).toBe(4);

  store.setCursor(parent.id, "claude", { nativeSessionId: "kerfl-fork", seenSeq: 6, forkOnResume: false });
  appendFileSync(parentFile, said("assistant", "Said in the app after KerfL moved on.", "2026-12-01T10:04:00Z"));
  expect(await importClaudeAppSessions(store, accounts, sessions, () => false)).toEqual({ opened: 0, updated: 0, skipped: [] });
  expect(store.listMessages(parent.id).at(-1)?.text).toBe("Released.");
  expect(store.listSessions()).toHaveLength(2);
  expect(store.importedUntilTimes().get(parent.id)).toBe(Date.parse("2026-12-01T10:03:00Z"));
});

test("an imported session sits in the list where the Claude app last had activity, even after its last turn", async () => {
  const { app, accounts } = fixture();
  const store = new Store(":memory:");
  await importClaudeAppSessions(store, accounts, await listClaudeAppSessions(app), () => false);
  expect(store.listSessions().map((session) => [session.title, session.updatedAt])).toEqual([
    ["Parent", Date.parse("2026-12-16T18:48:00Z")],
    ["Child", Date.parse("2026-12-02T09:00:09Z")],
  ]);
});

test("the Claude app's own notices are left out, while a sub-session's brief, messages from other sessions and pastes are kept", () => {
  const raw =
    said("user", "Background (from the session that started this one): check the install", "2026-12-01T10:00:00Z", { turnOrigin: "host_synthetic" }) +
    said("user", "<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>", "2026-12-01T10:01:00Z", { turnOrigin: "sdk" }) +
    said("user", "<ci-monitor-event>checks failed</ci-monitor-event>", "2026-12-01T10:02:00Z", { turnOrigin: "auto_continuation" }) +
    said("user", "Scheduled nudge from the app", "2026-12-01T10:03:00Z", { turnOrigin: "host_synthetic" }) +
    said("user", "Another Claude session sent this: rebase first", "2026-12-01T10:04:00Z", { turnOrigin: "peer", origin: { kind: "peer" } }) +
    said("user", '<pasted_content id="ab12">\nthe log\n</pasted_content> what broke?', "2026-12-01T10:05:00Z", { turnOrigin: "human", origin: { kind: "human" } });
  expect(parseClaudeTurns(raw, 0).map((turn) => turn.text)).toEqual([
    "Background (from the session that started this one): check the install",
    "Another Claude session sent this: rebase first",
    "the log\n what broke?",
  ]);
});

test("bringing a session over again rebuilds its transcript from the app's conversation and keeps KerfL's own notes", async () => {
  const { app, parentFile, accounts } = fixture();
  const store = new Store(":memory:");
  const sessions = await listClaudeAppSessions(app);
  await importClaudeAppSessions(store, accounts, sessions, () => false);
  const parent = store.findImported("local_parent")!.session;
  store.appendMessage(parent.id, { role: "system", vendor: null, accountId: null, text: "Switched accounts.", createdAt: Date.parse("2026-12-01T10:01:30Z") });
  store.replaceMessages(parent.id, [{ role: "user", vendor: null, accountId: null, text: "stale copy", createdAt: 1 }, ...store.listMessages(parent.id)]);
  appendFileSync(parentFile, said("assistant", "Released.", "2026-12-01T10:03:00Z"));

  expect((await importClaudeAppSessions(store, accounts, sessions, () => false)).updated).toBe(1);
  expect(store.listMessages(parent.id).map((message) => `${message.seq}:${message.role}:${message.text}`)).toEqual([
    "1:user:plan the release",
    "2:assistant:Here is the plan.",
    "3:system:Switched accounts.",
    "4:user:go",
    "5:assistant:Released.",
  ]);
  expect(store.getCursor(parent.id, "claude")).toMatchObject({ seenSeq: 5, forkOnResume: true });
  expect((await importClaudeAppSessions(store, accounts, sessions, () => false)).updated).toBe(0);
});

test("skips a session whose conversation file is in no account folder", async () => {
  const { app } = fixture();
  const store = new Store(":memory:");
  const result = await importClaudeAppSessions(store, [{ id: "empty", vendor: "claude", configDir: mkdtempSync(join(tmpdir(), "kerfl-empty-")) }], await listClaudeAppSessions(app), () => false);
  expect(result.opened).toBe(0);
  expect(result.skipped.map((skip) => skip.title)).toEqual(["Parent", "Child"]);
});
