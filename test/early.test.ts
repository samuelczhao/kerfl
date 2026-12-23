import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDriver, claudeTurnsSince } from "../src/server/drivers/claude.ts";
import { stopEarly } from "../src/server/early.ts";
import { Engine } from "../src/server/engine.ts";
import { isMacBusy } from "../src/server/mac-load.ts";
import { Store } from "../src/server/store.ts";
import type { Account, TurnSetup } from "../src/server/types.ts";

/** A stand-in `claude` that notes its process id when it starts, and which process answered which message. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const note = (line) => appendFileSync(process.env.FAKE_LOG, line + "\\n");
if (!process.argv.includes("--input-format")) process.exit(0);
note("start " + process.pid);
for await (const chunk of process.stdin) {
  note("answer " + process.pid + " " + JSON.parse(String(chunk).split("\\n")[0]).message.content);
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "native-1" }) + "\\n");
  await Bun.sleep(Number(process.env.FAKE_EXIT_MS ?? 0));
  break;
}
note("exit " + process.pid);
process.exit(0);
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-early-"));
const log = join(dir, "log");
const realPath = process.env.PATH;
const account: Account = { id: "a", vendor: "claude", configDir: join(dir, "a"), env: { FAKE_LOG: log } };
beforeAll(() => {
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE);
  chmodSync(join(dir, "claude"), 0o755);
  process.env.PATH = `${dir}:${realPath}`;
});
afterEach(() => {
  stopEarly();
  rmSync(log, { force: true });
});
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

const setup: TurnSetup = { cwd: dir, account, nativeSessionId: "native-1", forkNative: false, planOnly: false, model: "opus", effort: "high", access: "auto", toolServerUrl: "http://127.0.0.1:1/mcp/s", guidance: "Be brief." };
const run = (prompt: string, change: Partial<TurnSetup> = {}) => claudeDriver.runTurn({ ...setup, ...change, prompt, signal: new AbortController().signal, onEvent: () => {} });
const lines = (word: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith(word)) : []);
const until = async (check: () => boolean) => {
  for (let tries = 0; !check(); tries++) {
    if (tries > 200) throw new Error("It never came.");
    await Bun.sleep(20);
  }
};
const alive = (pid: string) => {
  try {
    return process.kill(Number(pid), 0);
  } catch {
    return false;
  }
};
/** The conversation file as Claude Code keeps it, with one message in it. */
function conversationFile(id: string): string {
  const folder = join(dir, "a", "projects", "-some-folder");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "user", timestamp: "2026-12-23T10:00:00.000Z", message: { role: "user", content: "earlier" } })}\n`);
  return path;
}
/** Prepares a turn and returns the process that was started for it. */
async function prepared(change: Partial<TurnSetup> = {}): Promise<string> {
  const before = lines("start").length;
  claudeDriver.prepareTurn!({ ...setup, ...change });
  await until(() => lines("start").length > before);
  return lines("start").at(-1)!.split(" ")[1]!;
}

test("a turn runs in the process that was started for it while its message was typed", async () => {
  const pid = await prepared();
  claudeDriver.prepareTurn!(setup);
  expect((await run("hello")).outcome.status).toBe("ok");
  expect(lines("start")).toEqual([`start ${pid}`]);
  expect(lines("answer")).toEqual([`answer ${pid} hello`]);

  await run("again");
  expect(lines("start")).toHaveLength(2);
});

test("a turn that runs with anything else starts its own process", async () => {
  for (const change of [{ model: "haiku" }, { effort: "low" }, { access: "read" }, { guidance: "Be long." }, { nativeSessionId: "native-2" }, { account: { ...account, configDir: join(dir, "b") } }] satisfies Partial<TurnSetup>[]) {
    const pid = await prepared();
    await run("hello", change);
    expect(lines("answer").at(-1)).not.toContain(pid);
    stopEarly();
  }
});

test("a process that has not read what another turn added to its conversation is never used", async () => {
  const pid = await prepared();
  await run("on another model", { model: "haiku" });
  await until(() => !alive(pid));
  await run("back on the first");
  expect(lines("answer").map((line) => line.split(" ")[1])).not.toContain(pid);
});

test("a turn elsewhere or on a copy of the conversation leaves it, and preparing another turn or opening a terminal stops it", async () => {
  const first = await prepared();
  await run("elsewhere", { nativeSessionId: "native-2" });
  await run("a side question, on a copy of the conversation", { forkNative: true, planOnly: true });
  expect(alive(first)).toBe(true);
  const second = await prepared({ nativeSessionId: "native-3" });
  await until(() => !alive(first));
  expect(alive(second)).toBe(true);
  stopEarly();
  await until(() => !alive(second));
});

test("a process that ended by itself is not used", async () => {
  const pid = await prepared();
  process.kill(Number(pid), "SIGKILL");
  await until(() => !alive(pid));
  await Bun.sleep(20);
  expect((await run("hello")).outcome.status).toBe("ok");
});

test("typing prepares exactly the turn that sending the message starts, in a new session and in a resumed one", async () => {
  const store = new Store(":memory:");
  const engine = new Engine(store, { port: 0, accounts: [account] }, { claude: claudeDriver }, { toolServerUrl: (id) => `http://127.0.0.1:1/mcp/${id}` });
  const session = store.createSession({ title: "New session", cwd: dir, vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto" });
  for (const text of ["first", "second"]) {
    const before = lines("start").length;
    engine.prepareTurn(session.id);
    await until(() => lines("start").length > before);
    const pid = lines("start").at(-1)!.split(" ")[1]!;
    await engine.send(session.id, text);
    expect(lines("answer").filter((line) => line.endsWith(` ${text}`))).toEqual([`answer ${pid} ${text}`]);
  }

  engine.prepareTurn(session.id);
  await until(() => lines("start").length === 3);
  const waiting = lines("start").at(-1)!.split(" ")[1]!;
  engine.openTerminal(session.id);
  await until(() => !alive(waiting));
  const started = lines("start").length;
  engine.prepareTurn(session.id);
  await Bun.sleep(100);
  expect(lines("start")).toHaveLength(started);
});

test("deleting a session ends the process that waits in its folder", async () => {
  const store = new Store(":memory:");
  const engine = new Engine(store, { port: 0, accounts: [account] }, { claude: claudeDriver });
  const session = store.createSession({ title: "New session", cwd: dir, vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto" });
  await engine.prepareTurn(session.id);
  await until(() => lines("start").length === 1);
  const waiting = lines("start")[0]!.split(" ")[1]!;
  await engine.deleteSession(session.id);
  await until(() => !alive(waiting));
});

test("a waiting process that was not used ends by itself once its input is closed", async () => {
  const pid = await prepared();
  stopEarly();
  await until(() => !alive(pid));
  expect(lines("exit")).toContain(`exit ${pid}`);
});

test("a process that waits while its conversation is carried on elsewhere is not used, one whose file only got a new time is", async () => {
  const file = conversationFile("native-1");
  const kept = await prepared();
  utimesSync(file, new Date(), new Date());
  await run("nothing new");
  expect(lines("answer").at(-1)).toContain(kept);

  const outdated = await prepared();
  appendFileSync(file, `${JSON.stringify({ type: "user", timestamp: "2026-12-23T11:00:00.000Z", message: { role: "user", content: "said in the Claude app" } })}\n`);
  await run("after the app");
  expect(lines("answer").at(-1)).not.toContain(outdated);
  await until(() => !alive(outdated));
});

test("a head start waits until the process that just answered in the conversation has written its last lines and exited", async () => {
  const slow = { account: { ...account, env: { FAKE_LOG: log, FAKE_EXIT_MS: "300" } } };
  await run("hello", slow);
  const answered = lines("start").at(-1)!.split(" ")[1]!;
  claudeDriver.prepareTurn!({ ...setup, ...slow });
  await until(() => lines("start").length === 2);
  const all = readFileSync(log, "utf8").trim().split("\n");
  expect(all).toContain(`exit ${answered}`);
  expect(all.indexOf(`exit ${answered}`)).toBeLessThan(all.indexOf(lines("start").at(-1)!));

  await run("again", slow);
  claudeDriver.prepareTurn!({ ...setup, ...slow });
  await run("at once", slow);
  expect(lines("answer").at(-1)).toEndWith("at once");
  await Bun.sleep(400);
  expect(lines("start")).toHaveLength(3);
});

test("the cost line an unused process leaves changes nothing that KerfL reads back", async () => {
  const file = conversationFile("native-9");
  const before = await claudeTurnsSince(account, "native-9", 0);
  expect(before).toHaveLength(1);
  appendFileSync(file, `${JSON.stringify({ type: "cost-state", sessionId: "native-9", totalCostUSD: 0.01 })}\n`.repeat(50));
  expect(await claudeTurnsSince(account, "native-9", 0)).toEqual(before);
});

test("a message that is only likely gets no head start while the Mac is busy, one being typed does", async () => {
  let busy = true;
  const store = new Store(":memory:");
  const engine = new Engine(store, { port: 0, accounts: [account] }, { claude: claudeDriver }, { isMacBusy: async () => busy });
  const session = store.createSession({ title: "New session", cwd: dir, vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto" });
  await engine.prepareTurn(session.id, false);
  await Bun.sleep(150);
  expect(lines("start")).toHaveLength(0);
  await engine.prepareTurn(session.id, true);
  await until(() => lines("start").length === 1);
  stopEarly();
  busy = false;
  await engine.prepareTurn(session.id, false);
  await until(() => lines("start").length === 2);
});

test("the Mac counts as busy at two waiting jobs per core, or when macOS warns that memory is short", async () => {
  const normal = async () => 1;
  expect(await isMacBusy(1.9, normal)).toBe(false);
  expect(await isMacBusy(2, normal)).toBe(true);
  expect(await isMacBusy(0, async () => 2)).toBe(true);
  expect(typeof (await isMacBusy(0))).toBe("boolean");
});
