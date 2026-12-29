/**
 * Reads pages from servers of its own. A made-up name such as docs.example is a public site to the reader, and `lookup`
 * leads it here. A `view` stands for the windowless browser; the real one is tried in page-reader.test.ts.
 */
import { afterAll, expect, test } from "bun:test";
import type { LookupFunction } from "node:net";
import { gzipSync } from "node:zlib";
import { PageError } from "../src/server/page-address.ts";
import { MAX_PAGE_BYTES, parseKey, readInView, readPage, type OpenView, type PageRequest, type View, type Ways } from "../src/server/page-read.ts";

type Answer = (request: Request, url: URL) => Response | Promise<Response>;
const servers: Bun.Server<undefined>[] = [];
afterAll(() => Promise.all(servers.map((server) => server.stop(true))));

/** A site that answers as `answer` says, by its public address and as a dev server, with the requests it got. */
function site(answer: Answer) {
  const requests: { headers: Headers }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => (requests.push({ headers: new Headers(request.headers) }), answer(request, new URL(request.url))) });
  servers.push(server);
  return { requests, port: server.port!, at: `http://docs.example:${server.port}`, local: `http://localhost:${server.port}` };
}
const page = (html: string, init: ResponseInit = {}) => new Response(html, { ...init, headers: { "content-type": "text/html; charset=utf-8", ...(init.headers as object) } });
const LONG = `<p>${"Words that are here already. ".repeat(20)}</p>`;

const lookup: LookupFunction = (_host, options, done) => (options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4));
const noView: OpenView = () => {
  throw new Error("The view was opened.");
};
const ask = (url: string, more: Partial<PageRequest> = {}): PageRequest => ({ url, steps: [], runScripts: false, whole: false, width: 1280, closedPorts: [4455], limitMs: 25_000, ...more });
const read = (url: string, more: Partial<PageRequest> = {}, ways: Ways = {}) => readPage(ask(url, more), { lookup, openView: noView, ...ways });

/** What a read was refused with. */
async function refused(reading: Promise<unknown>): Promise<{ problem: string; needsChrome: boolean }> {
  const error = await reading.then(() => null, (thrown) => thrown);
  if (!(error instanceof PageError)) throw new Error(`It was not refused: ${error}`);
  return { problem: error.message, needsChrome: error.needsChrome };
}

/** A windowless page that is at `at` and holds `html`, with what was done to it. */
function fakeView(html: string, at: string | (() => string), done: string[] = []): { openView: OpenView; done: string[] } {
  const where = () => (typeof at === "string" ? at : at());
  const view: View = {
    get url() {
      return where();
    },
    navigate: async (url) => void done.push(`open ${url}`),
    evaluate: async (script) => {
      if (script === "location.href") return where();
      if (script.includes("readyState")) return `complete still ${where()} ${html.length}`;
      if (script.includes("cloneNode")) return html;
      if (script.includes("elementFromPoint")) return { at: where(), x: 5, y: 5, kind: "button", type: "submit", secret: false, editable: false };
      throw new Error(`Not expected: ${script}`);
    },
    click: async () => void done.push("click"),
    type: async (text) => void done.push(`type ${text}`),
    press: async (key) => void done.push(`press ${key}`),
    screenshot: async () => "jpeg",
    close: () => void done.push("close"),
  };
  return { openView: () => view, done };
}

test("takes the site's own Markdown when it answers with that", async () => {
  const { at, requests } = site((request) => (request.headers.get("accept")?.startsWith("text/markdown") ? new Response("# Own words", { headers: { "content-type": "text/markdown" } }) : page(LONG)));
  expect(await read(`${at}/guide`)).toMatchObject({ way: "text", text: "# Own words", url: `${at}/guide`, notes: [] });
  expect(requests).toHaveLength(1);
});

test("takes the Markdown a page points to, in its HTML or in a header, but only on the same site", async () => {
  const { at, requests } = site((_, { pathname }) => {
    if (pathname.endsWith(".md")) return new Response("# Own words", { headers: { "content-type": "text/plain" } });
    if (pathname === "/header") return page(LONG, { headers: { link: '</header.md>; rel="alternate"; type="text/markdown"' } });
    if (pathname === "/other") return page(`<link rel=alternate type=text/markdown href="http://elsewhere.example/x.md">${LONG}`);
    if (pathname === "/gone") return page(`<link rel=alternate type=text/markdown href="/nothing">${LONG}`);
    return pathname === "/nothing" ? page("No such page", { status: 404 }) : page(`<title>Guide</title><link rel=alternate type=text/markdown href="guide.md">${LONG}`);
  });
  expect(await read(`${at}/guide`)).toMatchObject({ way: "text", title: "Guide", text: "# Own words" });
  expect(await read(`${at}/header`)).toMatchObject({ way: "text", text: "# Own words" });
  const before = requests.length;
  expect((await read(`${at}/other`)).way).toBe("download");
  expect(requests).toHaveLength(before + 1);
  expect((await read(`${at}/gone`)).way).toBe("download");
});

test("turns a plain page into text without opening a view, and tells the site nothing about who asks", async () => {
  const { at, requests } = site(() => page(`<title>Plain</title><h1>Plain</h1>${LONG}`, { headers: { "set-cookie": "id=1" } }));
  expect(await read(at)).toMatchObject({ way: "download", title: "Plain", text: expect.stringContaining("# Plain\n\nWords that") });
  await read(at);
  for (const { headers } of requests) {
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("user-agent")).toBe("Mozilla/5.0 (compatible; page-reader)");
    expect([...headers.keys()].sort()).toEqual(["accept", "accept-encoding", "accept-language", "connection", "host", "user-agent"]);
  }
});

test("reads other text as it is, unpacks it, and minds its character set", async () => {
  const { at } = site((_, { pathname }) => {
    if (pathname === "/json") return Response.json({ a: 1 });
    if (pathname === "/zip") return new Response(gzipSync(`<h1>Packed</h1>${LONG}`), { headers: { "content-type": "text/html", "content-encoding": "gzip" } });
    return new Response(Buffer.from(`<meta charset="iso-8859-1"><p>Caf\u00e9</p>`, "latin1"), { headers: { "content-type": "text/html" } });
  });
  expect(await read(`${at}/json`)).toMatchObject({ way: "text", text: '{"a":1}' });
  expect((await read(`${at}/zip`)).text).toStartWith("# Packed");
  expect((await read(`${at}/latin`)).text).toBe("Café");
});

test("a page that says little without its scripts is opened in a view, and what that shows is returned", async () => {
  const { local } = site(() => page("<div id=root></div><script src=/app.js></script>"));
  const { openView, done } = fakeView("<title>App</title><main><h1>Drawn</h1><button>Go</button></main>", `${local}/`);
  expect(await read(local, {}, { openView })).toMatchObject({ way: "view", title: "App", text: "# Drawn\n\n[button: Go]" });
  expect(done).toEqual([`open ${local}/`, "close"]);
});

test("run_scripts opens the view also for a page that seems complete", async () => {
  const { local } = site(() => page(LONG));
  const { openView } = fakeView("<p>With scripts</p>", local);
  expect(await read(local, { runScripts: true }, { openView })).toMatchObject({ way: "view", text: "With scripts" });
});

test("without a working view the HTML's own text comes back, with a word on what could not be done", async () => {
  const { local, at } = site(() => page("<p>Loading the app</p><div id=root></div><script src=/app.js></script>"));
  const answer = await read(local);
  expect(answer).toMatchObject({ way: "download", text: "Loading the app" });
  expect(answer.notes.join()).toContain("KerfL could not run them: KerfL's windowless browser did not start. The view was opened.");
  expect(answer.notes.join()).toContain("the page needs the user's Chrome");
  expect((await refused(read(local, { steps: [{ action: "screenshot" }] }))).problem).toContain("windowless browser did not start");

  // The scripts of a public page are run only over https, where a name that suddenly leads to this computer gets nowhere.
  const done: string[] = [];
  expect((await read(at, {}, fakeView("", at, done))).notes.join()).toContain("only over https");
  expect(done).toEqual([]);
});

test("a site that refuses, checks for robots or wants a sign-in is left to the user's Chrome", async () => {
  const { at } = site((_, { pathname }) => {
    const status = Number(pathname.slice(1));
    if (status) return page("<p>No.</p>", { status });
    if (pathname === "/challenge") return page(LONG.repeat(5), { status: 403, headers: { "cf-mitigated": "challenge" } });
    if (pathname === "/moment") return page("<title>Just a moment...</title><script src=/x.js></script>");
    if (pathname === "/captcha") return page("<p>Please verify you are human</p><div class=g-recaptcha></div>");
    if (pathname === "/account") return Response.redirect("/login?next=/account");
    if (pathname === "/login") return page("<p>Welcome back</p>");
    if (pathname === "/form") return page("<form>Your password <input type=password></form>");
    return new Response("Forbidden", { status: 403 });
  });
  for (const [path, why] of Object.entries({
    "/401": "docs.example:PORT asks for a sign-in.",
    "/403": "docs.example:PORT refuses the page reader (it answered 403).",
    "/429": "docs.example:PORT refuses the page reader (it answered 429).",
    "/plain": "docs.example:PORT refuses the page reader (it answered 403).",
    "/challenge": "docs.example:PORT shows a check for robots.",
    "/moment": "docs.example:PORT shows a check for robots.",
    "/captcha": "docs.example:PORT shows a check for robots.",
    "/account": "docs.example:PORT shows a sign-in page.",
    "/form": "docs.example:PORT shows a sign-in page.",
  })) {
    expect([path, await refused(read(at + path))]).toEqual([path, { problem: why.replace("PORT", new URL(at).port), needsChrome: true }]);
  }
});

test("a long page that mentions robots or has a sign-in box is read all the same", async () => {
  const { at } = site(() => page(`<title>How checks work</title><form><input type=password></form><p>Please verify you are human.</p>${LONG.repeat(4)}`));
  expect((await read(at)).way).toBe("download");
});

test("a sign-in page of a dev server is read, since the session works on it", async () => {
  const { local } = site(() => page("<h1>Sign in</h1><form><input type=password name=pw></form>"));
  expect((await read(local)).text).toBe("# Sign in\n\n[field pw: empty]");
});

test("says when the site answered with an error, and still returns its words", async () => {
  const { local } = site(() => page("<h1>TypeError: x is undefined</h1>", { status: 500 }));
  expect(await read(local)).toMatchObject({ text: "# TypeError: x is undefined", notes: ["The site answered 500."] });
});

test("follows a redirect only to an address it may open", async () => {
  const inside = site(() => page(LONG));
  const { at, local } = site((_, { pathname, searchParams }) => (pathname === "/end" ? page(LONG) : new Response(null, { status: 302, headers: { location: searchParams.get("to") ?? "/" } })));
  const via = (to: string, from = at) => read(`${from}/?to=${encodeURIComponent(to)}`);
  expect((await via("/end")).url).toBe(`${at}/end`);
  expect((await refused(via(inside.local))).problem).toContain("sends the reader on to an address on this computer");
  expect((await refused(via("http://127.0.0.1:4455/api/state"))).problem).toContain("Port 4455 is KerfL itself");
  expect((await refused(via("http://localhost:4455/api/state", local))).problem).toContain("Port 4455 is KerfL itself");
  expect((await refused(via("http://192.168.1.1/"))).problem).toContain("is on the local network");
  expect((await refused(via("file:///etc/hosts"))).problem).toContain("opens only http and https addresses");
  expect(inside.requests).toHaveLength(0);
  expect((await via(inside.local, local)).url).toBe(`${inside.local}/`);
  expect(await refused(read(`${at}/round`))).toMatchObject({ problem: expect.stringContaining("keeps sending the reader on"), needsChrome: true });
});

test("a public name that leads to this computer is not connected to", async () => {
  const { requests, port } = site(() => page(LONG));
  // Looks up "localhost" for whatever name it is asked, as a site's own name server could answer with this computer.
  const { publicLookup } = await import("../src/server/page-address.ts");
  const rebound: LookupFunction = (_host, options, done) => publicLookup("localhost", options, done);
  expect((await refused(read(`http://docs.example:${port}/`, {}, { lookup: rebound }))).problem).toContain("leads to this computer or the local network");
  expect(requests).toHaveLength(0);
});

test("a page's scripts that lead a public page to this computer get no answer read", async () => {
  let at = "https://docs.example/";
  const { openView, done } = fakeView("<p>Secret of a dev server</p>", () => at);
  const reading = readInView("https://docs.example/", 200, ask("https://docs.example/"), { openView });
  at = "http://localhost:3000/";
  expect((await refused(reading)).problem).toContain("went on to an address on this computer");
  expect(done.at(-1)).toBe("close");
});

test("no step touches KerfL or a public site that a page went on to", async () => {
  for (const [next, problem, needsChrome] of [["http://localhost:4455/", "Port 4455 is KerfL itself", false], ["https://bank.example/", "went on to a public site", true]] as const) {
    let at = "http://localhost:3000/";
    const done: string[] = [];
    const { openView } = fakeView("<p>Page</p>", () => at, done);
    const view = openView(0, () => {});
    const leaving: OpenView = () => ({ ...view, get url() { return at; }, click: async () => { done.push("click"); at = next; } });
    const reading = refused(readInView(at, 200, ask(at, { steps: [{ action: "click", target: "a" }, { action: "press", key: "Enter" }, { action: "type", target: null, text: "hello" }] }), { openView: leaving }));
    expect(await reading).toEqual({ problem: expect.stringContaining(problem), needsChrome });
    expect(done.filter((what) => !what.startsWith("open"))).toEqual(["click", "close"]);
  }
});

test("clicking, typing and screenshots are refused on public pages before anything is loaded", async () => {
  const { at, requests } = site(() => page(LONG));
  for (const step of [{ action: "click", target: "a" }, { action: "screenshot" }] as const) {
    expect(await refused(read(at, { steps: [step] }))).toEqual({ problem: "Clicking, typing and screenshots work only on pages served from this computer.", needsChrome: true });
  }
  expect(requests).toHaveLength(0);
});

test("a file is not downloaded", async () => {
  const { at } = site(() => new Response(new Uint8Array(100_000), { headers: { "content-type": "application/pdf" } }));
  expect((await refused(read(`${at}/a.pdf`))).problem).toContain("This is a file (application/pdf) and not a page.");
});

test("the list of tabs of a browser that is being debugged is not read, whatever its port", async () => {
  const { local } = site(() => Response.json([{ title: "Mail", webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/1" }]));
  expect((await refused(read(`${local}/json`))).problem).toContain("A browser is debugged on this port");
});

test("reads no more than its limit, also of an answer that is small only while packed", async () => {
  const endless = gzipSync(Buffer.alloc(MAX_PAGE_BYTES * 4, "a "));
  expect(endless.length).toBeLessThan(MAX_PAGE_BYTES / 10);
  const { at } = site((_, { pathname }) =>
    pathname === "/packed" ? new Response(endless, { headers: { "content-type": "text/plain", "content-encoding": "gzip" } }) : new Response("b ".repeat(MAX_PAGE_BYTES), { headers: { "content-type": "text/plain" } }),
  );
  for (const path of ["/packed", "/plain"]) {
    const { text, notes } = await read(at + path);
    expect(text.length).toBe(MAX_PAGE_BYTES);
    expect(notes.join()).toContain("The page is longer than 5 MB");
  }
});

test("says when nothing answers", async () => {
  const { local, port } = site(() => page(""));
  await servers.pop()!.stop(true);
  expect((await refused(read(local))).problem).toContain(`localhost:${port} could not be reached`);
});

test("finds a dev server that listens on the other loopback address only", async () => {
  const server = Bun.serve({ hostname: "::1", port: 0, fetch: () => page(LONG) });
  servers.push(server);
  expect((await read(`http://localhost:${server.port}/`)).way).toBe("download");
});

test("reads keys with what is held down, and refuses one there is not", () => {
  expect(parseKey("enter")).toEqual({ key: "Enter", modifiers: [] });
  expect(parseKey("Cmd+Shift+k")).toEqual({ key: "k", modifiers: ["Meta", "Shift"] });
  for (const key of ["", "Entr", "Hyper+a", "ab"]) expect(() => parseKey(key)).toThrow("There is no key");
});
