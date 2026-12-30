import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine, type UiEvent } from "../src/server/engine.ts";
import { isCommand } from "../src/server/handoff.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, TurnRequest, TurnResult } from "../src/server/types.ts";

/**
 * A stand-in `claude` in the middle of a command. It holds the messages that come meanwhile, drops one when it is asked to,
 * and reads the rest when it is told to read one now, or when one says "end": then the command has ended by itself.
 */
const FAKE_CLAUDE = `#!/usr/bin/env bun
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
const read = ({ uuid, message }) => out({ type: "user", isReplay: true, uuid, message });
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
const waiting = [];
let begun = false;
for await (const line of console) {
  const sent = JSON.parse(line);
  if (sent.type === "control_request" && sent.request.subtype === "cancel_async_message") {
    const at = waiting.findIndex(({ uuid }) => uuid === sent.request.message_uuid);
    if (at !== -1) waiting.splice(at, 1);
    out({ type: "control_response", response: { subtype: "success", request_id: sent.request_id, response: { cancelled: at !== -1 } } });
  } else if (sent.type === "control_request" && sent.request.subtype === "interrupt" && sent.request.send_now) {
    say("Half of the");
    out({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    for (const message of waiting.splice(0)) { read(message); say("Read now: " + message.message.content); }
    out({ type: "result", subtype: "success", is_error: false, result: "" });
  } else if (sent.type === "user" && !begun) {
    begun = true;
    read(sent);
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make all" } }] } });
  } else if (sent.type === "user") {
    waiting.push(sent);
    if (sent.message.content !== "end") continue;
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "built" }] } });
    waiting.forEach(read);
    say("Read: " + waiting.splice(0).map(({ message }) => message.content).join(", "));
    out({ type: "result", subtype: "success", is_error: false, result: "" });
  }
}
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-unread-"));
writeFileSync(join(dir, "claude"), FAKE_CLAUDE);
chmodSync(join(dir, "claude"), 0o755);
const realPath = process.env.PATH;
process.env.PATH = `${dir}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude", label: "Claude A", configDir: join(dir, "a") }] };

function setup(driver: Driver = claudeDriver) {
  const store = new Store(":memory:");
  const engine = new Engine(store, config, { claude: driver });
  const { id } = store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "claude-a", model: null, access: "full" });
  const events: UiEvent[] = [];
  engine.subscribe(id, (event) => events.push(event));
  return {
    engine,
    store,
    id,
    /** What the page was told waits, each time that changed. */
    told: () => events.flatMap((event) => (event.kind === "unread" ? [event.seqs] : event.kind === "taken_back" ? [`${event.seq} taken back`] : [])),
    said: () => store.listMessages(id).map(({ role, text }) => `${role}: ${text}`),
  };
}

async function until(ok: () => boolean): Promise<void> {
  for (let tries = 0; !ok(); tries++) {
    if (tries > 1000) throw new Error("It did not come to that.");
    await Bun.sleep(5);
  }
}

/** A turn whose agent is in the middle of a command. */
async function inTheMiddle() {
  const ctx = setup();
  const turn = ctx.engine.send(ctx.id, "build it");
  await until(() => ctx.engine.liveEvents(ctx.id).some(({ type }) => type === "tool"));
  return { ...ctx, turn };
}

test("messages sent during a step wait until the agent has read them", async () => {
  const { engine, id, turn, told, said } = await inTheMiddle();
  expect(engine.unreadSeqs(id)).toEqual([]);
  await engine.send(id, "use the short names");
  await engine.send(id, "and the new folder");
  expect(engine.unreadSeqs(id)).toEqual([2, 3]);

  await engine.send(id, "end");
  await turn;
  expect(engine.unreadSeqs(id)).toEqual([]);
  expect(told()).toEqual([[2], [2, 3], [2, 3, 4], [3, 4], [4], []]);
  expect(said().at(-1)).toBe("assistant: Read: use the short names, and the new folder, end");
});

test("a message that waits can be taken back, and then the agent never reads it and nothing of it is kept", async () => {
  const { engine, id, turn, told, said } = await inTheMiddle();
  await engine.send(id, "why that one?");
  await engine.send(id, "use the short names");
  expect(await engine.takeBack(id, 2)).toBe(true);
  expect(engine.unreadSeqs(id)).toEqual([3]);
  expect(told().slice(-2)).toEqual([[3], "2 taken back"]);
  expect(await engine.takeBack(id, 2)).toBe(false);

  await engine.send(id, "end");
  await turn;
  expect(said()).toEqual(["user: build it", "user: use the short names", "user: end", "assistant: Read: use the short names, end"]);
  expect(await engine.takeBack(id, 3)).toBe(false);
});

test("the newest can be taken back too, and the turn still ends with its own answer", async () => {
  const { engine, id, turn, said } = await inTheMiddle();
  await engine.send(id, "use the short names");
  await engine.send(id, "why that one?");
  expect(await engine.takeBack(id, 3)).toBe(true);
  expect(engine.unreadSeqs(id)).toEqual([2]);
  await engine.send(id, "end");
  await turn;
  expect(said().at(-1)).toBe("assistant: Read: use the short names, end");
});

test("a message that waits can be read at once, and what was written until then stands on its own", async () => {
  const { engine, id, turn, said } = await inTheMiddle();
  expect(engine.readNow(id, 1)).toBe(false);
  await engine.send(id, "stop, use the other branch");
  expect(engine.readNow(id, 2)).toBe(true);
  await turn;
  expect(engine.unreadSeqs(id)).toEqual([]);
  expect(said()).toEqual(["user: build it", "user: stop, use the other branch", "assistant: Half of the", "assistant: Read now: stop, use the other branch"]);
  expect(engine.readNow(id, 2)).toBe(false);
});

/** An agent that says something and ends its first turn with `end`, with the message that came meanwhile unread. */
function endsUnread(end: (request: TurnRequest) => Promise<TurnResult["outcome"]>) {
  const calls: TurnRequest[] = [];
  const ctx = setup({
    vendor: "claude",
    runTurn: async (request): Promise<TurnResult> => {
      calls.push(request);
      if (calls.length > 1) return { outcome: { status: "ok" }, nativeSessionId: "native", text: "Noted." };
      request.onSteerable?.(() => true);
      await ctx.engine.send(ctx.id, "use the short names");
      return { outcome: await end(request), nativeSessionId: "native", text: "It said this before it looked.", unread: 1 };
    },
  });
  return { ...ctx, calls };
}

test("a message the agent had not read when the user stopped it, or when its turn failed, is given to it with the next one", async () => {
  const stopped = endsUnread(async (request) => {
    stopped.engine.stop(stopped.id);
    if (!request.signal.aborted) await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
    return { status: "stopped" };
  });
  const failed = endsUnread(async () => ({ status: "error", detail: "The model is not available." }));
  const crashed = endsUnread(async () => Promise.reject(new Error("The program is gone.")));

  for (const { engine, id, calls } of [stopped, failed, crashed]) {
    await engine.send(id, "build it");
    expect(engine.unreadSeqs(id)).toEqual([]);
    await engine.send(id, "go on");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt.match(/User: use the short names/g)).toHaveLength(1);
    expect(calls[1]!.prompt).toEndWith("go on");
    await engine.send(id, "and now?");
    expect(calls[2]!.prompt).toBe("and now?");
  }
});

test("a slash command runs as one whatever is still unread, and the next message brings that along", async () => {
  const stopped = endsUnread(async (request) => {
    stopped.engine.stop(stopped.id);
    if (!request.signal.aborted) await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
    return { status: "stopped" };
  });
  const failed = endsUnread(async () => ({ status: "error", detail: "The model is not available." }));
  for (const { engine, id, calls } of [stopped, failed]) {
    await engine.send(id, "build it");
    await engine.send(id, "/compact");
    await engine.send(id, "/plugin:check src/a.ts");
    expect(calls.slice(1).map(({ prompt }) => prompt)).toEqual(["/compact", "/plugin:check src/a.ts"]);
    await engine.send(id, "go on");
    expect(calls[3]!.prompt.match(/User: use the short names/g)).toHaveLength(1);
    expect(calls[3]!.prompt).toEndWith("go on");
    await engine.send(id, "/compact");
    await engine.send(id, "and now?");
    expect(calls.slice(4).map(({ prompt }) => prompt)).toEqual(["/compact", "and now?"]);
  }
});

test("what only begins like a command brings what is unread along, as any message does", async () => {
  for (const text of ["/Users/me/app.log says why", "/src/a.ts:12 fails", "/ is full"]) {
    const { engine, id, calls } = endsUnread(async () => ({ status: "error", detail: "The model is not available." }));
    await engine.send(id, "build it");
    await engine.send(id, text);
    expect(calls[1]!.prompt).toContain("User: use the short names");
    expect(calls[1]!.prompt).toEndWith(text);
  }
  expect(["/compact", "/compact keep the plan", "/plugin:skill", "/apps/web:deploy now", "/mcp__docs__find a\nb"].every(isCommand)).toBe(true);
});

test("what a command went out without comes next, however much was said during the command, which is not said again", async () => {
  const long = "x".repeat(3900);
  const calls: TurnRequest[] = [];
  const { engine, id } = setup({
    vendor: "claude",
    runTurn: async (request): Promise<TurnResult> => {
      calls.push(request);
      request.onSteerable?.(() => true);
      if (calls.length === 1) {
        // Stopped before it wrote a word, with eleven messages unread.
        for (let part = 1; part < 10; part++) await engine.send(id, `early ${part} ${long}`);
        await engine.send(id, "use the short names");
        await engine.send(id, `early 10 ${long}`);
        engine.stop(id);
        return { outcome: { status: "stopped" }, nativeSessionId: "native", text: "", unread: 11 };
      }
      if (request.prompt === "/check") for (let part = 1; part < 9; part++) await engine.send(id, `late ${part} ${long}`);
      return { outcome: { status: "ok" }, nativeSessionId: "native", text: "Noted." };
    },
  });
  await engine.send(id, "build it");
  await engine.send(id, "/check");
  await engine.send(id, "go on");
  await engine.send(id, "and now?");

  expect(calls.map(({ prompt }) => prompt.slice(0, 22))).toEqual(["build it", "/check", "[Handoff from KerfL]\nT", "and now?"]);
  const given = calls[2]!.prompt;
  expect(given).toContain("User: build it");
  expect(given.match(/User: use the short names/g)).toHaveLength(1);
  expect(given.match(/early \d+ x{3900}/g)).toHaveLength(10);
  expect(given).not.toContain("late 1");
  expect(given).not.toContain("left out");
});

test("a file that came with a message the agent had not read goes along with it, after a command too", async () => {
  const [shot, plan] = ["shot.png", "plan.png"].map((name) => ({ name, mediaType: "image/png" as const, path: join(dir, name) }));
  const given: [string, string[]][] = [];
  const { engine, id } = setup({
    vendor: "claude",
    runTurn: async (request): Promise<TurnResult> => {
      given.push([request.prompt.split("\n").at(-1)!, request.attachments.map(({ name }) => name)]);
      request.onSteerable?.(() => true);
      if (given.length > 1) return { outcome: { status: "ok" }, nativeSessionId: "native", text: "Noted." };
      await engine.send(id, "what is on this?", [shot!]);
      return { outcome: { status: "error", detail: "The model is not available." }, nativeSessionId: "native", text: "It said this before it looked.", unread: 1 };
    },
  });
  await engine.send(id, "build it");
  await engine.send(id, "/check");
  await engine.send(id, "and follow this", [plan!]);
  await engine.send(id, "go on");
  expect(given).toEqual([["build it", []], ["/check", []], ["and follow this", ["shot.png", "plan.png"]], ["go on", []]]);
});
