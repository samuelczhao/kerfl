import { expect, test } from "bun:test";
import type { Config } from "../src/server/config.ts";
import { Engine, type AdoptingDriver, type UiEvent } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, TurnRequest, TurnResult, Vendor } from "../src/server/types.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B", configDir: "/tmp/claude-b" },
    { id: "codex-a", vendor: "codex", label: "Codex A" },
  ],
};

type Script = (request: TurnRequest) => TurnResult;

function fakeDriver(vendor: Vendor, script: Script, calls: TurnRequest[]): Driver {
  return {
    vendor,
    async runTurn(request) {
      calls.push(request);
      return script(request);
    },
  };
}

function reply(text: string, nativeSessionId: string): TurnResult {
  return { outcome: { status: "ok" }, nativeSessionId, text };
}

function setup(claude: Script, codex: Script = () => reply("codex reply", "codex-native")) {
  const store = new Store(":memory:");
  const claudeCalls: TurnRequest[] = [];
  const codexCalls: TurnRequest[] = [];
  const adoptions: string[] = [];
  const claudeDriver: AdoptingDriver = {
    ...fakeDriver("claude", claude, claudeCalls),
    async adoptSession(nativeSessionId, from, to) {
      adoptions.push(`${nativeSessionId}:${from.id}->${to.id}`);
      return true;
    },
  };
  const engine = new Engine(store, config, { claude: claudeDriver, codex: fakeDriver("codex", codex, codexCalls) });
  const session = store.createSession({ title: "New session", cwd: "/tmp", vendor: "claude", accountId: "claude-a", model: null, access: "edit" });
  const events: UiEvent[] = [];
  engine.subscribe(session.id, (event) => events.push(event));
  return { store, engine, session, events, claudeCalls, codexCalls, adoptions };
}

const limit: TurnResult = { outcome: { status: "limit", resetsAt: null, detail: "limit" }, nativeSessionId: "claude-native", text: "" };

test("an exhausted Claude account hands the same conversation to the next Claude account without asking", async () => {
  const ctx = setup((request) => (request.account.id === "claude-a" ? limit : reply("done on b", "claude-native")));

  await ctx.engine.send(ctx.session.id, "fix the bug");

  expect(ctx.claudeCalls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b"]);
  expect(ctx.claudeCalls[1]!.prompt).toBe("fix the bug");
  expect(ctx.claudeCalls[1]!.nativeSessionId).toBe("claude-native");
  expect(ctx.adoptions).toEqual(["claude-native:claude-a->claude-b"]);
  expect(ctx.store.requireSession(ctx.session.id).accountId).toBe("claude-b");
  expect(ctx.codexCalls).toHaveLength(0);
  expect(ctx.store.listMessages(ctx.session.id).map((message) => message.role)).toEqual(["user", "system", "assistant"]);
});

test("a turn cut off after partial work is continued, not restarted, on the next account", async () => {
  const ctx = setup((request) =>
    request.account.id === "claude-a" ? { ...limit, text: "edited two files" } : reply("finished", "claude-native"),
  );

  await ctx.engine.send(ctx.session.id, "refactor it");

  expect(ctx.claudeCalls[1]!.prompt).toContain("cut off before it finished");
  expect(ctx.claudeCalls[1]!.prompt).not.toContain("Handoff from Switchboard");
});

test("when every Claude account is out, the session waits for the user instead of moving to another vendor", async () => {
  const ctx = setup(() => limit);

  await ctx.engine.send(ctx.session.id, "fix the bug");

  expect(ctx.claudeCalls.map((call) => call.account.id)).toEqual(["claude-a", "claude-b"]);
  expect(ctx.codexCalls).toHaveLength(0);
  expect(ctx.store.requireSession(ctx.session.id).vendor).toBe("claude");
  const ask = ctx.events.find((event) => event.kind === "needs_switch");
  expect(ask?.kind === "needs_switch" && ask.options.map((option) => option.id)).toEqual(["codex-a"]);
});

test("a manual move to another vendor gives it the conversation so far, and a move back sends only what was missed", async () => {
  const ctx = setup(() => reply("claude reply", "claude-native"));

  await ctx.engine.send(ctx.session.id, "first question");
  await ctx.engine.switchTo(ctx.session.id, "codex");
  await ctx.engine.send(ctx.session.id, "second question");

  const codexPrompt = ctx.codexCalls[0]!.prompt;
  expect(codexPrompt).toContain("Handoff from Switchboard");
  expect(codexPrompt).toContain("User: first question");
  expect(codexPrompt).toContain("Assistant (claude): claude reply");
  expect(codexPrompt.endsWith("second question")).toBe(true);
  expect(ctx.codexCalls[0]!.nativeSessionId).toBeNull();

  await ctx.engine.switchTo(ctx.session.id, "claude", "claude-a");
  await ctx.engine.send(ctx.session.id, "third question");

  const claudePrompt = ctx.claudeCalls[1]!.prompt;
  expect(ctx.claudeCalls[1]!.nativeSessionId).toBe("claude-native");
  expect(claudePrompt).toContain("User: second question");
  expect(claudePrompt).toContain("Assistant (codex): codex reply");
  expect(claudePrompt).not.toContain("first question");
});

test("picking up after a vendor switch hands over the unanswered request without a new user message", async () => {
  const ctx = setup(() => limit);

  await ctx.engine.send(ctx.session.id, "fix the bug");
  await ctx.engine.switchTo(ctx.session.id, "codex");
  await ctx.engine.pickUp(ctx.session.id);

  expect(ctx.codexCalls[0]!.prompt).toContain("User: fix the bug");
  expect(ctx.store.listMessages(ctx.session.id).filter((message) => message.role === "user")).toHaveLength(1);
});
