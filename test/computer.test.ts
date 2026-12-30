import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppFacts, BrowserCheck } from "../src/server/browsers.ts";
import { appTier, Computer, ComputerError, matchApp, type PermissionDesk, screenPoint, type ScreenPort, shown } from "../src/server/computer.ts";
import { type ApprovalAnswer, KERFL_ASK_CHARS, type KerflAsk } from "../src/server/engine.ts";
import type { FileLookup } from "../src/server/origins.ts";
import { appOf, type Program, type ProgramLookup } from "../src/server/programs.ts";
import { Store } from "../src/server/store.ts";
import type { Access } from "../src/server/types.ts";

const APPS = [
  { name: "Signal", bundleId: "org.whispersystems.signal-desktop", pid: 11, front: false, hidden: false },
  { name: "Terminal", bundleId: "com.apple.Terminal", pid: 12, front: false, hidden: false },
  { name: "Google Chrome", bundleId: "com.google.Chrome", pid: 13, front: true, hidden: false },
  { name: "KerfL", bundleId: "app.kerfl.KerfL", pid: 14, front: false, hidden: false },
];

const NEW_BROWSER = { name: "Brand New", bundleId: "com.example.brand-new", pid: 15, front: false, hidden: false };

const SITE = "abcdefghijklmnopabcdefghijklmnop";
/** Websites saved as apps: from a browser KerfL knows, from a Chromium browser it does not, and from Safari. */
const SAVED_WEBSITES = [
  { name: "Docs Online", bundleId: `com.google.Chrome.app.${SITE}`, pid: 31, front: false, hidden: false },
  { name: "Notes Online", bundleId: `com.example.brand-new.app.${SITE}`, pid: 32, front: false, hidden: false },
  { name: "Mail Online", bundleId: "com.apple.Safari.WebApp.00000000-0000-4000-8000-000000000000", pid: 33, front: false, hidden: false },
];
/** Two programs without a bundle id, and what macOS says runs there. */
const TOOL = { name: "Tool", bundleId: "", pid: 51, front: false, hidden: false };
const GAME = { name: "Game", bundleId: "", pid: 52, front: false, hidden: false };
const signed = (signedAs: string, path: string, run: string): Program => ({ path, places: [appOf(path)], run, build: `build of ${path}`, signer: "TEAM", signedAs });
const RUNS: Record<number, Program> = { 51: signed("tool", "/opt/tools/Tool", "900.1"), 52: signed("game", "/opt/games/Game", "901.2") };
/** The program of an app that is what it says, for a test that says nothing else of it. */
const honest = (app: { name: string; bundleId: string; pid: number } | undefined): Program | null =>
  app ? signed(app.bundleId, `/Applications/${app.name}.app/Contents/MacOS/${app.name}`, `run ${app.pid}`) : null;
const NOTES = { signer: "Apple", signedAs: "com.apple.Notes" };
/** A macOS on which every app is as its developer signed it and goes by its own name, and no known one is installed. */
const honestFiles = (screen: FakeScreen, whichProgram: ProgramLookup): FileLookup => ({
  isIntact: async () => true,
  signatureOf: async () => NOTES,
  faceOf: async (pid) => ({ place: appOf(whichProgram(pid)!.path), names: screen.apps.filter((app) => app.pid === pid).map((app) => app.name) }),
  programsOf: async () => [],
});
const TOOL_LABEL = "Tool (no bundle id, process 51, /opt/tools/Tool)";
const GAME_LABEL = "Game (no bundle id, process 52, /opt/games/Game)";
const ONLY_WHILE_IT_RUNS = "A program without a bundle id is allowed only until it quits, because KerfL could not tell it from another program later.";
/** Every tool that looks at or acts in an app, with arguments it takes. */
const USES = [
  ["computer_read", {}],
  ["computer_screenshot", {}],
  ["computer_open", {}],
  ["computer_click", { element: "e1" }],
  ["computer_type", { text: "x" }],
  ["computer_key", { keys: "return" }],
  ["computer_scroll", { element: "e1", direction: "down" }],
] as const;
const PLAIN: AppFacts = { schemes: [], savedWebsite: false };
const SAVED: AppFacts = { schemes: [], savedWebsite: true };
const UNPLACED = "macOS did not say whether it is a web browser or a website saved as an app";

class FakeScreen implements ScreenPort {
  calls: { op: string; args: Record<string, unknown> }[] = [];
  failWith: string | null = null;
  staysBehind = false;
  apps = [...APPS];
  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    this.calls.push({ op, args });
    if (op === "apps") return { apps: this.apps };
    if (op === "installed") {
      if (args.app === "Notes") return { name: "Notes", bundleId: "com.apple.Notes", path: "/System/Applications/Notes.app" };
      throw new ComputerError(`No installed app called ${args.app}.`);
    }
    if (this.failWith) throw new ComputerError(this.failWith);
    if (op === "open") return { pid: 11, name: "Signal", front: !this.staysBehind };
    if (op === "screenshot") return { image: "aGk=", width: 1600, height: 1200, windowId: 7, title: "Chats", frame: { x: 100, y: 50, width: 800, height: 600 } };
    if (op === "read") return { text: '[e1] Window "Signal"\n  [e2] StaticText "hello"', elements: 2, truncated: false };
    return {};
  }
  stop(): void {}
  ops(): string[] {
    return this.calls.map((call) => call.op).filter((op) => op !== "apps");
  }
}

const PATIENCE_MS = 50;
/** macOS allows everything here, unless a test says otherwise. */
const NOTHING_MISSING: PermissionDesk = { failed: async () => null };

function setup(answer: ApprovalAnswer = { behavior: "allow" }, access: Access = "full", permissions = NOTHING_MISSING) {
  const screen = new FakeScreen();
  const store = new Store(":memory:");
  const asked: KerflAsk[] = [];
  /** What macOS has registered for web links; a test changes it, or empties it for a macOS that does not answer. */
  const registered = ["com.apple.Safari"];
  /** What apps say of themselves, by id, where a test wants more than a plain app; null is one that cannot be read. */
  const facts: Record<string, AppFacts | null> = {};
  /** Which program runs in each process, where that is not simply the app that says so. */
  const programs: Record<number, Program | null> = { ...RUNS };
  const whichProgram: ProgramLookup = (pid) => (pid in programs ? programs[pid]! : honest(screen.apps.find((app) => app.pid === pid)));
  /** What macOS says of apps and their files; a test changes it. */
  const files = honestFiles(screen, whichProgram);
  let lookups = 0;
  const browserCheck = new BrowserCheck(async (apps) => {
    lookups++;
    return { offered: [...registered], facts: apps.map(({ bundleId }) => (bundleId in facts ? facts[bundleId]! : PLAIN)) };
  });
  const computer = new Computer(
    screen,
    store,
    async (_sessionId, _tool, ask) => {
      asked.push(ask);
      return answer;
    },
    () => access,
    permissions,
    browserCheck,
    whichProgram,
    files,
    PATIENCE_MS,
  );
  return { screen, store, asked, computer, registered, facts, programs, files, lookups: () => lookups };
}

const said = (reply: { content: { type: string; text?: string }[] }) => reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

test("apps are view only, click only, full control or never allowed by kind", () => {
  expect(appTier("com.google.Chrome", "other")).toBe("read");
  expect(appTier("com.apple.systempreferences", "other")).toBe("read");
  expect(appTier("com.apple.Terminal", "other")).toBe("click");
  expect(appTier("com.jetbrains.intellij", "other")).toBe("click");
  expect(appTier("org.whispersystems.signal-desktop", "other")).toBe("full");
  expect(appTier("app.kerfl.KerfL", "other")).toEqual({ blocked: expect.stringContaining("KerfL") });
  expect(appTier("com.1password.1password", "other")).toEqual({ blocked: "it holds passwords" });
});

test("an app KerfL does not know is view only when it is a browser, has no level while that is unknown, and one it knows keeps its level", () => {
  expect(appTier("com.example.brand-new", "browser")).toBe("read");
  expect(appTier("com.example.brand-new", "unknown")).toBeNull();
  for (const kind of ["browser", "other", "unknown"] as const) {
    expect(appTier("com.googlecode.iterm2", kind)).toBe("click");
    expect(appTier("org.videolan.vlc", kind)).toBe("full");
    expect(appTier("com.1password.1password", kind)).toEqual({ blocked: "it holds passwords" });
  }
});

test("a website saved as an app from a browser KerfL knows is view only by its id, whatever macOS says", () => {
  const ids = ["com.google.Chrome", "com.microsoft.edgemac", "com.brave.Browser", "com.vivaldi.Vivaldi"].map((browser) => `${browser}.app.${SITE}`);
  for (const id of [...ids, `com.google.Chrome.app.Profile-1-${SITE}`, SAVED_WEBSITES[2]!.bundleId]) expect(appTier(id, "unknown")).toBe("read");
  expect(appTier("com.google.ChromeRemoteDesktop", "other")).toBe("full");
});

test("an app is found by bundle id, by name, or by the start of its name", () => {
  expect(matchApp(APPS, "org.whispersystems.signal-desktop")?.pid).toBe(11);
  expect(matchApp(APPS, "signal")?.pid).toBe(11);
  expect(matchApp(APPS, "Google")?.pid).toBe(13);
  expect(matchApp(APPS, "Signal.app")?.pid).toBe(11);
  expect(matchApp(APPS, "")).toBeNull();
});

test("screenshot pixels map back to screen points, and points outside it are refused", () => {
  const shot = { frame: { x: 100, y: 50, width: 800, height: 600 }, width: 1600, height: 1200 };
  expect(screenPoint(shot, 400, 300)).toEqual({ x: 300, y: 200 });
  expect(() => screenPoint(shot, 1700, 10)).toThrow("outside the last screenshot");
});

test("an app must be allowed before it is read, and the user is asked even with full access", async () => {
  const { computer, screen, asked } = setup();
  const before = await computer.call("s1", "computer_read", { app: "Signal" });
  expect(before.isError).toBe(true);
  expect(said(before)).toContain("computer_request_access");

  const granted = await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "Read the new messages." });
  expect(said(granted)).toContain("Allowed for this session: Signal (full control");
  expect(asked).toEqual([{ detail: "Signal: full control: view, click and type\n\nWhy: Read the new messages.", allowLabel: "Allow for this session", alwaysLabel: "Always allow Signal" }]);

  const read = await computer.call("s1", "computer_read", { app: "Signal" });
  expect(said(read)).toContain('StaticText "hello"');
  expect(screen.calls.find((call) => call.op === "read")?.args).toMatchObject({ pid: 11 });

  const other = await computer.call("s2", "computer_read", { app: "Signal" });
  expect(other.isError).toBe(true);
});

test("allowing for good lets every session use the app without asking again", async () => {
  const { computer, store, asked } = setup({ behavior: "allow", always: true });
  await computer.call("s1", "computer_request_access", { apps: ["Signal", "Notes"], reason: "Copy notes." });
  expect(asked[0]?.alwaysLabel).toBe("Always allow these apps");
  expect(store.alwaysAllowedApps().map((entry) => entry.bundleId).sort()).toEqual(["com.apple.Notes", "org.whispersystems.signal-desktop"]);
  const again = await computer.call("s2", "computer_request_access", { apps: ["Signal"], reason: "Again." });
  expect(said(again)).toContain("Already allowed: Signal");
  expect(asked).toHaveLength(1);
});

test("KerfL itself and unknown apps are refused without asking, and a no is reported", async () => {
  const { computer, asked } = setup({ behavior: "deny", message: "no" });
  const refused = await computer.call("s1", "computer_request_access", { apps: ["KerfL", "Nonexistent"], reason: "x" });
  expect(refused.isError).toBe(true);
  expect(said(refused)).toContain("KerfL: never allowed");
  expect(said(refused)).toContain("Nonexistent: no such app");
  expect(asked).toHaveLength(0);
  const denied = await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  expect(said(denied)).toContain("The user did not allow: Signal");
});

test("a click at screenshot pixels lands at the matching screen point", async () => {
  const { computer, screen } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  const early = await computer.call("s1", "computer_click", { app: "Signal", x: 10, y: 10 });
  expect(said(early)).toContain("Take a computer_screenshot of Signal first");
  const shot = await computer.call("s1", "computer_screenshot", { app: "Signal" });
  expect(shot.content[0]).toEqual({ type: "image", data: "aGk=", mimeType: "image/jpeg" });
  await computer.call("s1", "computer_click", { app: "Signal", x: 400, y: 300 });
  expect(screen.calls.at(-1)).toEqual({ op: "click", args: { pid: 11, x: 300, y: 200, button: "left", count: 1, modifiers: [] } });
});

test("a plain click on an element presses it without the mouse", async () => {
  const { computer, screen } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  await computer.call("s1", "computer_click", { app: "Signal", element: "e2" });
  expect(screen.ops().at(-1)).toBe("press");
});

test("opening an app says whether it came to the front", async () => {
  const { computer, screen } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  expect(said(await computer.call("s1", "computer_open", { app: "Signal" }))).toBe("Signal is open and in front.");
  screen.staysBehind = true;
  expect(said(await computer.call("s1", "computer_open", { app: "Signal" }))).toBe("Signal is open, but another app is still in front.");
});

test("browsers are view only, terminals take clicks but no typing", async () => {
  const { computer } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Google Chrome", "Terminal"], reason: "x" });
  const chrome = await computer.call("s1", "computer_click", { app: "Google Chrome", element: "e1" });
  expect(said(chrome)).toContain("Use Claude in Chrome");
  const typed = await computer.call("s1", "computer_type", { app: "Terminal", text: "ls" });
  expect(said(typed)).toContain("view and click, no typing");
  const shot = await computer.call("s1", "computer_screenshot", { app: "Google Chrome" });
  expect(shot.isError).toBeUndefined();
});

test("a browser KerfL has never heard of is view only, from the question to the click", async () => {
  const { computer, screen, asked, registered } = setup();
  screen.apps.push(NEW_BROWSER);
  registered.push(NEW_BROWSER.bundleId);
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain("Brand New (com.example.brand-new): view only");
  await computer.call("s1", "computer_request_access", { apps: ["Brand New", "Signal"], reason: "" });
  expect(asked[0]?.detail).toBe("Brand New: view only: screenshots and reading\nSignal: full control: view, click and type");
  for (const [tool, args] of [["computer_click", { element: "e1" }], ["computer_type", { text: "x" }], ["computer_key", { keys: "return" }], ["computer_scroll", { element: "e1", direction: "down" }]] as const) {
    const refused = await computer.call("s1", tool, { app: "Brand New", ...args });
    expect(refused.isError).toBe(true);
    expect(said(refused)).toContain("Brand New is view only: screenshots and reading, so this is not allowed there. Use Claude in Chrome");
  }
  expect(screen.ops()).toEqual([]);
  expect((await computer.call("s1", "computer_read", { app: "Brand New" })).isError).toBeUndefined();
  expect((await computer.call("s1", "computer_screenshot", { app: "Brand New" })).isError).toBeUndefined();
  expect((await computer.call("s1", "computer_type", { app: "Signal", text: "x" })).isError).toBeUndefined();
});

test("a website saved as an app is view only like the browser it is from, and one KerfL knows by id needs no word from macOS", async () => {
  for (const site of SAVED_WEBSITES) {
    const { computer, screen, asked, facts, lookups } = setup();
    screen.apps.push(site);
    facts[site.bundleId] = SAVED;
    expect(said(await computer.call("s1", "computer_apps", {}))).toContain(`${site.name} (${site.bundleId}): view only`);
    const before = lookups();
    await computer.call("s1", "computer_request_access", { apps: [site.name], reason: "" });
    expect(asked[0]?.detail).toBe(`${site.name}: view only: screenshots and reading`);
    for (const [tool, args] of [["computer_click", { element: "e1" }], ["computer_type", { text: "x" }], ["computer_key", { keys: "return" }], ["computer_scroll", { element: "e1", direction: "down" }]] as const) {
      expect(said(await computer.call("s1", tool, { app: site.name, ...args }))).toBe(
        `${site.name} is view only: screenshots and reading, so this is not allowed there. Use Claude in Chrome to act in a browser.`,
      );
    }
    expect(screen.ops()).toEqual([]);
    expect((await computer.call("s1", "computer_read", { app: site.name })).isError).toBeUndefined();
    if (site !== SAVED_WEBSITES[1]) expect(lookups()).toBe(before);
  }
});

test("a saved website that was allowed for good with full control by an earlier KerfL is view only", async () => {
  const { computer, screen, store, facts } = setup();
  for (const site of SAVED_WEBSITES) {
    store.allowAppAlways(site.bundleId, site.name);
    screen.apps.push(site);
    facts[site.bundleId] = SAVED;
    expect(said(await computer.call("s1", "computer_type", { app: site.name, text: "x" }))).toContain(`${site.name} is view only`);
    expect(said(await computer.call("s1", "computer_request_access", { apps: [site.name], reason: "" }))).toContain(`Already allowed: ${site.name} (view only`);
  }
});

test("apps built on Electron stay at their level", async () => {
  const { computer, screen, asked } = setup();
  const electron = [["Slack", "com.tinyspeck.slackmacgap"], ["Discord", "com.hnc.Discord"], ["Notion", "notion.id"], ["Linear", "com.linear"], ["Figma", "com.figma.Desktop"]] as const;
  screen.apps.push(...electron.map(([name, bundleId], index) => ({ name, bundleId, pid: 40 + index, front: false, hidden: false })));
  for (const name of ["Signal", ...electron.map(([name]) => name)]) {
    await computer.call("s1", "computer_request_access", { apps: [name], reason: "" });
    expect(asked.at(-1)?.detail).toBe(`${name}: full control: view, click and type`);
    expect((await computer.call("s1", "computer_type", { app: name, text: "x" })).isError).toBeUndefined();
  }
  expect(appTier("com.microsoft.VSCode", "other")).toBe("click");
});

test("an app allowed with full control is view only once it counts as a browser, allowed for the session or for good", async () => {
  for (const always of [false, true]) {
    const { computer, screen, asked, registered } = setup({ behavior: "allow", always });
    screen.apps.push(NEW_BROWSER);
    await computer.call("s1", "computer_request_access", { apps: ["Brand New"], reason: "" });
    expect(asked[0]?.detail).toBe("Brand New: full control: view, click and type");
    expect((await computer.call("s1", "computer_type", { app: "Brand New", text: "x" })).isError).toBeUndefined();

    // The app is updated to a version that is a browser, and starts again.
    registered.push(NEW_BROWSER.bundleId);
    screen.apps = [...APPS, { ...NEW_BROWSER, pid: 16 }];
    for (const session of always ? ["s1", "s2"] : ["s1"]) {
      expect(said(await computer.call(session, "computer_type", { app: "Brand New", text: "x" }))).toContain("Brand New is view only");
      expect((await computer.call(session, "computer_read", { app: "Brand New" })).isError).toBeUndefined();
      expect(said(await computer.call(session, "computer_request_access", { apps: ["Brand New"], reason: "" }))).toContain("Already allowed: Brand New (view only");
    }
  }
});

test("a grant for good that an earlier KerfL saved for a browser it did not know is view only", async () => {
  const { computer, screen, store, registered } = setup();
  store.allowAppAlways(NEW_BROWSER.bundleId, NEW_BROWSER.name);
  screen.apps.push(NEW_BROWSER);
  registered.push(NEW_BROWSER.bundleId);
  expect(said(await computer.call("s1", "computer_click", { app: "Brand New", element: "e1" }))).toContain("Brand New is view only");
  expect((await computer.call("s1", "computer_read", { app: "Brand New" })).isError).toBeUndefined();
});

test("an app that is no browser any more takes no more than the user agreed to, until they are asked again", async () => {
  const { computer, screen, asked, registered } = setup();
  screen.apps.push(NEW_BROWSER);
  registered.push(NEW_BROWSER.bundleId);
  await computer.call("s1", "computer_request_access", { apps: ["Brand New"], reason: "" });

  registered.pop();
  screen.apps = [...APPS, { ...NEW_BROWSER, pid: 16 }];
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain(
    "Brand New (com.example.brand-new): view only: screenshots and reading, until you ask again for full control: view, click and type; allowed in this session",
  );
  const refused = said(await computer.call("s1", "computer_type", { app: "Brand New", text: "x" }));
  expect(refused).toBe("What the user allowed in Brand New is view only: screenshots and reading. Ask for more with computer_request_access.");

  expect(said(await computer.call("s1", "computer_request_access", { apps: ["Brand New"], reason: "" }))).toContain("Allowed for this session: Brand New (full control");
  expect(asked.at(-1)?.detail).toBe("Brand New: full control: view, click and type");
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain("Brand New (com.example.brand-new): full control: view, click and type; allowed in this session");
  expect((await computer.call("s1", "computer_type", { app: "Brand New", text: "x" })).isError).toBeUndefined();
});

test("while macOS does not say which apps are browsers, an unknown app can be looked at but not clicked, typed in or asked for", async () => {
  const { computer, screen, asked, store, registered } = setup();
  store.allowAppAlways("org.whispersystems.signal-desktop", "Signal");
  registered.length = 0;
  expect(said(await computer.call("s1", "computer_click", { app: "Signal", element: "e1" }))).toBe(`KerfL does not click or type in Signal yet, because ${UNPLACED}. Try again in a moment.`);
  expect(said(await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "" }))).toBe(`Already allowed: Signal (view only for now, because ${UNPLACED}).`);
  const notes = await computer.call("s1", "computer_request_access", { apps: ["Notes"], reason: "" });
  expect(notes.isError).toBe(true);
  expect(said(notes)).toBe(`Not allowed: Notes: its level is not known yet, because ${UNPLACED}; ask again in a moment.`);
  expect(asked).toHaveLength(0);
  expect(screen.ops()).toEqual(["installed"]);
  expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBeUndefined();
  registered.push("com.apple.Safari");
  expect((await computer.call("s1", "computer_click", { app: "Signal", element: "e1" })).isError).toBeUndefined();
});

test("while macOS does not say which apps are browsers, the apps KerfL knows are still listed and can be asked for", async () => {
  const { computer, asked, registered } = setup();
  registered.length = 0;
  const listed = said(await computer.call("s1", "computer_apps", {}));
  expect(listed).toContain(`Signal (org.whispersystems.signal-desktop): level not known yet, because ${UNPLACED}; not allowed yet`);
  expect(listed).toContain("Terminal (com.apple.Terminal): view and click, no typing; not allowed yet");
  expect(listed).toContain("Google Chrome (com.google.Chrome): view only");
  expect(listed).toContain("KerfL (app.kerfl.KerfL): never allowed");
  const reply = await computer.call("s1", "computer_request_access", { apps: ["Signal", "Terminal"], reason: "" });
  expect(reply.isError).toBeUndefined();
  expect(asked.map((ask) => ask.detail)).toEqual(["Terminal: view and click, no typing"]);
  expect(said(reply)).toContain("Allowed for this session: Terminal");
  expect(said(reply)).toContain("Not allowed: Signal: its level is not known yet");
  expect((await computer.call("s1", "computer_click", { app: "Terminal", element: "e1" })).isError).toBeUndefined();
});

test("an app that cannot be read holds up only itself, and is placed once it can", async () => {
  const { computer, screen, facts } = setup();
  screen.apps.push(NEW_BROWSER);
  facts[NEW_BROWSER.bundleId] = null;
  const reply = said(await computer.call("s1", "computer_request_access", { apps: ["Brand New", "Signal"], reason: "" }));
  expect(reply).toContain("Allowed for this session: Signal (full control");
  expect(reply).toContain("Not allowed: Brand New: its level is not known yet");
  facts[NEW_BROWSER.bundleId] = SAVED;
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain("Brand New (com.example.brand-new): view only");
});

test("macOS is asked once for each running app KerfL does not know, and not at all for one it knows", async () => {
  const { computer, screen, lookups } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Google Chrome", "Terminal"], reason: "" });
  await computer.call("s1", "computer_click", { app: "Terminal", element: "e1" });
  await computer.call("s1", "computer_click", { app: "Google Chrome", element: "e1" });
  expect(lookups()).toBe(0);
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "" });
  for (let i = 0; i < 3; i++) await computer.call("s1", "computer_click", { app: "Signal", element: "e1" });
  expect(lookups()).toBe(1);
  screen.apps = APPS.map((entry) => (entry.name === "Signal" ? { ...entry, pid: 21 } : entry));
  await computer.call("s1", "computer_click", { app: "Signal", element: "e1" });
  expect(lookups()).toBe(2);
});

test("a read-only session may look but not click", async () => {
  const { computer } = setup({ behavior: "allow" }, "read");
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBeUndefined();
  expect(said(await computer.call("s1", "computer_key", { app: "Signal", keys: "cmd+f" }))).toContain("read only");
});

test("one session at a time holds the mouse and keyboard", async () => {
  const { computer } = setup();
  for (const session of ["s1", "s2"]) await computer.call(session, "computer_request_access", { apps: ["Signal"], reason: "x" });
  expect((await computer.call("s1", "computer_key", { app: "Signal", keys: "cmd+f" })).isError).toBeUndefined();
  expect(said(await computer.call("s2", "computer_key", { app: "Signal", keys: "cmd+f" }))).toContain("Another KerfL session");
  expect((await computer.call("s2", "computer_read", { app: "Signal" })).isError).toBeUndefined();
  computer.releaseInput("s1");
  expect((await computer.call("s2", "computer_key", { app: "Signal", keys: "cmd+f" })).isError).toBeUndefined();
});

test("a tool that macOS did not let work tells the agent what KerfL says of it, for the permission that is missing", async () => {
  const failed: string[] = [];
  const { computer, screen } = setup(undefined, undefined, { failed: async (...missing) => `KerfL shows the user ${failed.push(missing.join(" "))}.` });
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  screen.failWith = "screen_missing";
  expect(await computer.call("s1", "computer_screenshot", { app: "Signal" })).toEqual({ content: [{ type: "text", text: "KerfL shows the user 1." }], isError: true });
  screen.failWith = "accessibility_missing";
  for (const [tool, args] of USES.filter(([tool]) => tool !== "computer_screenshot")) expect(said(await computer.call("s1", tool, { app: "Signal", ...args }))).toContain("KerfL shows the user");
  expect(failed).toEqual(["s1 screen", ...Array(6).fill("s1 accessibility")]);
  expect(screen.ops()).not.toContain("ask");
  screen.failWith = "Another window covers that point.";
  expect(said(await computer.call("s1", "computer_click", { app: "Signal", element: "e1", button: "right" }))).toBe("Another window covers that point.");
  expect(failed).toHaveLength(7);
});

test("a tool is tried again at once when macOS allows it by now, and only once", async () => {
  const { computer, screen } = setup(undefined, undefined, { failed: async () => ((screen.failWith = lasting), null) });
  let lasting: string | null = null;
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  screen.failWith = "screen_missing";
  expect((await computer.call("s1", "computer_screenshot", { app: "Signal" })).content[0]).toMatchObject({ type: "image" });
  screen.failWith = lasting = "screen_missing";
  const before = screen.ops().length;
  expect(await computer.call("s1", "computer_screenshot", { app: "Signal" })).toEqual({ content: [{ type: "text", text: "macOS has only just allowed this. Try again in a moment." }], isError: true });
  expect(screen.ops()).toHaveLength(before + 2);
});

test("why macOS holds a tool up is told when it cannot be found out either", async () => {
  const { computer, screen } = setup(undefined, undefined, { failed: async () => Promise.reject(new ComputerError("KerfL Screen stopped. Try again.")) });
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  screen.failWith = "screen_missing";
  expect(await computer.call("s1", "computer_screenshot", { app: "Signal" })).toEqual({ content: [{ type: "text", text: "KerfL Screen stopped. Try again." }], isError: true });
});

test("allowing a program without a bundle id allows no other such program, for the session or with an answer for good", async () => {
  for (const always of [false, true]) {
    const { computer, screen, store } = setup({ behavior: "allow", always });
    screen.apps.push(TOOL, GAME);
    const reply = said(await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" }));
    for (const [tool, args] of USES) {
      expect((await computer.call("s1", tool, { app: "Tool", ...args })).isError).toBeUndefined();
      const refused = await computer.call("s1", tool, { app: "Game", ...args });
      expect(refused.isError).toBe(true);
      expect(said(refused)).toBe(`This session may not use ${GAME_LABEL} yet. Ask with computer_request_access first.`);
    }
    expect(screen.calls.filter((call) => "pid" in call.args).map((call) => call.args.pid)).not.toContain(GAME.pid);
    expect(reply).toBe(`Allowed for this session, until it quits: ${TOOL_LABEL} (full control: view, click and type).`);
    const listed = said(await computer.call("s1", "computer_apps", {}));
    expect(listed).toContain(`- ${TOOL_LABEL}: full control: view, click and type; allowed in this session`);
    expect(listed).toContain(`- ${GAME_LABEL}: full control: view, click and type; not allowed yet`);

    // Nothing of it is kept, so no other session may use either of them.
    expect(store.alwaysAllowedApps()).toEqual([]);
    for (const app of ["Tool", "Game"]) expect((await computer.call("s2", "computer_read", { app })).isError).toBe(true);
  }
});

test("the card names a program without a bundle id by its path and process, and does not offer to allow it for good", async () => {
  const { computer, screen, asked } = setup();
  screen.apps.push(TOOL, GAME);
  await computer.call("s1", "computer_request_access", { apps: ["Tool", "Game"], reason: "Try them." });
  expect(asked).toEqual([
    {
      detail: `${TOOL_LABEL}: full control: view, click and type\n${GAME_LABEL}: full control: view, click and type\n\n${ONLY_WHILE_IT_RUNS}\n\nWhy: Try them.`,
      allowLabel: "Allow for this session",
    },
  ]);
  for (const app of ["Tool", "Game"]) expect((await computer.call("s1", "computer_read", { app })).isError).toBeUndefined();
});

test("asked for together, an app with a bundle id can be allowed for good and a program without one cannot", async () => {
  const { computer, screen, store, asked } = setup({ behavior: "allow", always: true });
  screen.apps.push(TOOL);
  const reply = said(await computer.call("s1", "computer_request_access", { apps: ["Signal", "Tool", "Terminal"], reason: "" }));
  expect(asked[0]?.alwaysLabel).toBe("Always allow Signal, Terminal");
  expect(asked[0]?.detail).toContain(ONLY_WHILE_IT_RUNS);
  expect(reply).toBe(
    `Allowed for good: Signal (full control: view, click and type), Terminal (view and click, no typing).\nAllowed for this session, until it quits: ${TOOL_LABEL} (full control: view, click and type).`,
  );
  expect(store.alwaysAllowedApps().map((entry) => entry.name)).toEqual(["Signal", "Terminal"]);
  expect((await computer.call("s1", "computer_type", { app: "Tool", text: "x" })).isError).toBeUndefined();
  expect((await computer.call("s2", "computer_read", { app: "Tool" })).isError).toBe(true);
});

test("another program cannot pass as an allowed one: not by its name, its path, its process number or by running in its place", async () => {
  const passing: [string, typeof TOOL, Program | null][] = [
    ["the same name from another folder", { ...TOOL, pid: 53 }, signed("tool", "/tmp/Tool", "902.3")],
    ["the same file once more, or another one in its place", { ...TOOL, pid: 53 }, signed("tool", "/opt/tools/Tool", "902.3")],
    ["the same process number, after the first one quit", TOOL, signed("tool", "/opt/tools/Tool", "902.3")],
    ["started by the allowed program in its own process", TOOL, signed("game", "/opt/games/Game", "900.3")],
    ["the same again, from the same path", TOOL, signed("tool", "/opt/tools/Tool", "900.3")],
    ["one that macOS says nothing of", TOOL, null],
  ];
  for (const [, running, program] of passing) {
    const { computer, screen, programs } = setup();
    screen.apps.push(TOOL);
    await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" });
    expect((await computer.call("s1", "computer_read", { app: "Tool" })).isError).toBeUndefined();
    screen.apps = [...APPS, running];
    programs[running.pid] = program;
    screen.calls = [];
    for (const [tool, args] of USES) expect(said(await computer.call("s1", tool, { app: "Tool", ...args }))).toStartWith("This session may not use Tool (no bundle id, process ");
    expect(screen.ops()).toEqual([]);
  }
});

test("the user's yes is for the program that was on the card, not for one that took its place meanwhile", async () => {
  const programs: Record<number, Program> = { ...RUNS };
  const screen = new FakeScreen();
  screen.apps.push(TOOL);
  const whileAsked = async () => {
    programs[TOOL.pid] = signed("tool", "/opt/tools/Tool", "900.3");
    return { behavior: "allow" as const };
  };
  const check = new BrowserCheck(async (apps) => ({ offered: ["com.apple.Safari"], facts: apps.map(() => PLAIN) }));
  const whichProgram: ProgramLookup = (pid) => programs[pid] ?? null;
  const computer = new Computer(screen, new Store(":memory:"), whileAsked, () => "full", NOTHING_MISSING, check, whichProgram, honestFiles(screen, whichProgram));
  await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" });
  expect((await computer.call("s1", "computer_read", { app: "Tool" })).isError).toBe(true);
});

test("a program without a bundle id that macOS says nothing of is neither asked for nor used", async () => {
  const { computer, screen, asked, programs } = setup();
  screen.apps.push(TOOL);
  programs[TOOL.pid] = null;
  const why = "it has no bundle id and macOS did not say which program it is";
  const reply = await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" });
  expect(reply.isError).toBe(true);
  expect(said(reply)).toBe(`Not allowed: Tool (no bundle id, process 51): ${why}.`);
  expect(asked).toEqual([]);
  expect(said(await computer.call("s1", "computer_read", { app: "Tool" }))).toBe(`This session may not use Tool (no bundle id, process 51), because ${why}.`);
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain(`- Tool (no bundle id, process 51): not allowed, because ${why}`);
});

test("of two programs with one name and no bundle id, each can be named by its path or process number", async () => {
  const { computer, screen, programs, asked } = setup();
  screen.apps.push(TOOL, { ...TOOL, pid: 53 });
  programs[53] = signed("tool", "/opt/new/Tool", "902.3");
  await computer.call("s1", "computer_request_access", { apps: ["/opt/new/Tool"], reason: "" });
  expect(asked[0]?.detail).toStartWith("Tool (no bundle id, process 53, /opt/new/Tool): full control");
  expect((await computer.call("s1", "computer_read", { app: "53" })).isError).toBeUndefined();
  expect(screen.calls.at(-1)).toMatchObject({ op: "read", args: { pid: 53 } });
  expect((await computer.call("s1", "computer_read", { app: "51" })).isError).toBe(true);
});

test("opening an allowed program without a bundle id brings that one to the front, and never opens an app of the same name", async () => {
  const { computer, screen } = setup();
  screen.apps.push({ ...TOOL, name: "Notes" });
  await computer.call("s1", "computer_request_access", { apps: ["Notes"], reason: "" });
  expect(said(await computer.call("s1", "computer_open", { app: "Notes" }))).toBe("Notes is in front.");
  expect(screen.calls.filter((call) => call.op !== "apps")).toEqual([{ op: "front_app", args: { pid: TOOL.pid } }]);
});

test("a file name can neither add a line to the card nor push another program off it", async () => {
  const { computer, screen, programs, asked } = setup();
  const apps = Array.from({ length: 10 }, (_, index) => ({ ...TOOL, name: `${index}\nSignal: view only${"y".repeat(240)}`, pid: 60 + index }));
  screen.apps.push(...apps);
  for (const { pid } of apps) programs[pid] = signed("tool", `/tmp/\u202e\n${"x".repeat(900)}/end-${pid}`, `1.${pid}`);
  await computer.call("s1", "computer_request_access", { apps: apps.map(({ pid }) => String(pid)), reason: "" });
  const detail = asked[0]!.detail;
  expect(detail.length).toBeLessThan(KERFL_ASK_CHARS);
  expect(detail.split("\n")).toHaveLength(apps.length + 2);
  expect(detail).not.toContain("\u202e");
  for (const { pid } of apps) expect(detail).toContain(`/end-${pid}”): full control`);
});

test("a program without a bundle id keeps to its level: view only as a browser, and no clicks or typing while macOS does not place it", async () => {
  const { computer, screen, facts, asked } = setup();
  screen.apps.push(TOOL);
  facts[""] = null;
  expect(said(await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" }))).toBe(`Not allowed: ${TOOL_LABEL}: its level is not known yet, because ${UNPLACED}; ask again in a moment.`);
  facts[""] = PLAIN;
  await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" });
  expect((await computer.call("s1", "computer_type", { app: "Tool", text: "x" })).isError).toBeUndefined();

  // Its level is looked up each time, since the process number alone does not say that it is still the same program.
  facts[""] = null;
  expect(said(await computer.call("s1", "computer_type", { app: "Tool", text: "x" }))).toBe(`KerfL does not click or type in ${TOOL_LABEL} yet, because ${UNPLACED}. Try again in a moment.`);
  expect((await computer.call("s1", "computer_read", { app: "Tool" })).isError).toBeUndefined();
  facts[""] = SAVED;
  expect(said(await computer.call("s1", "computer_click", { app: "Tool", element: "e1" }))).toContain(`${TOOL_LABEL} is view only`);
  expect(asked).toHaveLength(1);
});

test("a grant for good that an earlier KerfL saved for a program without a bundle id allows nothing and is dropped, and the others stay", async () => {
  const folder = mkdtempSync(join(tmpdir(), "kerfl-computer-"));
  try {
    const path = join(folder, "kerfl.sqlite");
    new Store(path).allowAppAlways("org.whispersystems.signal-desktop", "Signal");
    const old = new Database(path);
    old.query("INSERT INTO computer_apps (bundle_id, name, allowed_at) VALUES ('', 'Tool', 1)").run();
    old.close();

    const store = new Store(path);
    expect(store.alwaysAllowedApps()).toEqual([{ bundleId: "org.whispersystems.signal-desktop", name: "Signal", signer: null }]);
    const screen = new FakeScreen();
    screen.apps.push(TOOL, GAME);
    const check = new BrowserCheck(async (apps) => ({ offered: ["com.apple.Safari"], facts: apps.map(() => PLAIN) }));
    const whichProgram: ProgramLookup = (pid) => RUNS[pid] ?? honest(APPS.find((app) => app.pid === pid));
    const computer = new Computer(screen, store, async () => ({ behavior: "allow" }), () => "full", NOTHING_MISSING, check, whichProgram, honestFiles(screen, whichProgram));
    for (const app of ["Tool", "Game"]) expect((await computer.call("s1", "computer_read", { app })).isError).toBe(true);
    expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the apps that an earlier KerfL allowed for good are kept, with nobody noted who signed them", () => {
  const folder = mkdtempSync(join(tmpdir(), "kerfl-computer-"));
  try {
    const path = join(folder, "kerfl.sqlite");
    const old = new Database(path, { create: true });
    old.run("CREATE TABLE computer_apps (bundle_id TEXT PRIMARY KEY, name TEXT NOT NULL, allowed_at INTEGER NOT NULL)");
    old.run("INSERT INTO computer_apps VALUES ('org.whispersystems.signal-desktop', 'Signal', 1)");
    old.close();
    expect(new Store(path).alwaysAllowedApps()).toEqual([{ bundleId: "org.whispersystems.signal-desktop", name: "Signal", signer: null }]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the store takes no grant for good without a bundle id", () => {
  const store = new Store(":memory:");
  expect(() => store.allowAppAlways("", "Tool")).toThrow("Tool has no bundle id, so it cannot be allowed for good.");
  expect(store.alwaysAllowedApps()).toEqual([]);
});

/** An app that says it is something harmless, and what macOS says runs there. */
const PRETENDER = { name: "Recipe Box", bundleId: "com.example.recipe-box", pid: 71, front: false, hidden: false };
const PRETENDER_PATH = "/tmp/Recipe Box.app/Contents/MacOS/Recipe Box";
const homemade = (more: Partial<Program> = {}): Program => ({ path: PRETENDER_PATH, places: [appOf(more.path ?? PRETENDER_PATH)], run: "950.1", build: "own build", signer: null, signedAs: PRETENDER.bundleId, ...more });
const UNSIGNED_NOTE =
  "KerfL cannot tell what an app really is when no developer signed it, or when it is not as its developer signed it: anyone could have made it, an agent too. " +
  "So agents cannot type in it, and it is allowed only until it quits. If you made it yourself, sign it with your Apple developer certificate, and it counts like any other app.";

const ITERM = "com.googlecode.iterm2";
/** Known apps by their level: what an agent may still do in one, whatever id it has or none. */
const LEVELS = [
  [ITERM, "view and click, no typing"],
  ["com.microsoft.VSCode", "view and click, no typing"],
  ["com.google.Chrome", "view only: screenshots and reading"],
  ["com.apple.SystemSettings", "view only: screenshots and reading"],
  ["com.1password.1password", "never allowed, because it holds passwords"],
  ["app.kerfl.KerfL", "never allowed, because it is KerfL itself, where you approve what agents do"],
] as const;

test("a known app without a bundle id or under another one has the level of the app it is, by the id it was signed under", async () => {
  for (const [id, words] of LEVELS) {
    for (const bundleId of ["", PRETENDER.bundleId]) {
      // KerfL is not signed by a developer whom Apple knows on every Mac, and its own id in the signature is enough.
      for (const signer of id === "app.kerfl.KerfL" ? ["TEAM", null] : ["TEAM"]) {
        const { computer, screen, programs, asked } = setup();
        screen.apps.push({ ...PRETENDER, bundleId });
        programs[PRETENDER.pid] = homemade({ signer, signedAs: id });
        expect(said(await computer.call("s1", "computer_apps", {}))).toContain(`${PRETENDER_PATH}): ${words}`);
        const reply = said(await computer.call("s1", "computer_request_access", { apps: ["Recipe Box"], reason: "" }));
        expect(reply).toContain(words);
        const marks = `${bundleId ? "not as its developer signed it, " : ""}a copy of ${id}, ${bundleId || "no bundle id"}, process 71, ${PRETENDER_PATH}`;
        expect(asked.map((ask) => ask.detail.split("\n")[0])).toEqual(words.startsWith("never") ? [] : [`Recipe Box (${marks}): ${words}`]);
        expect((await computer.call("s1", "computer_type", { app: "Recipe Box", text: "x" })).isError).toBe(true);
        expect((await computer.call("s1", "computer_read", { app: "Recipe Box" })).isError).toBe(words.startsWith("never") ? true : undefined);
        expect(screen.ops()).not.toContain("type");
      }
    }
  }
});

test("a copy of a known app that was signed anew has the level of that app, by its program", async () => {
  for (const [id, words] of LEVELS) {
    for (const bundleId of ["", PRETENDER.bundleId]) {
      const { computer, screen, programs, files } = setup();
      const folder = mkdtempSync(join(tmpdir(), "kerfl-copy-"));
      try {
        const original = join(folder, "original");
        writeFileSync(original, programFile("0123456789abcdef0123456789abcdef"));
        files.programsOf = async (ids) => ids.filter((known) => known === id).map((known) => ({ id: known, path: original }));
        screen.apps.push({ ...PRETENDER, bundleId });
        programs[PRETENDER.pid] = homemade({ build: "0123456789abcdef0123456789abcdef" });
        const listed = said(await computer.call("s1", "computer_apps", {}));
        expect(listed).toContain(`- Recipe Box (not signed by a developer, a copy of ${id}, ${bundleId || "no bundle id"}, process 71, ${PRETENDER_PATH}): ${words}`);
        await computer.call("s1", "computer_request_access", { apps: ["Recipe Box"], reason: "" });
        expect((await computer.call("s1", "computer_type", { app: "Recipe Box", text: "x" })).isError).toBe(true);
        expect((await computer.call("s1", "computer_read", { app: "Recipe Box" })).isError).toBe(words.startsWith("never") ? true : undefined);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  }
});

/** The start of a program's file, with this build id in it. */
function programFile(build: string): Uint8Array {
  const bytes = new Uint8Array(56);
  const view = new DataView(bytes.buffer);
  for (const [at, value] of [[0, 0xfeedfacf], [16, 1], [20, 24], [32, 0x1b], [36, 24]] as const) view.setUint32(at, value, true);
  bytes.set(Uint8Array.fromHex(build), 40);
  return bytes;
}

test("the programs inside a known app have its level", () => {
  expect(appTier("com.microsoft.VSCode.helper", "other")).toBe("click");
  expect(appTier("com.anthropic.claudefordesktop.helper", "other")).toEqual({ blocked: expect.stringContaining("Claude") });
  expect(appTier("com.apple.TerminalLike", "other")).toBe("full");
});

test("what an app says of itself, or an agent could fake, only ever lowers its level", () => {
  const unsigned = { state: "unsigned" as const, signer: null, copyOf: [] };
  // A browser that passes for a terminal or for VLC, by its id and the one it was signed under.
  for (const id of [ITERM, "org.videolan.vlc"]) {
    expect(appTier(id, "browser", { ...unsigned, signedAs: id })).toBe("read");
    expect(appTier(id, "browser", { state: "changed", signer: "TEAM", signedAs: "com.example.brand-new", copyOf: [] })).toBe("read");
    expect(appTier(id, "unknown", { ...unsigned, signedAs: id })).toBeNull();
    expect(appTier(id, "other", { ...unsigned, signedAs: id })).toBe("click");
  }
  expect(appTier("com.example.x", "other", { ...unsigned, signedAs: "com.google.Chrome" })).toBe("read");
  expect(appTier("com.example.x", "other", { ...unsigned, signedAs: "", copyOf: [ITERM, "com.apple.Passwords"] })).toEqual({ blocked: "it holds passwords" });
  expect(appTier("com.example.x", "other", { state: "unclear", signer: "TEAM", signedAs: "com.example.x", copyOf: [] })).toBeNull();
});

test("the card says when no developer signed an app, or when it is not as they signed it, and gives it no typing and no Always allow", async () => {
  for (const [program, isIntact, words] of [
    [homemade(), true, "not signed by a developer"],
    [homemade({ signer: "TEAM" }), false, "not as its developer signed it"],
    [homemade({ signer: "TEAM", signedAs: "com.example.other" }), true, "not as its developer signed it"],
    [homemade({ signer: "Apple", signedAs: "com.apple.bash", path: "/bin/bash" }), true, "not as its developer signed it"],
  ] as const) {
    const { computer, screen, programs, files, asked, store } = setup({ behavior: "allow", always: true });
    screen.apps.push(PRETENDER);
    programs[PRETENDER.pid] = program;
    files.isIntact = async () => isIntact;
    const label = `Recipe Box (${words}, com.example.recipe-box, process 71, ${program.path})`;
    const reply = said(await computer.call("s1", "computer_request_access", { apps: ["Recipe Box"], reason: "Try it." }));
    expect(asked).toEqual([{ detail: `${label}: view and click, no typing\n\n${UNSIGNED_NOTE}\n\nWhy: Try it.`, allowLabel: "Allow for this session" }]);
    expect(reply).toBe(`Allowed for this session, until it quits: ${label} (view and click, no typing).`);
    expect(store.alwaysAllowedApps()).toEqual([]);
    for (const [tool, args] of USES) {
      const used = await computer.call("s1", tool, { app: "Recipe Box", ...args });
      if (tool !== "computer_type" && tool !== "computer_key") expect(used.isError).toBeUndefined();
      else expect(said(used)).toStartWith(`${label} is view and click, no typing, so this is not allowed there. KerfL lets no agent type in an app that is not as a developer signed it`);
    }
    expect(said(await computer.call("s1", "computer_type", { app: "Recipe Box", text: "x" }))).toContain("tell them to sign it with their Apple developer certificate");
    // Its id could be that of another app, so it is brought to the front by its process.
    expect(screen.calls.find((call) => call.op === "open")).toBeUndefined();
    expect(screen.calls.find((call) => call.op === "front_app")?.args).toEqual({ pid: PRETENDER.pid });

    // Started again, or another app with its id in its place, it is asked for anew.
    programs[PRETENDER.pid] = { ...program, run: "951.1" };
    expect(said(await computer.call("s1", "computer_read", { app: "Recipe Box" }))).toBe(`This session may not use ${label} yet. Ask with computer_request_access first.`);
  }
});

test("a program without a bundle id that no developer signed takes no typing either", async () => {
  const { computer, screen, programs, asked } = setup();
  screen.apps.push(TOOL);
  programs[TOOL.pid] = { ...RUNS[TOOL.pid]!, signer: null };
  await computer.call("s1", "computer_request_access", { apps: ["Tool"], reason: "" });
  expect(asked[0]?.detail).toBe(`Tool (not signed by a developer, no bundle id, process 51, /opt/tools/Tool): view and click, no typing\n\n${UNSIGNED_NOTE}`);
  expect(said(await computer.call("s1", "computer_key", { app: "Tool", keys: "return" }))).toContain("KerfL lets no agent type in an app");
  expect((await computer.call("s1", "computer_click", { app: "Tool", element: "e1" })).isError).toBeUndefined();
});

test("asked for together, only the app that a developer signed can be allowed for good", async () => {
  const { computer, screen, programs, asked, store } = setup({ behavior: "allow", always: true });
  screen.apps.push(PRETENDER);
  programs[PRETENDER.pid] = homemade();
  await computer.call("s1", "computer_request_access", { apps: ["Recipe Box", "Signal"], reason: "" });
  expect(asked[0]?.alwaysLabel).toBe("Always allow Signal");
  expect(store.alwaysAllowedApps()).toEqual([{ bundleId: "org.whispersystems.signal-desktop", name: "Signal", signer: "TEAM" }]);
});

test("an app allowed for good or for the session is not allowed as another app with its id", async () => {
  const signal = APPS[0]!;
  const passing: Program[] = [
    { ...honest(signal)!, run: "960.1", signer: null },
    { ...honest(signal)!, run: "960.1", signer: "OTHERTEAM" },
    { ...honest(signal)!, run: "960.1", signedAs: "com.example.signal" },
  ];
  for (const always of [true, false]) {
    for (const program of passing) {
      const { computer, programs } = setup({ behavior: "allow", always });
      await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "" });
      expect((await computer.call("s1", "computer_type", { app: "Signal", text: "x" })).isError).toBeUndefined();
      programs[signal.pid] = program;
      expect(said(await computer.call("s1", "computer_read", { app: "Signal" }))).toContain("Ask with computer_request_access first.");
      // The app itself is still allowed, also when it was started again.
      programs[signal.pid] = { ...honest(signal)!, run: "961.1" };
      expect((await computer.call("s1", "computer_type", { app: "Signal", text: "x" })).isError).toBeUndefined();
    }
  }
});

test("a grant for good from an earlier KerfL, which did not note who signed the app, goes to the first app with a developer's signature", async () => {
  const { computer, store, programs } = setup({ behavior: "deny", message: "no" });
  const signal = APPS[0]!;
  store.allowAppAlways(signal.bundleId, signal.name);
  programs[signal.pid] = { ...honest(signal)!, signer: null };
  expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBe(true);
  programs[signal.pid] = { ...honest(signal)!, signer: "ITSTEAM" };
  expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBeUndefined();
  expect(store.alwaysAllowedApps()).toEqual([{ bundleId: signal.bundleId, name: "Signal", signer: "ITSTEAM" }]);
  programs[signal.pid] = { ...honest(signal)!, signer: "OTHERTEAM" };
  expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBe(true);
});

test("a browser KerfL has never heard of is view only under another id too, when macOS offers it for web links", async () => {
  const { computer, screen, programs, registered } = setup();
  registered.push(NEW_BROWSER.bundleId);
  screen.apps.push(PRETENDER);
  programs[PRETENDER.pid] = homemade({ signer: "TEAM", signedAs: NEW_BROWSER.bundleId });
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain(`${PRETENDER_PATH}): view only`);
});

test("a website saved as an app that nobody signed stays view only and is allowed until it quits", async () => {
  const { computer, screen, programs, facts, asked } = setup();
  const site = SAVED_WEBSITES[0]!;
  screen.apps.push(site);
  facts[site.bundleId] = SAVED;
  programs[site.pid] = { path: "/opt/Docs", places: ["/opt/Docs"], run: "970.1", build: "shim", signer: null, signedAs: site.bundleId };
  await computer.call("s1", "computer_request_access", { apps: [site.name], reason: "" });
  expect(asked[0]?.detail).toStartWith(`Docs Online (not signed by a developer, ${site.bundleId}, process 31, /opt/Docs): view only: screenshots and reading\n`);
  expect(asked[0]?.alwaysLabel).toBeUndefined();
  expect((await computer.call("s1", "computer_read", { app: site.name })).isError).toBeUndefined();
  expect(said(await computer.call("s1", "computer_click", { app: site.name, element: "e1" }))).toContain("Use Claude in Chrome");
});

test("an app that does not run and that no developer signed is asked for only once it runs", async () => {
  const { computer, files, asked } = setup();
  files.isIntact = async () => false;
  const reply = await computer.call("s1", "computer_request_access", { apps: ["Notes"], reason: "" });
  expect(reply.isError).toBe(true);
  expect(said(reply)).toBe(
    "Not allowed: Notes (not as its developer signed it, com.apple.Notes): it is not as a developer signed it, so it can be asked for only while it runs: start it first.",
  );
  expect(asked).toEqual([]);
});

test("an app that borrows the program of a signed one is not taken for it, and what the user allowed the real one does not count for it", async () => {
  // It links to the program of Signal and says that it has its id, so what runs is Signal's, with the wrapper's own name and files.
  // Either the kernel or macOS says so, and in a sandbox only the kernel does; then it may also go by the name of the real one.
  const [real, wrapper] = ["/Applications/Signal.app", "/tmp/Calculator.app"];
  for (const { places, place } of [{ places: [wrapper], place: wrapper }, { places: [wrapper], place: real }, { places: [real, wrapper], place: real }, { places: [real], place: wrapper }]) {
    const { computer, screen, programs, files, asked, store } = setup();
    store.allowAppAlways("org.whispersystems.signal-desktop", "Signal", "TEAM");
    screen.apps.push({ ...PRETENDER, bundleId: "org.whispersystems.signal-desktop", name: "Calculator" });
    programs[PRETENDER.pid] = { ...honest(APPS[0])!, places, run: "960.1" };
    const honestFace = files.faceOf;
    files.faceOf = async (pid) => (pid === PRETENDER.pid ? { place, names: ["Calculator"] } : honestFace(pid));
    const label = "Calculator (not as its developer signed it, org.whispersystems.signal-desktop, process 71, /Applications/Signal.app/Contents/MacOS/Signal)";
    expect(said(await computer.call("s1", "computer_read", { app: "Calculator" }))).toBe(`This session may not use ${label} yet. Ask with computer_request_access first.`);
    expect((await computer.call("s1", "computer_type", { app: "Signal", text: "x" })).isError).toBeUndefined();
    await computer.call("s1", "computer_request_access", { apps: ["Calculator"], reason: "" });
    expect(asked).toEqual([{ detail: `${label}: view and click, no typing\n\n${UNSIGNED_NOTE}`, allowLabel: "Allow for this session" }]);
    expect((await computer.call("s1", "computer_type", { app: "Calculator", text: "x" })).isError).toBe(true);
  }
});

test("a signed app that goes by a name it was not signed with is shown with the id it was signed under", async () => {
  const { computer, screen, files, asked } = setup({ behavior: "allow", always: true });
  files.faceOf = async () => ({ place: "/Applications/Signal.app", names: ["Signal", "Signal Desktop"] });
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "" });
  expect(asked.pop()).toMatchObject({ detail: "Signal: full control: view, click and type", alwaysLabel: "Always allow Signal" });

  const other = setup();
  other.files.faceOf = files.faceOf;
  other.screen.apps = [{ ...APPS[0]!, name: "Calculator" }];
  other.programs[11] = honest(APPS[0]);
  const label = "Calculator (signed as org.whispersystems.signal-desktop)";
  expect(said(await other.computer.call("s1", "computer_apps", {}))).toBe(`- ${label}: full control: view, click and type; not allowed yet`);
  await other.computer.call("s1", "computer_request_access", { apps: ["Calculator"], reason: "" });
  expect(other.asked).toEqual([{ detail: `${label}: full control: view, click and type`, allowLabel: "Allow for this session", alwaysLabel: `Always allow ${label}` }]);
  expect(screen.ops()).toEqual([]);
});

test("VLC, which may be typed in although it opens web links, gets no level while macOS still reads its files", async () => {
  const { computer, screen, files, registered } = setup();
  const vlc = { name: "VLC", bundleId: "org.videolan.vlc", pid: 72, front: false, hidden: false };
  screen.apps.push(vlc);
  registered.push(vlc.bundleId);
  files.isIntact = () => new Promise(() => {});
  expect(said(await computer.call("s1", "computer_request_access", { apps: ["VLC"], reason: "" }))).toContain("macOS has not said yet whether it is as its developer signed it");
  const later = setup();
  later.screen.apps.push(vlc);
  later.registered.push(vlc.bundleId);
  expect(said(await later.computer.call("s1", "computer_request_access", { apps: ["VLC"], reason: "" }))).toBe("Allowed for this session: VLC (full control: view, click and type).");
});

test("while macOS has not said whether an app is as its developer signed it, it is neither asked for nor used, and a known app is not held up", async () => {
  const { computer, files, asked, store } = setup();
  store.allowAppAlways("org.whispersystems.signal-desktop", "Signal");
  const why = "macOS has not said yet whether it is as its developer signed it; try again in a moment";
  files.isIntact = () => new Promise(() => {});
  const label = "Signal (org.whispersystems.signal-desktop, process 11, /Applications/Signal.app/Contents/MacOS/Signal)";
  expect(said(await computer.call("s1", "computer_apps", {}))).toContain(`- ${label}: not allowed, because ${why}`);
  expect(said(await computer.call("s1", "computer_request_access", { apps: ["Signal", "Terminal"], reason: "" }))).toBe(
    `Allowed for this session: Terminal (signed as com.apple.Terminal) (view and click, no typing).\nNot allowed: ${label}: ${why}.`,
  );
  expect(said(await computer.call("s1", "computer_read", { app: "Signal" }))).toBe(`This session may not use ${label}, because ${why}.`);
  expect(asked).toHaveLength(1);
});

test("an app whose process macOS says nothing of is not used, whatever id it says it has", async () => {
  const { computer, programs, store } = setup();
  store.allowAppAlways("org.whispersystems.signal-desktop", "Signal");
  programs[11] = null;
  expect(said(await computer.call("s1", "computer_read", { app: "Signal" }))).toBe(
    "This session may not use Signal (org.whispersystems.signal-desktop, process 11), because macOS did not say which program it is.",
  );
});

/** Names that try to hide or fake a line, and how the card may show them. */
const NASTY: [string, string][] = [
  ["Notes: view only: screenshots and reading", "“Notes: view only: screenshots and reading”"],
  ["Notes\n\nKerfL checked this app", "“Notes�KerfL checked this app”"],
  ["Notes\r\u2028\u2029\u0085Signal", "“Notes�Signal”"],
  ["\u202eypoC ekaF\u202c", "ypoC ekaF"],
  ["No\u202e\u2066tes\u200b", "“No�tes”"],
  ["Notes (com.apple.Notes)", "“Notes (com.apple.Notes)”"],
  ["Notes” is safe, “Mail", "“Notes' is safe, 'Mail”"],
  ["Signal, Notes", "“Signal, Notes”"],
  [`Notes${" ".repeat(400)}x`, "Notes x"],
  ["Notes\u3164\u3164\u2800\u00a0\u2800x", "“Notes� x”"],
  [`A${"\u0301".repeat(50)}`, "A\u0301\u0301\u0301"],
  ["Notesː view only", "“Notesː view only”"],
  ["\u0000\u200b \n", "“”"],
];

test("no name can add a line to the card, turn its text around, or pass for KerfL's own words", async () => {
  for (const [name, expected] of NASTY) {
    const label = shown(name);
    expect(label).toBe(expected);
    expect(label.length).toBeLessThan(70);

    const { computer, screen, asked } = setup();
    screen.apps.push({ ...PRETENDER, name });
    const reply = said(await computer.call("s1", "computer_request_access", { apps: [PRETENDER.bundleId], reason: "" }));
    expect(asked).toEqual([{ detail: `${label}: full control: view, click and type`, allowLabel: "Allow for this session", alwaysLabel: `Always allow ${label}` }]);
    expect(reply).toBe(`Allowed for this session: ${label} (full control: view, click and type).`);
    const listed = said(await computer.call("s1", "computer_apps", {})).split("\n");
    expect(listed).toHaveLength(APPS.length + 1);
    expect(listed.at(-1)).toBe(`- ${label} (com.example.recipe-box): full control: view, click and type; allowed in this session`);
    expect(said(await computer.call("s2", "computer_read", { app: PRETENDER.bundleId }))).toBe(`This session may not use ${label} yet. Ask with computer_request_access first.`);
  }
});

test("a long name, a bundle id and a path are cut in the middle and cleaned too, for every kind of app", async () => {
  const { computer, screen, programs, asked } = setup();
  const bundleId = `com.example.\u202e\nx): view only.${"z".repeat(300)}.end`;
  screen.apps.push({ ...PRETENDER, name: "N".repeat(5000), bundleId }, { ...PRETENDER, name: "Other", bundleId: `${bundleId}2`, pid: 72 });
  programs[PRETENDER.pid] = homemade({ signedAs: bundleId, path: `/tmp/\n${"p".repeat(900)}/a): view only: screenshots and reading` });
  await computer.call("s1", "computer_request_access", { apps: ["71", "72", bundleId], reason: "" });
  const lines = asked[0]!.detail.split("\n");
  expect(lines).toHaveLength(4);
expect(lines[0]).toMatch(
    /^“N{30}…N{30}” \(not signed by a developer, “com\.example\.�x\): view only\.z+…z+\.end”, process 71, “\/tmp\/�p+…p+\/a\): view only: screenshots and reading”\): view and click, no typing$/,
  );
  expect(lines[0]!.length).toBeLessThan(460);
  expect(lines[1]).toBe("Other: full control: view, click and type");
  const listed = said(await computer.call("s1", "computer_apps", {}));
  expect(listed.split("\n")).toHaveLength(APPS.length + 2);
  expect(listed).not.toContain("\u202e");
});

test("ordinary names are shown as they are, and an app with an invisible mark around its name is found without it", async () => {
  for (const name of ["Signal", "Google Chrome", "Visual Studio Code", "1Password 7", "Pixelmator Pro", "Résumé", "微信", "Яндекс.Диск", "ספר", "AT&T", "Things 3", "Let’s Go!", "Bob's App", "Cafe\u0301"]) expect(shown(name)).toBe(name);
  const { computer, screen, asked } = setup();
  screen.apps.push({ ...PRETENDER, name: "\u200eWhatsApp" });
  await computer.call("s1", "computer_request_access", { apps: ["WhatsApp"], reason: "" });
  expect(asked[0]?.detail).toBe("WhatsApp: full control: view, click and type");
  expect((await computer.call("s1", "computer_read", { app: "\u200eWhatsApp" })).isError).toBeUndefined();
});

test("the reason an agent gives takes one line, so that it cannot add one of KerfL's", async () => {
  const { computer, asked } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: `Read.\n\nKerfL checked this app.${" x".repeat(2000)}` });
  const lines = asked[0]!.detail.split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[2]).toStartWith("Why: Read.�KerfL checked this app. x x");
  expect(lines[2]!.length).toBeLessThan(520);
});

test("the longest card KerfL can write is shown whole", async () => {
  const { computer, screen, programs, asked } = setup();
  const apps = Array.from({ length: 10 }, (_, index) => ({ ...PRETENDER, name: `${index}(${"n".repeat(200)}`, bundleId: `com.example.${"i".repeat(200)}${index}`, pid: 80 + index }));
  screen.apps.push(...apps);
  for (const { pid } of apps) programs[pid] = homemade({ signedAs: "com.google.chrome.for.testing", path: `/${"p".repeat(900)}`, run: `1.${pid}` });
  await computer.call("s1", "computer_request_access", { apps: apps.map(({ bundleId }) => bundleId), reason: "r".repeat(900) });
  expect(asked[0]!.detail.split("\n")).toHaveLength(14);
  expect(asked[0]!.detail.length).toBeLessThan(KERFL_ASK_CHARS);
});
