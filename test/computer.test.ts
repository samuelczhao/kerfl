import { expect, test } from "bun:test";
import { WebLinkApps } from "../src/server/browsers.ts";
import { appTier, Computer, ComputerError, matchApp, screenPoint, type ScreenPort } from "../src/server/computer.ts";
import type { ApprovalAnswer, KerflAsk } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";
import type { Access } from "../src/server/types.ts";

const APPS = [
  { name: "Signal", bundleId: "org.whispersystems.signal-desktop", pid: 11, front: false, hidden: false },
  { name: "Terminal", bundleId: "com.apple.Terminal", pid: 12, front: false, hidden: false },
  { name: "Google Chrome", bundleId: "com.google.Chrome", pid: 13, front: true, hidden: false },
  { name: "KerfL", bundleId: "app.kerfl.KerfL", pid: 14, front: false, hidden: false },
];

const NEW_BROWSER = { name: "Brand New", bundleId: "com.example.brand-new", pid: 15, front: false, hidden: false };

class FakeScreen implements ScreenPort {
  calls: { op: string; args: Record<string, unknown> }[] = [];
  failWith: string | null = null;
  staysBehind = false;
  apps = [...APPS];
  stopped = 0;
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
  stop(): void {
    this.stopped++;
  }
  ops(): string[] {
    return this.calls.map((call) => call.op).filter((op) => op !== "apps");
  }
}

function setup(answer: ApprovalAnswer = { behavior: "allow" }, access: Access = "full") {
  const screen = new FakeScreen();
  const store = new Store(":memory:");
  const asked: KerflAsk[] = [];
  /** What macOS has registered for web links; a test changes it, or empties it for a macOS that does not answer. */
  const registered = ["com.apple.Safari"];
  let lookups = 0;
  const webLinkApps = new WebLinkApps(async () => {
    lookups++;
    return [...registered];
  });
  const computer = new Computer(
    screen,
    store,
    async (_sessionId, _tool, ask) => {
      asked.push(ask);
      return answer;
    },
    () => access,
    webLinkApps,
  );
  return { screen, store, asked, computer, registered, lookups: () => lookups };
}

const said = (reply: { content: { type: string; text?: string }[] }) => reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

test("apps are view only, click only, full control or never allowed by kind", () => {
  expect(appTier("com.google.Chrome", false)).toBe("read");
  expect(appTier("com.apple.systempreferences", false)).toBe("read");
  expect(appTier("com.apple.Terminal", false)).toBe("click");
  expect(appTier("com.jetbrains.intellij", false)).toBe("click");
  expect(appTier("org.whispersystems.signal-desktop", false)).toBe("full");
  expect(appTier("app.kerfl.KerfL", false)).toEqual({ blocked: expect.stringContaining("KerfL") });
  expect(appTier("com.1password.1password", false)).toEqual({ blocked: "it holds passwords" });
});

test("an app KerfL does not know is view only when it is registered for web links, and one it knows keeps its level", () => {
  expect(appTier("com.example.brand-new", true)).toBe("read");
  expect(appTier("com.googlecode.iterm2", true)).toBe("click");
  expect(appTier("org.videolan.vlc", true)).toBe("full");
  expect(appTier("com.1password.1password", true)).toEqual({ blocked: "it holds passwords" });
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

test("while macOS does not say which apps are browsers, an unknown app can be looked at but not clicked, typed in or asked for", async () => {
  const { computer, screen, asked, store, registered } = setup();
  store.allowAppAlways("org.whispersystems.signal-desktop", "Signal");
  registered.length = 0;
  expect(said(await computer.call("s1", "computer_click", { app: "Signal", element: "e1" }))).toContain("could not ask macOS which apps are web browsers");
  expect((await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "" })).isError).toBe(true);
  expect(asked).toHaveLength(0);
  expect(screen.ops()).toEqual([]);
  expect((await computer.call("s1", "computer_read", { app: "Signal" })).isError).toBeUndefined();
  registered.push("com.apple.Safari");
  expect((await computer.call("s1", "computer_click", { app: "Signal", element: "e1" })).isError).toBeUndefined();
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

test("a missing macOS permission asks macOS once and tells the agent where the switch is", async () => {
  const { computer, screen } = setup();
  await computer.call("s1", "computer_request_access", { apps: ["Signal"], reason: "x" });
  screen.failWith = "screen_missing";
  const first = await computer.call("s1", "computer_screenshot", { app: "Signal" });
  expect(said(first)).toContain("Screen & System Audio Recording");
  await computer.call("s1", "computer_screenshot", { app: "Signal" });
  expect(screen.ops().filter((op) => op === "request_permissions")).toHaveLength(1);
  expect(screen.stopped).toBe(2);
});
