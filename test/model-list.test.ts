import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { madeUpModels, startGateway } from "../scripts/stand-in.ts";
import { contextLimit } from "../src/server/gateway.ts";
import { listAddress, ModelLists, readModels } from "../src/server/model-list.ts";
import type { Account } from "../src/server/types.ts";

const HOUR = 60 * 60 * 1000;
const claude = (env: Account["env"]): Account => ({ id: "router", vendor: "claude", env });
const AT = claude({ ANTHROPIC_BASE_URL: "https://gateway.example/api", ANTHROPIC_AUTH_TOKEN: "made-up-key", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" });
const entry = (id: string, more: object = {}) => ({ id, name: `Name of ${id}`, context_length: 200_000, pricing: { prompt: "0.0000006", completion: "0.0000022" }, supported_parameters: ["tools"], ...more });

/** A gateway that answers as `answer` says, with a clock that is set by hand. */
function setup(answer: () => Response | Promise<Response> = () => Response.json({ data: [entry("a/one")] })) {
  const asked: { url: string; init: RequestInit }[] = [];
  const clock = { now: 1_000_000 };
  const lists = new ModelLists(async (url, init) => (asked.push({ url, init }), answer()), () => clock.now);
  return { lists, asked, clock };
}

test("a gateway's list is beside the address its account's messages go to, without any key that is in it", async () => {
  expect(listAddress(AT)).toBe("https://gateway.example/api/v1/models");
  expect(listAddress(claude({ ANTHROPIC_BASE_URL: "http://127.0.0.1:4000/" }))).toBe("http://127.0.0.1:4000/v1/models");
  expect(listAddress(claude({ ANTHROPIC_BASE_URL: "https://me:made-up-key@gateway.example/api/?key=made-up-key#x" }))).toBe("https://gateway.example/api/v1/models");
  expect(listAddress(claude({ ANTHROPIC_BASE_URL: { keychain: "made-up-item" } }))).toBeNull();
  expect(listAddress(claude({}))).toBeNull();
  const folder = mkdtempSync(join(tmpdir(), "kerfl-model-list-"));
  try {
    writeFileSync(join(folder, "config.toml"), 'model_provider = "router"\n[model_providers.router]\nbase_url = "https://gateway.example/api/v1"\n');
    expect(listAddress({ id: "x", vendor: "codex", configDir: folder })).toBe("https://gateway.example/api/v1/models");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("only models that take tools and answer a conversation are offered, each with its context size and prices", () => {
  const models = readModels({
    data: [
      entry("b/two-10", { name: " Two " }),
      entry("b/two-9", { name: undefined, context_length: undefined, pricing: undefined }),
      entry("b/no-tools", { supported_parameters: ["max_tokens"] }),
      entry("b/unsaid", { supported_parameters: null }),
      entry("b/two:batch", { endpoints: ["/api/v1/batches"] }),
      entry("b/three", { endpoints: ["/api/v1/batches", "/api/v1/messages"], pricing: { prompt: "0", completion: 0.000015 } }),
      entry("b/router", { endpoints: [], pricing: { prompt: "-1", completion: "" } }),
      entry("b/two-10", { name: "Two again" }),
    ],
  });
  expect(models).toEqual([
    { id: "b/router", name: "Name of b/router", context: 200_000, priceIn: null, priceOut: null },
    { id: "b/three", name: "Name of b/three", context: 200_000, priceIn: 0, priceOut: 15 },
    { id: "b/two-9", name: "b/two-9", context: null, priceIn: null, priceOut: null },
    { id: "b/two-10", name: "Two again", context: 200_000, priceIn: 0.6, priceOut: 2.2 },
  ]);
});

test("a name that a CLI could take for something else is not offered", () => {
  const ids = (...given: unknown[]) => readModels({ data: [entry("a/fine"), ...given.map((id) => entry(id as string))] }).map(({ id }) => id);
  expect(ids("--dangerous", "two words", "a/line\nbreak", "", 5, null, "x".repeat(201), "~a/latest:free")).toEqual(["~a/latest:free", "a/fine"].sort((a, b) => a.localeCompare(b, "en", { numeric: true })));
});

test("an answer that is no list, or says nothing of tools, is told apart from one without any such model", () => {
  for (const answer of [null, "text", {}, { data: "text" }]) expect(() => readModels(answer)).toThrow("its answer is not a list of models");
  expect(() => readModels({ data: [{ id: "a/one", object: "model" }, null] })).toThrow("its list does not say which models take tools");
  expect(() => readModels({ data: [entry("a/one", { supported_parameters: [] })] })).toThrow("its list has no model that takes tools");
});

test("a list is kept for a day, and read again after that or when the user asks", async () => {
  const { lists, asked, clock } = setup();
  const first = await lists.of(AT);
  expect(first).toEqual({ models: [{ id: "a/one", name: "Name of a/one", context: 200_000, priceIn: 0.6, priceOut: 2.2 }], readAt: 1_000_000, problem: null, contextLimit: 200_000 });
  clock.now += 23 * HOUR;
  expect((await lists.of(AT)).readAt).toBe(1_000_000);
  expect(asked.length).toBe(1);
  expect((await lists.of(AT, true)).readAt).toBe(clock.now);
  expect(asked.length).toBe(2);
  clock.now += 24 * HOUR;
  expect((await lists.of(AT)).readAt).toBe(clock.now);
  expect(asked.length).toBe(3);
});

test("menus that open at the same time, and accounts on the same gateway, share one request", async () => {
  const { lists, asked } = setup();
  const other = claude({ ANTHROPIC_BASE_URL: "https://gateway.example/api/" });
  const [one, two] = await Promise.all([lists.of(AT), lists.of(other, true)]);
  await lists.of(other);
  expect(asked.length).toBe(1);
  expect(two.models).toEqual(one.models);
  expect([one.contextLimit, two.contextLimit]).toEqual([200_000, 1_000_000]);
});

test("the request carries no key and nothing about the user", async () => {
  const gateway = startGateway();
  try {
    const list = await new ModelLists().of(claude({ ANTHROPIC_BASE_URL: `http://me:made-up-key@${gateway.host}/api`, ANTHROPIC_AUTH_TOKEN: "made-up-key", ANTHROPIC_API_KEY: "made-up-key" }));
    expect(list.models.length).toBe(360);
    expect(gateway.asked.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /api/v1/models"]);
    expect(Object.keys(gateway.asked[0]!.headers).sort()).toEqual(["accept", "accept-encoding", "connection", "host", "user-agent"]);
    expect(JSON.stringify(gateway.asked)).not.toContain("made-up-key");
  } finally {
    gateway.stop();
  }
});

test("why there is no list is said in words, and the gateway is asked again the next time", async () => {
  const answers: [() => Response | Promise<Response>, string][] = [
    [() => new Response("no", { status: 401 }), "it wants a key for its list, and KerfL sends none (401)"],
    [() => new Response("no", { status: 404 }), "it answered with an error (404)"],
    [() => new Response("<html>"), "its answer is not a list of models"],
    [() => Promise.reject(new Error("getaddrinfo ENOTFOUND")), "it could not be reached"],
  ];
  for (const [answer, problem] of answers) {
    const { lists, asked } = setup(answer);
    expect(await lists.of(AT)).toEqual({ models: [], readAt: null, problem, contextLimit: 200_000 });
    await lists.of(AT);
    expect(asked.length).toBe(2);
  }
  const { lists, asked } = setup();
  expect((await lists.of(claude({ ANTHROPIC_BASE_URL: { variable: "MADE_UP_ADDRESS" } }))).problem).toBe("KerfL does not know its address");
  expect(asked.length).toBe(0);
});

test("a list that could not be read again stays, with the reason", async () => {
  let refuses = false;
  const { lists, clock } = setup(() => (refuses ? new Response("no", { status: 500 }) : Response.json({ data: madeUpModels() })));
  await lists.of(AT);
  refuses = true;
  clock.now += 25 * HOUR;
  const list = await lists.of(AT);
  expect([list.models.length, list.readAt, list.problem]).toEqual([360, 1_000_000, "it answered with an error (500)"]);
  refuses = false;
  expect(await lists.of(AT)).toMatchObject({ readAt: clock.now, problem: null });
});

test("how long a conversation gets is what the account says, or else a million tokens in Claude Code", () => {
  const limit = (tokens?: string | { keychain: string }) => contextLimit(claude({ ANTHROPIC_BASE_URL: "https://gateway.example", ...(tokens === undefined ? {} : { CLAUDE_CODE_MAX_CONTEXT_TOKENS: tokens }) }));
  expect([limit("200000"), limit(), limit(""), limit("many"), limit({ keychain: "made-up-item" })]).toEqual([200_000, 1_000_000, 1_000_000, null, null]);
  expect(contextLimit({ id: "x", vendor: "codex" })).toBeNull();
});
