import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { appProgram, FLOOD_MS, MAX_NOTICES, Notices, postThrough, REPEAT_MS, type PostNotice } from "../src/server/notices.ts";
import { LEAD_GUIDANCE, sessionGuidance, SUB_GUIDANCE } from "../src/server/roles.ts";
import { Store, type Notice } from "../src/server/store.ts";
import { besideNotice, LAST_WORD_MS, SAME_EVENT_MS } from "../src/web/news.ts";

const folder = mkdtempSync(join(tmpdir(), "kerfl-notices-"));

function script(name: string, text: string): string {
  const path = join(folder, name);
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

function setup(post: PostNotice | null = null, windowMs = 20) {
  const store = new Store(":memory:");
  const notices = new Notices(store, post, windowMs);
  const newSession = (title: string) => store.createSession({ title, cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "full" }).id;
  return { store, notices, newSession, id: newSession("Ship the release") };
}

/** Collects what is shown without a window. */
function poster(works = true) {
  const shown: Notice[] = [];
  const post: PostNotice = async (notice) => {
    if (works) shown.push(notice);
    return works;
  };
  return { shown, post, texts: () => shown.map((notice) => notice.text) };
}

const said = (list: Notice[]) => list.map((notice) => `${notice.title}: ${notice.text}`);

test("the notify tool shows the message under the session's title", async () => {
  const { store, notices, id } = setup();
  const engine = new Engine(store, { accounts: [{ id: "a", vendor: "claude" }] } as any, {}, { notices });
  const call = async (args: object) => ((await handleMcp(engine, store, id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notify", arguments: args } })) as any).result;
  notices.listen(true, () => {});
  expect(await call({ message: " Staging is up. " })).toEqual({ content: [{ type: "text", text: "KerfL shows it to the user." }] });
  expect(said(notices.take())).toEqual(["Ship the release: Staging is up."]);
  expect((await call({ message: "  " })).isError).toBe(true);
  expect((await call({})).isError).toBe(true);
  const listed = (await handleMcp(engine, store, id, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as any;
  expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain("notify");
});

test("the same message again within a short time shows once, for that session, until it has paused", () => {
  const { notices, id, newSession } = setup();
  const other = newSession("Other");
  notices.add(id, "Still waiting", "script", 0);
  for (let at = 60_000; at <= 3 * REPEAT_MS; at += 60_000) expect(notices.add(id, "Still waiting", "script", at)).toContain("Not shown again");
  notices.add(other, "Still waiting", "script", 1000);
  expect(said(notices.take())).toEqual(["Ship the release: Still waiting", "Other: Still waiting"]);
  notices.add(id, "Still waiting", "script", 4 * REPEAT_MS);
  expect(said(notices.take())).toEqual(["Ship the release: Still waiting"]);
});

test("a session that sends many different messages is held to a few", () => {
  const { notices, id } = setup();
  for (let n = 0; n < MAX_NOTICES; n++) notices.add(id, `Step ${n}`, "script", n);
  expect(() => notices.add(id, "One more", "script", 100)).toThrow(`already showed ${MAX_NOTICES} notifications`);
  expect(notices.take()).toHaveLength(MAX_NOTICES);
  notices.add(id, "One more", "script", FLOOD_MS + 10);
  expect(notices.take().map((notice) => notice.text)).toEqual(["One more"]);
});

test("a long message is cut, and the title is the session's at the time it shows", () => {
  const { store, notices, id } = setup();
  notices.add(id, "x".repeat(5000), "script");
  store.updateSession(id, { title: "Renamed" });
  const [notice] = notices.take();
  expect(notice!.text).toHaveLength(300);
  expect(notice!.title).toBe("Renamed");
});

test("with the window open its page shows a notice, and nothing else does", async () => {
  const { shown, post } = poster();
  const { notices, id } = setup(post);
  const taken: Notice[] = [];
  let browser = 0;
  notices.listen(false, () => browser++);
  const close = notices.listen(true, () => taken.push(...notices.take()));
  notices.add(id, "Built", "agent");
  await Bun.sleep(60);
  expect([taken.length, shown.length, browser]).toEqual([1, 0, 0]);
  close();
  notices.add(id, "Built again", "agent");
  await Bun.sleep(5);
  expect([taken.length, shown.length, browser]).toEqual([1, 1, 0]);
});

test("a window that does not fetch a notice in time does not lose it", async () => {
  const { texts, post } = poster();
  const { notices, id } = setup(post);
  notices.listen(true, () => {});
  notices.add(id, "Built", "agent");
  expect(texts()).toEqual([]);
  await Bun.sleep(60);
  expect(texts()).toEqual(["Built"]);
  expect(notices.take()).toEqual([]);
});

test("a notice nothing can show now waits for the next window, also over a restart", async () => {
  const { post } = poster(false);
  const { store, notices, id } = setup(post);
  notices.add(id, "Torn down", "script");
  await Bun.sleep(5);
  const restarted = new Notices(store, null);
  expect(restarted.add(id, "And cleaned up", "script")).toContain("Kept");
  const taken: Notice[] = [];
  restarted.listen(true, () => taken.push(...restarted.take()));
  expect(said(taken)).toEqual(["Ship the release: Torn down", "Ship the release: And cleaned up"]);
  let nudged = 0;
  restarted.listen(true, () => nudged++);
  expect(nudged).toBe(0);
});

test("a deleted session's waiting notices go with it", () => {
  const { store, notices, id } = setup();
  notices.add(id, "Torn down", "script");
  store.deleteSessions([id]);
  expect(store.hasNotices()).toBe(false);
  expect(() => notices.add(id, "Again", "script")).toThrow();
});

test("the app's program is called with the notice, and its exit says whether it was shown", async () => {
  const out = join(folder, "posted");
  const notice: Notice = { id: 7, sessionId: "s-1", title: 'Say "hi"', text: "it's $HOME; done", at: 0 };
  expect(await postThrough(script("KerfL-ok", `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\n`))(notice)).toBe(true);
  const [flag, json] = readFileSync(out, "utf8").trim().split("\n");
  expect(flag).toBe("--notify");
  expect(JSON.parse(json!)).toEqual({ id: "7", title: 'Say "hi"', body: "it's $HOME; done", session: "s-1" });
  expect(await postThrough(script("KerfL-refused", "#!/bin/sh\nexit 1\n"))(notice)).toBe(false);
});

test("only the app the engine is part of is used, never one installed elsewhere", () => {
  const contents = join(folder, "KerfL.app", "Contents");
  for (const part of ["MacOS", "Resources"]) mkdirSync(join(contents, part), { recursive: true });
  expect(appProgram(join(contents, "Resources", "kerfl-engine"))).toBeNull();
  writeFileSync(join(contents, "MacOS", "KerfL"), "");
  expect(appProgram(join(contents, "Resources", "kerfl-engine"))).toBe(join(contents, "MacOS", "KerfL"));
  expect(appProgram()).toBeNull();
});

test("the end of a turn is no second notification when the agent's own was its last word", () => {
  const { store, notices, id } = setup();
  const lastWord = () => notices.latest(id)?.lastWord;
  const step = (name: string, createdAt: number) => store.appendToolCall(id, { callId: `${name}-${createdAt}`, parentCallId: null, name, summary: "", title: null, change: null, result: "", ok: true, createdAt });
  store.appendMessage(id, { role: "user", vendor: null, accountId: null, text: "go", createdAt: 1 });
  step("Bash", 2);
  expect(notices.latest(id)).toBeNull();
  notices.add(id, "All tests pass", "agent", 10);
  step("mcp__kerfl__wrap_up", 11);
  step("kerfl.update_todos", 12);
  store.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "a", text: "Done.", createdAt: 13 });
  expect(lastWord()).toBe(true);
  step("Bash", 14);
  expect(lastWord()).toBe(false);
  notices.add(id, "Deployed", "agent", 20);
  expect(lastWord()).toBe(true);
  store.appendMessage(id, { role: "user", vendor: null, accountId: null, text: "and now?", createdAt: 21 });
  expect(lastWord()).toBe(false);
  notices.add(id, "The teardown is done", "script", 30);
  expect(lastWord()).toBe(false);
  for (const [index, tool] of ["mcp__kerfl__start_session", "kerfl.run_in_terminal", "mcp__kerfl__computer_click", "mcp__other__notify"].entries()) {
    notices.add(id, `On to ${tool}`, "agent", FLOOD_MS * (index + 1));
    expect(lastWord()).toBe(true);
    step(tool, FLOOD_MS * (index + 1) + 1);
    expect(lastWord()).toBe(false);
  }
  notices.add(id, "Handed over", "agent", FLOOD_MS * 9);
  expect(lastWord()).toBe(true);
  notices.moreNews(id);
  expect(lastWord()).toBe(false);
});

test("KerfL's own news stands beside a session's notice, takes its place or is left out", () => {
  const notice = { id: 4, text: "Ready to deploy", at: 1000, lastWord: true };
  const soon = 1000 + SAME_EVENT_MS;
  expect(besideNotice("Finished.", true, null, soon)).toEqual({ body: "Finished.", replaces: null });
  expect(besideNotice("Finished.", true, notice, 1000 + LAST_WORD_MS)).toBeNull();
  expect(besideNotice("Finished.", true, notice, 1001 + LAST_WORD_MS)).toEqual({ body: "Finished.", replaces: null });
  expect(besideNotice("Finished.", true, { ...notice, lastWord: false }, soon)).toEqual({ body: "Finished.\nReady to deploy", replaces: "4" });
  expect(besideNotice("Finished.", true, { ...notice, lastWord: false }, soon + 1)).toEqual({ body: "Finished.", replaces: null });
  expect(besideNotice("Wants to run Bash.", false, notice, soon)).toEqual({ body: "Wants to run Bash.\nReady to deploy", replaces: "4" });
  expect(besideNotice("Wants to run Bash.", false, notice, soon + 1)).toEqual({ body: "Wants to run Bash.", replaces: null });
});

test("every session is told how to notify, at the end of what all sessions share", () => {
  for (const [parentId, shared] of [[null, LEAD_GUIDANCE], ["p", SUB_GUIDANCE]] as const) {
    const guidance = sessionGuidance({ parentId }, "http://127.0.0.1:1/api/sessions/s-1/notify");
    expect(guidance.startsWith(shared)).toBe(true);
    for (const words of ["call notify", "http://127.0.0.1:1/api/sessions/s-1/notify", "osascript", "terminal-notifier"]) expect(guidance.slice(shared.length)).toContain(words);
  }
});

/**
 * Plays a turn as Claude Code prints it, with a background task: "again" answers, and answers once more when the task
 * ended; "meanwhile" reads that the task ended before its first answer is over; "last" ends its turn right after its
 * notification. Each sends the notification through KerfL's tool server.
 */
const DEPLOYING_CLAUDE = `#!/usr/bin/env bun
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "s", ...event }) + "\\n");
const url = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]).mcpServers.kerfl.url;
const tasks = (...ids) => out({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((task_id) => ({ task_id })) });
const step = (id, name, input) => {
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  return () => out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
};
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
const end = (wake) => out({ type: "result", subtype: "success", result: "", ...(wake ? { origin: { kind: "task-notification" } } : {}) });
const ended = () => { out({ type: "system", subtype: "task_notification", task_id: "d", tool_use_id: "t1", status: "completed" }); tasks(); };
const { message } = JSON.parse((await Bun.stdin.stream().getReader().read().then(({ value }) => new TextDecoder().decode(value))).split("\\n")[0]);
const how = ["again", "meanwhile", "last"].find((word) => JSON.stringify(message.content).includes(word));
out({ type: "system", subtype: "init" });
out({ type: "user", isReplay: true, message });
const deployed = step("t1", "Bash", { command: "./deploy", run_in_background: how !== "last" });
if (how !== "last") tasks("d");
deployed();
const notified = step("t2", "mcp__kerfl__notify", { message: "Deploy news" });
await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notify", arguments: { message: "Deploy news" } } }) });
notified();
await Bun.sleep(10);
if (how === "again") { say("The deploy runs."); end(); await Bun.sleep(30); ended(); out({ type: "system", subtype: "init" }); }
if (how === "meanwhile") { ended(); out({ type: "user", isReplay: true, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>" } }); }
say(how === "last" ? "It is deployed." : "The deploy FAILED at step 3. What should I do?");
end(how === "again");
await Bun.sleep(20);
process.exit(0);
`;

test("a turn that goes on after its notification, with what a background task brought, shows its end", async () => {
  const store = new Store(":memory:");
  const notices = new Notices(store, null);
  mkdirSync(join(folder, "deploying"));
  script("deploying/claude", DEPLOYING_CLAUDE);
  const tools = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request): Promise<Response> => Response.json(await handleMcp(engine, store, new URL(request.url).pathname.slice(1), (await request.json()) as any)),
  });
  const accounts = [{ id: "a", vendor: "claude" as const, env: { PATH: `${join(folder, "deploying")}:${process.env.PATH}` } }];
  const engine: Engine = new Engine(store, { port: 0, accounts }, { claude: claudeDriver }, { notices, toolServerUrl: (id) => `http://127.0.0.1:${tools.port}/${id}` });
  const news: Record<string, unknown> = {};
  try {
    await Promise.all(
      ["again", "meanwhile", "last"].map(async (how) => {
        const { id } = store.createSession({ title: how, cwd: folder, vendor: "claude", accountId: "a", model: null, access: "full" });
        await engine.send(id, `deploy, ${how}`);
        expect(engine.activity(id)).toBe("idle");
        const notice = notices.latest(id)!;
        news[how] = besideNotice("Finished.", true, notice, notice.at + 1000)?.body ?? null;
      }),
    );
  } finally {
    await tools.stop(true);
  }
  expect(news).toEqual({ again: "Finished.\nDeploy news", meanwhile: "Finished.\nDeploy news", last: null });
}, 15_000);

/* The routes, on an engine of its own with a spare port and a data folder in the temp folder. */

const home = join(folder, "home");
const given = join(folder, "given");
let engine: Bun.Subprocess | undefined;
let base = "";

beforeAll(async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  base = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, "a"), { recursive: true });
  mkdirSync(join(folder, "bin"));
  // Notes the instructions it is given, and ends its turn.
  script(
    "bin/claude",
    `#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn":true,"email":"a@example.com"}'; exit 0; }
while [ $# -gt 0 ]; do [ "$1" = --append-system-prompt ] && printf '%s' "$2" > '${given}.part' && mv '${given}.part' '${given}'; shift; done
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"n"}'
`,
  );
  writeFileSync(join(home, "config.json"), JSON.stringify({ port, accounts: [{ id: "a", vendor: "claude", configDir: join(home, "a") }] }));
  engine = Bun.spawn([process.execPath, join(import.meta.dir, "../src/server/index.ts")], {
    env: { ...process.env, PATH: `${join(folder, "bin")}:${process.env.PATH}`, KERFL_HOME: home, PORT: String(port), NODE_ENV: "production" },
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let tries = 0; !(await fetch(`${base}/api/state`).then((reply) => reply.ok, () => false)); tries++) {
    if (tries > 300) throw new Error("The engine did not start.");
    await Bun.sleep(50);
  }
}, 30_000);

afterAll(async () => {
  engine?.kill();
  await engine?.exited;
  rmSync(folder, { recursive: true, force: true });
});

const post = (path: string, payload: unknown = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
const take = async () => ((await (await post("/api/notices/take")).json()) as { notices: Notice[] }).notices;
async function newSession(title: string): Promise<string> {
  const { id } = (await (await post("/api/sessions", { cwd: folder })).json()) as { id: string };
  await fetch(`${base}/api/sessions/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
  return id;
}

test("the line an agent is given sends a notification from any script, with whatever is in the message", async () => {
  const id = await newSession("Release watcher");
  await post(`/api/sessions/${id}/messages`, { text: "hi" });
  for (let tries = 0; !existsSync(given) && tries < 200; tries++) await Bun.sleep(50);
  const line = /`(curl [^`]+)`/.exec(readFileSync(given, "utf8"))![1]!;
  expect(line).toContain(`"What happened" ${base}/api/sessions/${id}/notify`);
  const run = Bun.spawnSync(["sh", "-ec", `NAME='it'"'"'s "blue" & 100% + more'\n${line.replace("What happened", "@$NAME is gone")}`]);
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ result: "Kept: KerfL's window is not open. It shows this when it next opens." });
  const [notice, ...more] = await take();
  expect(notice).toMatchObject({ sessionId: id, title: "Release watcher", text: `@it's "blue" & 100% + more is gone` });
  expect(more).toEqual([]);
  expect(await take()).toEqual([]);
}, 20_000);

test("a page is told that there is a notification to take, at once and when it opens later", async () => {
  const id = await newSession("Watch");
  const notify = (text: string) => fetch(`${base}/api/sessions/${id}/notify`, { method: "POST", body: text });
  /** Opens the page's event stream, runs `then`, and resolves once the page is told of notifications. */
  const told = async (then?: () => unknown) => {
    const abort = new AbortController();
    const stream = await fetch(`${base}/api/events?app=1`, { signal: abort.signal });
    let seen = "";
    void then?.();
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) if ((seen += chunk).includes("data: notices\n\n")) break;
    abort.abort();
    return seen;
  };
  expect(await told(() => notify("While open"))).toContain("data: notices");
  expect(said(await take())).toEqual(["Watch: While open"]);
  await notify("While closed");
  expect(await told()).toContain("data: notices");
  expect(said(await take())).toEqual(["Watch: While closed"]);
}, 15_000);

test("the state says what a session sent last, and only scripts on this Mac can send", async () => {
  const id = await newSession("State");
  const send = (body: string, headers: Record<string, string> = {}, to = id) => fetch(`${base}/api/sessions/${to}/notify`, { method: "POST", body, headers });
  const row = async () => ((await (await fetch(`${base}/api/state`)).json()) as { sessions: { id: string; notice: unknown }[] }).sessions.find((session) => session.id === id)!;
  expect((await row()).notice).toBeNull();
  expect((await send("x", { origin: "https://example.com" })).status).toBe(403);
  expect((await send("x", { origin: "null" })).status).toBe(403);
  expect((await send("x", {}, "nope")).status).toBe(404);
  expect((await send("  ")).status).toBe(400);
  expect((await fetch(`${base}/api/notices/take`, { method: "POST", body: "{}" })).status).toBe(415);
  expect((await row()).notice).toBeNull();
  expect((await send("Up")).status).toBe(200);
  expect((await row()).notice).toMatchObject({ text: "Up", lastWord: false });
});
