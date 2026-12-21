import { expect, test } from "bun:test";
import type { Config } from "../src/server/config.ts";
import { Engine } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import type { TurnRequest, TurnResult } from "../src/server/types.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B" },
  ],
};

const OFFLINE = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";

const offline = (text = ""): TurnResult => ({ outcome: { status: "error", detail: OFFLINE }, nativeSessionId: "native", text });
const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });

/**
 * An engine whose agent answers by `script`, and whose network check answers by `online`, one answer per check
 * (the last one again once they run out). Waits between checks take a millisecond.
 */
function setup(script: (request: TurnRequest, call: number) => TurnResult | Promise<TurnResult>, online: boolean[] = [true], budgetMs = 1000) {
  const store = new Store(":memory:");
  const calls: TurnRequest[] = [];
  const checks: string[] = [];
  const engine = new Engine(
    store,
    config,
    { claude: { vendor: "claude", runTurn: async (request) => script(request, calls.push(request) - 1) } },
    {
      apiReachable: async (account) => online[Math.min(checks.push(account.id) - 1, online.length - 1)]!,
      networkWait: { delaysMs: [1], budgetMs },
    },
  );
  const session = store.createSession({ title: "Night run", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit" });
  const texts = () => store.listMessages(session.id).map((message) => `${message.role}${message.error ? "!" : ""}: ${message.text}`);
  return { store, engine, session, calls, checks, texts };
}

test("a turn cut off by lost network waits until the API answers, then carries on where it stopped", async () => {
  const ctx = setup((_, call) => (call === 0 ? offline("Read the logs.") : reply("Fixed it.")), [false, false, true]);

  await ctx.engine.send(ctx.session.id, "fix the build overnight");

  expect(ctx.checks).toEqual(["claude-a", "claude-a", "claude-a"]);
  expect(ctx.calls.map((call) => call.account.id)).toEqual(["claude-a", "claude-a"]);
  expect(ctx.calls[1]!.prompt).toContain("cut off before it finished");
  expect(ctx.calls[1]!.nativeSessionId).toBe("native");
  expect(ctx.texts()).toEqual([
    "user: fix the build overnight",
    "assistant: Read the logs.",
    `system: Claude A lost the network: ${OFFLINE} This turn carries on by itself once the API answers again.`,
    "system: The network is back, so the turn carries on.",
    "assistant: Fixed it.",
  ]);
  expect(ctx.engine.activity(ctx.session.id)).toBe("idle");
});

test("a turn that lost the network before doing anything is sent again as it was, as Retry would", async () => {
  const ctx = setup((_, call) => (call === 0 ? offline() : reply("Done.")));

  await ctx.engine.send(ctx.session.id, "run the migration check");

  expect(ctx.calls.map((call) => call.prompt)).toEqual(["run the migration check", "run the migration check"]);
  expect(ctx.engine.activity(ctx.session.id)).toBe("idle");
});

test("a failure for any other reason is not retried and does not check the network", async () => {
  const ctx = setup(() => ({ outcome: { status: "error", detail: "The model is not available." }, nativeSessionId: "native", text: "" }));

  await ctx.engine.send(ctx.session.id, "hello");

  expect(ctx.calls).toHaveLength(1);
  expect(ctx.checks).toEqual([]);
  expect(ctx.texts().at(-1)).toBe("system!: Claude A failed: The model is not available.");
  expect(ctx.engine.activity(ctx.session.id)).toBe("failed");
});

test("a network that stays out past the wait budget ends the turn as failed and says so", async () => {
  const ctx = setup(() => offline(), [false], 5);

  await ctx.engine.send(ctx.session.id, "hello");

  expect(ctx.calls).toHaveLength(1);
  expect(ctx.checks.length).toBe(5);
  expect(ctx.texts().at(-1)).toBe(`system!: Gave up after waiting 1 minute for the network to come back: ${OFFLINE} Retry or send a message to carry on.`);
  expect(ctx.engine.activity(ctx.session.id)).toBe("failed");
});

test("a turn that keeps losing the network stops after three tries and does not loop", async () => {
  const ctx = setup(() => offline());

  await ctx.engine.send(ctx.session.id, "hello");

  expect(ctx.calls).toHaveLength(4);
  expect(ctx.texts().at(-1)).toBe(`system!: This turn lost the network 4 times, so it stopped: ${OFFLINE} Retry or send a message to carry on.`);
  expect(ctx.engine.activity(ctx.session.id)).toBe("failed");
});

test("losing the network does not use up the moves to another account", async () => {
  const ctx = setup((request, call) => {
    if (call < 3) return offline();
    return request.account.id === "claude-a" ? { outcome: { status: "limit", resetsAt: null, detail: "limit" }, nativeSessionId: "native", text: "" } : reply("Done on B.");
  });

  await ctx.engine.send(ctx.session.id, "hello");

  expect(ctx.calls.map((call) => call.account.id)).toEqual(["claude-a", "claude-a", "claude-a", "claude-a", "claude-b"]);
  expect(ctx.engine.activity(ctx.session.id)).toBe("idle");
});

test("stopping a turn while it waits for the network stops it there", async () => {
  const ctx = setup(() => offline(), [false], 60_000);

  const turn = ctx.engine.send(ctx.session.id, "hello");
  while (ctx.checks.length < 2) await Bun.sleep(1);
  ctx.engine.stop(ctx.session.id);
  await turn;

  expect(ctx.calls).toHaveLength(1);
  expect(ctx.texts().at(-1)).toBe("system: Stopped.");
  expect(ctx.engine.activity(ctx.session.id)).toBe("idle");
});

test("a sub-session that lost the network reports to its parent only once it has carried on and finished", async () => {
  const ctx = setup((request, call) => {
    if (request.prompt.includes("Brief from the parent")) return call === 0 ? offline() : reply("Audit done.");
    return reply("Noted.");
  });

  const child = await ctx.engine.startChild(ctx.session.id, { title: "Audit", prompt: "audit the tests" });
  while (ctx.calls.length < 3 || [ctx.session.id, child.id].some((id) => ctx.engine.isRunning(id))) await Bun.sleep(1);

  const report = ctx.calls[2]!.prompt;
  expect(report).toContain(`Sub-session "Audit" (${child.id}) finished a turn`);
  expect(report).toContain("Audit done.");
});
