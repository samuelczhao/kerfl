/**
 * Runs the real server on a spare port, with a home folder and a `claude` of its own, and sends every route it serves
 * what a website open in the user's browser could send. The routes come from the running server, so a new one is
 * checked without being named here.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePowerTools, writePrivacyTools } from "../scripts/stand-in.ts";

/** Routes that answer every method the same way, and only hand out a file. */
const READ_ONLY = ["/api/attachments/:file", "/fonts/:name"];
/** Takes plain text from scripts, so it refuses whatever says it comes from a page, KerfL's own too. */
const FOR_SCRIPTS = "/api/sessions/:id/notify";
const JSON_TYPE = { "content-type": "application/json" };

const home = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-cross-site-")));
const table = join(home, "routes.json");
let server: Bun.Subprocess;
let base: string;
interface Write {
  method: string;
  route: string;
  /** The route with made-up ids in it. */
  path: string;
}
/** Every method and route that is not a plain read, and those of them that the page uses. */
let writes: Write[];
let pageWrites: Write[];
let everyMethod: string[];

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port!;
}

beforeAll(async () => {
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin/claude"), `#!/bin/sh\n[ "$1" = auth ] && echo '{"loggedIn":true}'\nexit 0\n`);
  chmodSync(join(home, "bin/claude"), 0o755);
  writeFileSync(join(home, "config.json"), JSON.stringify({ accounts: [{ id: "a", vendor: "claude", configDir: join(home, "a") }] }));
  writeFileSync(
    join(home, "note-routes.ts"),
    `const serve = Bun.serve;
     Bun.serve = (options) => {
       const routes = Object.entries(options.routes).map(([path, route]) => [path, typeof route === "function" ? "every" : Object.keys(route).filter((key) => /^[A-Z]+$/.test(key))]);
       require("node:fs").writeFileSync(${JSON.stringify(table)}, JSON.stringify(routes));
       return serve(options);
     };`,
  );
  const port = freePort();
  base = `http://127.0.0.1:${port}`;
  server = Bun.spawn([process.execPath, "--preload", join(home, "note-routes.ts"), join(import.meta.dir, "../src/server/index.ts")], {
    env: { ...process.env, HOME: home, KERFL_HOME: home, KERFL_POWER_TOOLS: writePowerTools(join(home, "power")), KERFL_PRIVACY_TOOLS: writePrivacyTools(home), PORT: String(port), PATH: `${join(home, "bin")}:${process.env.PATH}`, NODE_ENV: "production" },
    stdout: "ignore",
    stderr: "ignore",
  });
  for (let tries = 0; !(await fetch(`${base}/api/state`).then((reply) => reply.ok, () => false)); tries++) {
    if (tries > 150) throw new Error("The server did not start.");
    await Bun.sleep(50);
  }
  const routes = (await Bun.file(table).json()) as [string, string[] | "every"][];
  everyMethod = routes.filter(([, methods]) => methods === "every").map(([path]) => path);
  writes = routes.flatMap(([route, methods]) => {
    const path = route.replace(/:\w+/g, "1").replace("*", "1");
    return methods === "every" ? [] : methods.filter((method) => method !== "GET").map((method) => ({ method, route, path }));
  });
  pageWrites = writes.filter(({ route }) => route !== FOR_SCRIPTS);
}, 20_000);

afterAll(async () => {
  server?.kill();
  await server?.exited;
  rmSync(home, { recursive: true, force: true });
});

/** Those of `routes` that answer `headers` with a status other than `refusals`. 405 is a refusal everywhere: nothing is run. */
async function open(routes: Write[], headers: Record<string, string>, ...refusals: number[]): Promise<string[]> {
  const answers = await Promise.all(
    routes.map(async ({ method, path }) => ({ method, path, status: (await fetch(base + path, { method, headers, body: "{}" })).status })),
  );
  return answers.filter(({ status }) => ![405, ...refusals].includes(status)).map(({ method, path, status }) => `${method} ${path}: ${status}`);
}

async function newSession(): Promise<string> {
  const session = await fetch(`${base}/api/sessions`, { method: "POST", headers: JSON_TYPE, body: "{}" });
  return ((await session.json()) as { id: string }).id;
}

test("the routes are found, and those that answer every method only read", () => {
  expect(writes.length).toBeGreaterThan(20);
  expect(everyMethod.sort()).toEqual(READ_ONLY);
});

test("every route that is not a read refuses another site", async () => {
  expect(await open(writes, { ...JSON_TYPE, origin: "https://example.com" }, 403)).toEqual([]);
  expect(await open(writes, { "content-type": "text/plain", origin: "https://example.com" }, 403)).toEqual([]);
});

test("every route that is not a read refuses a page without an origin of its own, such as a sandboxed one", async () => {
  // The guard cannot read "null" as an address, which is answered with 400.
  expect(await open(writes, { "content-type": "text/plain", origin: "null" }, 400, 403)).toEqual([]);
  expect(await open(writes, { ...JSON_TYPE, origin: "null" }, 400, 403)).toEqual([]);
});

test("every route the page uses to change something refuses what a form can send", async () => {
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) expect(await open(pageWrites, { "content-type": type }, 415)).toEqual([]);
});

test("every route that is not a read refuses a host name that is not this Mac's", async () => {
  const { port } = new URL(base);
  expect(await open(writes, { ...JSON_TYPE, host: `example.com:${port}` }, 403)).toEqual([]);
});

test("the page's own requests get past the guard on every route it uses", async () => {
  const answers = await Promise.all(pageWrites.map(async ({ method, path }) => ({ path, status: (await fetch(base + path, { method, headers: { ...JSON_TYPE, origin: base }, body: "{}" })).status })));
  expect(answers.filter(({ status }) => status === 403 || status === 415)).toEqual([]);
  expect(answers.filter(({ path }) => path === "/api/usage" || path === "/api/import/claude-app").map(({ status }) => status)).toEqual([200, 200]);
});

test("the route for scripts takes plain text from them, and nothing from a page", async () => {
  const session = await newSession();
  const status = async (headers: Record<string, string>) =>
    (await fetch(base + FOR_SCRIPTS.replace(":id", session), { method: "POST", headers: { "content-type": "text/plain", ...headers }, body: "The build is done." })).status;
  for (const origin of ["https://example.com", "null", base]) expect(await status({ origin })).toBe(403);
  expect(await status({})).toBe(200);
});

test("an agent's page reader opens neither this KerfL nor the one the user works with", async () => {
  const session = await newSession();
  for (const port of [new URL(base).port, "4455"]) {
    for (const url of [`http://localhost:${port}/`, `http://127.0.0.1:${port}/api/state`, `http://[::1]:${port}/api/sessions`]) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_web_page", arguments: { url } } });
      const reply = await fetch(`${base}/mcp/${session}`, { method: "POST", headers: JSON_TYPE, body });
      expect(await reply.text()).toContain(`Port ${port} is KerfL itself`);
    }
  }
});

test("the terminal sockets refuse another site", async () => {
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  const session = await newSession();
  for (const kind of ["terminal", "shell"]) {
    const status = async (headers: Record<string, string>) => (await fetch(`${base}/api/sessions/${session}/${kind}`, { headers })).status;
    expect(await status({ ...upgrade, origin: "https://example.com" })).toBe(403);
    expect(await status({ ...upgrade, origin: "null" })).toBeGreaterThanOrEqual(400);
    expect(await status({ ...upgrade, host: "example.com" })).toBe(403);
    // Without the upgrade nothing is opened, and it shows that the refusals above are the guard's.
    expect(await status({ origin: base })).toBe(426);
  }
});
