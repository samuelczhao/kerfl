/**
 * Runs the real server on a spare port, with a home folder and a `claude` of its own, and sends every route it serves
 * what a website open in the user's browser could send. The routes come from the running server, so a new one is
 * checked without being named here.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Routes that answer every method the same way, and only hand out a file. */
const READ_ONLY = ["/api/attachments/:file", "/fonts/:name"];
const JSON_TYPE = { "content-type": "application/json" };

const home = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-cross-site-")));
const table = join(home, "routes.json");
let server: Bun.Subprocess;
let base: string;
/** Every method and path that is not a plain read, with made-up ids in the path. */
let writes: { method: string; path: string }[];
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
    env: { ...process.env, HOME: home, KERFL_HOME: home, PORT: String(port), PATH: `${join(home, "bin")}:${process.env.PATH}`, NODE_ENV: "production" },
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
    return methods === "every" ? [] : methods.filter((method) => method !== "GET").map((method) => ({ method, path }));
  });
}, 20_000);

afterAll(async () => {
  server?.kill();
  await server?.exited;
  rmSync(home, { recursive: true, force: true });
});

/** The routes that answer `headers` with a status other than `refusals`. 405 is a refusal everywhere: nothing is run. */
async function open(headers: Record<string, string>, ...refusals: number[]): Promise<string[]> {
  const answers = await Promise.all(
    writes.map(async ({ method, path }) => ({ method, path, status: (await fetch(base + path, { method, headers, body: "{}" })).status })),
  );
  return answers.filter(({ status }) => ![405, ...refusals].includes(status)).map(({ method, path, status }) => `${method} ${path}: ${status}`);
}

test("the routes are found, and those that answer every method only read", () => {
  expect(writes.length).toBeGreaterThan(20);
  expect(everyMethod.sort()).toEqual(READ_ONLY);
});

test("every route that is not a read refuses another site", async () => {
  expect(await open({ ...JSON_TYPE, origin: "https://example.com" }, 403)).toEqual([]);
  expect(await open({ "content-type": "text/plain", origin: "https://example.com" }, 403)).toEqual([]);
});

test("every route that is not a read refuses a page without an origin of its own, such as a sandboxed one", async () => {
  // The guard cannot read "null" as an address, which is answered with 400.
  expect(await open({ "content-type": "text/plain", origin: "null" }, 400, 403)).toEqual([]);
  expect(await open({ ...JSON_TYPE, origin: "null" }, 400, 403)).toEqual([]);
});

test("every route that is not a read refuses what a form can send", async () => {
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) expect(await open({ "content-type": type }, 415)).toEqual([]);
});

test("every route that is not a read refuses a host name that is not this Mac's", async () => {
  const { port } = new URL(base);
  expect(await open({ ...JSON_TYPE, host: `example.com:${port}`, origin: `http://example.com:${port}` }, 403)).toEqual([]);
});

test("the page's own requests get past the guard on every route", async () => {
  const answers = await Promise.all(writes.map(async ({ method, path }) => ({ path, status: (await fetch(base + path, { method, headers: { ...JSON_TYPE, origin: base }, body: "{}" })).status })));
  expect(answers.filter(({ status }) => status === 403 || status === 415)).toEqual([]);
  expect(answers.filter(({ path }) => path === "/api/usage" || path === "/api/import/claude-app").map(({ status }) => status)).toEqual([200, 200]);
});

test("the terminal sockets refuse another site", async () => {
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  const session = (await (await fetch(`${base}/api/sessions`, { method: "POST", headers: JSON_TYPE, body: "{}" })).json()) as { id: string };
  for (const kind of ["terminal", "shell"]) {
    const status = async (headers: Record<string, string>) => (await fetch(`${base}/api/sessions/${session.id}/${kind}`, { headers })).status;
    expect(await status({ ...upgrade, origin: "https://example.com" })).toBe(403);
    expect(await status({ ...upgrade, origin: "null" })).toBeGreaterThanOrEqual(400);
    expect(await status({ ...upgrade, host: "example.com" })).toBe(403);
    // Without the upgrade nothing is opened, and it shows that the refusals above are the guard's.
    expect(await status({ origin: base })).toBe(426);
  }
});
