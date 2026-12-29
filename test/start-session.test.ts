import { expect, test } from "bun:test";
import type { Config } from "../src/server/config.ts";
import { Engine } from "../src/server/engine.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { LEAD_GUIDANCE } from "../src/server/roles.ts";
import { Store } from "../src/server/store.ts";
import type { AccountIdentity, Driver, TurnRequest, Vendor } from "../src/server/types.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B" },
    { id: "codex-a", vendor: "codex", label: "Codex A", configDir: "/nowhere/codex-a" },
    { id: "codex-b", vendor: "codex", label: "Codex B", configDir: "/nowhere/codex-b" },
  ],
};

function setup(lead: { vendor: Vendor; accountId: string; model?: string } = { vendor: "claude", accountId: "claude-a" }, loggedOut: string[] = []) {
  const store = new Store(":memory:");
  const calls: TurnRequest[] = [];
  const driver = (vendor: Vendor): Driver => ({
    vendor,
    runTurn: async (request) => {
      calls.push(request);
      return { outcome: { status: "ok" }, nativeSessionId: null, text: "ok" };
    },
  });
  const identify = async (account: { id: string }): Promise<AccountIdentity> => ({ email: null, plan: null, loggedIn: !loggedOut.includes(account.id) });
  const engine = new Engine(store, config, { claude: driver("claude"), codex: driver("codex") }, { identify });
  const session = store.createSession({ title: "Lead", cwd: "/tmp", model: null, effort: "low", access: "auto", ...lead });
  const startSession = async (args: Record<string, unknown>) => {
    const request = { jsonrpc: "2.0" as const, id: 1, method: "tools/call", params: { name: "start_session", arguments: { title: "T", prompt: "do it", ...args } } };
    const { result } = (await handleMcp(engine, store, session.id, request)) as { result: { content: { text: string }[]; isError?: boolean } };
    const text = result.content[0]!.text;
    return result.isError ? { error: text } : { child: store.requireSession(JSON.parse(text).session) };
  };
  return { store, engine, session, calls, startSession };
}

const running = (child?: { vendor: string; accountId: string; model: string | null; effort: string | null }) => child && [child.vendor, child.accountId, child.model, child.effort];

test("left out, a sub-session starts as before: on its parent's account, Opus at extra high, with no finish line", async () => {
  const { child } = await setup().startSession({});
  expect(running(child)).toEqual(["claude", "claude-a", "opus", "xhigh"]);
  expect(child?.finishLine).toBeNull();
  const codex = await setup({ vendor: "codex", accountId: "codex-b", model: "gpt-x" }).startSession({});
  expect(running(codex.child)).toEqual(["codex", "codex-b", "gpt-x", "low"]);
});

test("a lead can choose the model and the effort, each on its own, and the agent is started with them", async () => {
  const ctx = setup();
  expect(running((await ctx.startSession({ model: "haiku", effort: "low" })).child)).toEqual(["claude", "claude-a", "haiku", "low"]);
  expect(running((await ctx.startSession({ effort: "max" })).child)).toEqual(["claude", "claude-a", "opus", "max"]);
  expect(running((await ctx.startSession({ model: "sonnet" })).child)).toEqual(["claude", "claude-a", "sonnet", "xhigh"]);
  await Bun.sleep(5);
  expect(ctx.calls.filter((call) => call.prompt.includes("do it")).map((call) => [call.model, call.effort])).toEqual([
    ["haiku", "low"],
    ["opus", "max"],
    ["sonnet", "xhigh"],
  ]);
});

test("a value KerfL does not know is refused with the valid choices, and nothing is started", async () => {
  const ctx = setup();
  expect((await ctx.startSession({ model: "gpt-6" })).error).toBe("Unknown model for claude: gpt-6. Valid models for claude: fable, opus, sonnet, haiku.");
  expect((await ctx.startSession({ effort: "huge" })).error).toBe("Unknown effort for claude: huge. Valid efforts for claude: low, medium, high, xhigh, max.");
  expect((await ctx.startSession({ vendor: "gemini" })).error).toBe("Unknown vendor: gemini. Valid vendors: claude, codex.");
  expect((await ctx.startSession({ vendor: "codex", model: "opus" })).error).toBe("Unknown model for codex: opus. KerfL offers no choice of model for codex, so leave model out.");
  expect(ctx.store.listChildren(ctx.session.id)).toEqual([]);
});

test("a Claude lead can start a Codex sub-session and the other way round, each on its vendor's own starting model", async () => {
  const claudeLead = setup();
  expect(running((await claudeLead.startSession({ vendor: "codex" })).child)).toEqual(["codex", "codex-a", null, null]);
  expect(running((await claudeLead.startSession({ vendor: "claude" })).child)).toEqual(["claude", "claude-a", "opus", "xhigh"]);
  const codexLead = setup({ vendor: "codex", accountId: "codex-b", model: "gpt-x" });
  expect(running((await codexLead.startSession({ vendor: "claude" })).child)).toEqual(["claude", "claude-a", "opus", "xhigh"]);
});

test("another vendor's sub-session skips accounts that are logged out or out of usage, and with none left the error says why", async () => {
  const one = setup(undefined, ["codex-a"]);
  expect((await one.startSession({ vendor: "codex" })).child?.accountId).toBe("codex-b");

  const store = setup(undefined, ["codex-a"]);
  store.engine["state"]("codex-b").limitedUntil = Date.now() + 60_000;
  const { error } = await store.startSession({ vendor: "codex" });
  expect(error).toContain("No codex account can work now: Codex A is not logged in; Codex B is out of usage until");
  expect(error).toContain("Leave vendor out to start it on claude.");
});

test("leads are told to stay on the strong default, in their guidance and where they fill in the tool", async () => {
  const ctx = setup();
  const { result } = (await handleMcp(ctx.engine, ctx.store, ctx.session.id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
    result: { tools: { name: string; inputSchema: { properties: Record<string, { description: string }> } }[] };
  };
  const fields = result.tools.find((tool) => tool.name === "start_session")!.inputSchema.properties;
  for (const text of [LEAD_GUIDANCE, fields.model!.description]) {
    expect(text).toContain("plainly mechanical and easy to check");
    expect(text).toContain("When unsure");
    expect(text).toMatch(/never pick a weaker model on your own initiative to save usage/i);
  }
  expect(fields.model!.description).toContain("fable, opus, sonnet, haiku");
  expect(fields.vendor!.description).toContain("second opinion or a review");
});
