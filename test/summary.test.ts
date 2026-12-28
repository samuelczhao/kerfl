import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_CONNECTED, type ChromeFinder } from "../src/server/chrome.ts";
import { Engine } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import type { Account, AgentEvent, Driver, TurnRequest } from "../src/server/types.ts";

let home = "";
let memory = "";
let accounts: Account[] = [];

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-summary-")));
  mkdirSync(join(home, "work"));
  memory = join(home, ".claude/projects", join(home, "work").replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  mkdirSync(memory, { recursive: true });
  mkdirSync(join(home, ".claude-b"));
  symlinkSync(join(home, ".claude/projects"), join(home, ".claude-b/projects"));
  accounts = ["", "-b"].map((suffix) => ({ id: `claude${suffix}`, vendor: "claude", configDir: join(home, `.claude${suffix}`) }));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

/**
 * A session that works in the folder with notes, on an engine whose agents do `events` in their first turn. `during`
 * then acts in that turn, before it ends, and `steered` holds what was sent into it.
 */
function setup(events: AgentEvent[] = [], more: { reviewOf?: string; vendor?: "codex"; chrome?: ChromeFinder } = {}, during: () => unknown = () => {}) {
  const store = new Store(":memory:");
  const calls: TurnRequest[] = [];
  const steered: string[] = [];
  const answer = (vendor: Driver["vendor"]): Driver => ({
    vendor,
    runTurn: async (request) => {
      if (calls.push(request) === 1) {
        request.onSteerable?.((text) => steered.push(text) > 0);
        for (const event of events) request.onEvent(event);
        await during();
        request.onSteerable?.(null);
      }
      return { outcome: { status: "ok" }, nativeSessionId: "native", text: "Done." };
    },
  });
  const all: Account[] = [...accounts, { id: "codex", vendor: "codex" }];
  const engine = new Engine(store, { port: 0, accounts: all }, { claude: answer("claude"), codex: answer("codex") }, { chrome: more.chrome });
  const vendor = more.vendor ?? "claude";
  const session = store.createSession({ title: "Notes", cwd: join(home, "work"), vendor, accountId: vendor === "codex" ? "codex" : "claude-b", model: null, access: "auto", reviewOf: more.reviewOf });
  const send = async (text: string) => {
    await engine.send(session.id, text);
    return calls.at(-1)!.prompt;
  };
  return { store, engine, id: session.id, send, steered };
}

const summarized: AgentEvent = { type: "compacted", byUser: false, before: 160_000, after: 12_000 };

test("after a summary every turn is told the memory folder's real path again, on whichever account it runs", async () => {
  const { store, id, send } = setup([summarized]);
  expect(await send("start")).toBe("start");
  const reminder = `[From KerfL: your memory folder is ${memory}. `;
  expect(await send("go on")).toStartWith(`go on\n\n${reminder}`);
  store.updateSession(id, { accountId: "claude" });
  expect(await send("and on")).toStartWith(`and on\n\n${reminder}`);
  // It is said to the agent only, and does not show in the conversation.
  expect(store.listMessages(id).some((message) => message.text.includes("memory folder"))).toBe(false);
});

test("a message that goes into the turn the summary was made in is reminded too, from the user or another session, but not a slash command", async () => {
  const ctx = setup([summarized, { type: "background", tasks: 1, idle: true }], {}, async () => {
    await ctx.engine.send(ctx.id, "and this");
    await ctx.engine.send(ctx.id, "/context");
    const lead = ctx.store.createSession({ title: "Lead", cwd: home, vendor: "claude", accountId: "claude", model: null, access: "auto" });
    ctx.store["db"].run("UPDATE sessions SET parent_id = ? WHERE id = ?", [lead.id, ctx.id]);
    ctx.engine.sendBetween(lead.id, ctx.id, "check the docs");
  });
  await ctx.send("start");
  const reminder = `[From KerfL: your memory folder is ${memory}. `;
  expect(ctx.steered).toHaveLength(3);
  expect(ctx.steered[0]).toStartWith(`and this\n\n${reminder}`);
  expect(ctx.steered[1]).toBe("/context");
  expect(ctx.steered[2]).toContain("check the docs");
  expect(ctx.steered[2]).toContain(reminder);
  expect(ctx.store.listMessages(ctx.id).some((message) => message.text.includes("memory folder"))).toBe(false);

  const before = setup([], {}, () => before.engine.send(before.id, "and this"));
  await before.send("start");
  expect(before.steered).toEqual(["and this"]);
});

test("a session summarized before this KerfL ran is reminded too, whoever asked for the summary", async () => {
  for (const note of ["Conversation compacted (160k → 12k tokens).", "The conversation was getting long, so it was compacted."]) {
    const { store, id, send } = setup();
    store.appendMessage(id, { role: "system", vendor: null, accountId: null, text: note });
    expect(await send("go on")).toContain(memory);
  }
});

test("the reminder comes last, after news about Chrome, and a message sent while the turn looks for Chrome has it too", async () => {
  let look = async () => {};
  const { store, engine, id, send, steered } = setup([], { chrome: { look: () => look(), route: () => ({ reach: "none", why: NOT_CONNECTED }), forget: () => {}, notStarted: () => {} } });
  store.appendMessage(id, { role: "system", vendor: null, accountId: null, text: "Conversation compacted." });
  look = () => engine.send(id, "and this");
  const reminder = `[From KerfL: your memory folder is ${memory}. `;
  const parts = (await send("go on")).split("\n\n");
  expect(parts).toEqual(["go on", expect.stringContaining(NOT_CONNECTED), expect.stringContaining(reminder)]);
  expect(steered).toEqual([expect.stringContaining(`and this\n\n${reminder}`)]);
});

test("nothing is added without a summary, after a slash command, for a reviewer or for another vendor's agent", async () => {
  const plain = setup();
  await plain.send("Conversation compacted? Not here.");
  expect(await plain.send("go on")).toBe("go on");

  const command = setup([summarized]);
  await command.send("start");
  expect(await command.send("/compact keep the plan")).toBe("/compact keep the plan");
  expect(await command.send("go on")).toContain(memory);

  for (const more of [{ reviewOf: "other" }, { vendor: "codex" }] as const) {
    const other = setup([summarized], more);
    await other.send("start");
    expect(await other.send("go on")).toBe("go on");
  }
});
