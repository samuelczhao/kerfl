/**
 * Compiles KerfL Screen and a small app, and opens and quits that app while the helper runs. Both have ids of their own
 * and live in the temp folder, so KerfL Screen's macOS permissions are not touched. The helper is only ever told to do what
 * needs no permission, so nothing pops up and it gets no row in the privacy lists of whoever runs the tests. Reading an app's
 * text needs one, so a stand-in answers that. Should macOS list the helper all the same, its name says that it is a test's.
 *
 * The app has no window and opens behind the others, so only its Dock icon shows for a moment. The same program is also
 * started from outside an app, as a program without a bundle id. None of them is signed by a developer. The test of the front app
 * takes the front from the app in use, so it runs only when asked: `KERFL_FRONT_TEST=1 bun test test/screen-helper.test.ts`.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Computer, ScreenHelper, type ScreenPort } from "../src/server/computer.ts";
import { Store } from "../src/server/store.ts";

const mac = join(import.meta.dir, "../mac");
const folder = mkdtempSync(join(tmpdir(), "kerfl-screen-helper-"));
const helperApp = join(folder, "KerfL Screen Test.app");
const helperProgram = join(helperApp, "Contents", "MacOS", "kerfl-screen");
/** The apps' names have the test run's number in front, since an app is also looked up by name and two checkouts may test at once. */
const laterName = `${process.pid} Opened Later`;
const laterApp = join(folder, `${laterName}.app`);
const laterId = `app.kerfl.test.later-${process.pid}`;
const webName = `${process.pid} Unlisted Browser`;
const webApp = join(folder, `${webName}.app`);
const webId = `app.kerfl.test.browser-${process.pid}`;
const savedName = `${process.pid} Saved Website`;
const savedApp = join(folder, `${savedName}.app`);
const savedId = `app.kerfl.test.browser-${process.pid}.app.abcdefghijklmnopabcdefghijklmnop`;
/** Two programs without a bundle id: the same binary under two names, outside any app. */
const toolName = `Bare Tool ${process.pid}`;
const gameName = `Bare Game ${process.pid}`;
const bareTool = join(folder, toolName);
const bareGame = join(folder, gameName);
const onMac = process.platform === "darwin" && Bun.which("swiftc") !== null;

const LATER_SOURCE = `
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.regular)
DispatchQueue.main.asyncAfter(deadline: .now() + 60) { exit(0) }
app.run()
`;

const LATER_INFO = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>${laterName}</string>
  <key>CFBundleIdentifier</key><string>${laterId}</string>
  <key>CFBundleExecutable</key><string>later</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`;

/** The same app under another name, which says it opens web links. macOS does not offer it for them, as it is in the temp folder. */
const WEB_INFO = LATER_INFO.replace(laterName, webName)
  .replace(laterId, webId)
  .replace("</dict></plist>", "<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>http</string><string>https</string></array></dict></array></dict></plist>");

/** And once more as a Chromium browser that KerfL does not know writes it for a website the user saved as an app. */
const SAVED_INFO = LATER_INFO.replace(laterName, savedName)
  .replace(laterId, savedId)
  .replace("</dict></plist>", `<key>CrAppModeShortcutID</key><string>abcdefghijklmnopabcdefghijklmnop</string><key>CrBundleIdentifier</key><string>${webId}</string></dict></plist>`);

async function run(...command: string[]): Promise<void> {
  const proc = Bun.spawn(command, { stdout: "ignore", stderr: "pipe" });
  const problem = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) throw new Error(`${command[0]}: ${problem}`);
}

async function buildApp(app: string, info: string, sources: string[], program: string): Promise<void> {
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), info);
  const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`;
  await run("swiftc", "-Onone", "-swift-version", "5", "-target", target, "-o", program, ...sources);
  await run("codesign", "--force", "--sign", "-", app);
}

/** What the helper does without a permission: it neither looks into an app nor acts in one. macOS lists an app that tries. */
const NEEDS_NO_PERMISSION = new Set(["apps", "installed", "open", "front"]);

/** The real helper, except that reading an app's text, which needs a permission, only says which process it was for. */
class HelperWithoutPermissions implements ScreenPort {
  readonly helper = new ScreenHelper(() => helperProgram, async () => true);
  async call(op: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    if (op === "read") return { text: `text of process ${args.pid}`, elements: 1, truncated: false };
    if (!NEEDS_NO_PERMISSION.has(op)) throw new Error(`This test must not have the helper do "${op}": macOS would list it under its privacy settings, or ask the user.`);
    return this.helper.call(op, args, timeoutMs);
  }
  stop(): void {
    this.helper.stop();
  }
}

const screen = new HelperWithoutPermissions();
const computer = new Computer(screen, new Store(":memory:"), async () => ({ behavior: "allow" }), () => "full", { failed: async () => "A permission is missing." });

async function use(tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const reply = await computer.call("s1", tool, args);
  return reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

async function until<T>(what: string, look: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Waited too long until ${what}.`);
    await Bun.sleep(50);
  }
}

async function pidOf(bundleId: string): Promise<number | undefined> {
  const { apps } = await screen.call("apps");
  return apps.find((app: { bundleId: string }) => app.bundleId === bundleId)?.pid;
}

const laterPid = () => pidOf(laterId);

/**
 * The line `computer_apps` has for a running app, once macOS has said what kind of app it is. macOS tells KerfL Screen of an
 * app that has just opened a moment before it tells the program KerfL asks for its kind, and its level is not known until then.
 */
function lineOf(mark: string): Promise<string> {
  return until("macOS says what kind of app it is", async () => {
    const line = (await use("computer_apps")).split("\n").find((candidate) => candidate.includes(mark));
    return line?.includes("level not known yet") ? null : line;
  });
}

/** How KerfL names one of the apps here, which are signed without a certificate. */
const appLabel = (name: string, id: string, pid: number) => `${name} (not signed by a developer, ${id}, process ${pid}, `;

/** Has the user allow an app. On a busy Mac macOS sometimes gives no answer about it at first, and KerfL then says to ask again. */
const allow = (app: string) => until(`${app} is allowed`, async () => (await use("computer_request_access", { apps: [app], reason: "x" })).startsWith("Allowed"));

beforeAll(async () => {
  if (!onMac) return;
  const laterSource = join(folder, "later.swift");
  writeFileSync(laterSource, LATER_SOURCE);
  const helperInfo = readFileSync(join(mac, "ScreenInfo.plist"), "utf8").replace("app.kerfl.screen", "app.kerfl.screen.test").replaceAll("KerfL Screen", "KerfL Test Helper (safe to remove)");
  await Promise.all([
    buildApp(helperApp, helperInfo, [join(mac, "screen-helper.swift"), join(mac, "screen-tree.swift")], helperProgram),
    buildApp(laterApp, LATER_INFO, [laterSource], join(laterApp, "Contents", "MacOS", "later")),
  ]);
  for (const [app, info] of [[webApp, WEB_INFO], [savedApp, SAVED_INFO]] as const) {
    cpSync(laterApp, app, { recursive: true });
    writeFileSync(join(app, "Contents", "Info.plist"), info);
    await run("codesign", "--force", "--sign", "-", app);
  }
  for (const program of [bareTool, bareGame]) copyFileSync(join(laterApp, "Contents", "MacOS", "later"), program);
}, 120_000);

afterEach(() => {
  if (onMac) for (const app of [laterApp, webApp, savedApp]) Bun.spawnSync(["pkill", "-f", join(app, "Contents", "MacOS", "later")]);
});

afterAll(() => {
  screen.stop();
  rmSync(folder, { recursive: true, force: true });
});

test.if(onMac)("an app opened after the helper started is listed and can be read, until it quits, and again when it is reopened", async () => {
  expect(await use("computer_apps")).not.toContain(laterId);

  await run("open", "-g", laterApp);
  const first = await until("the opened app is listed", laterPid);
  expect(await lineOf(laterId)).toContain(`${appLabel(laterName, laterId, first)}${join(realpathSync(folder), `${laterName}.app`, "Contents", "MacOS", "later")}): view and click, no typing; not allowed yet`);
  await allow(laterName);
  expect(await use("computer_read", { app: laterName })).toContain(`text of process ${first}`);

  process.kill(first);
  await until("the app that quit is gone", async () => !(await laterPid()));
  expect(await use("computer_read", { app: laterName })).toContain("is not running");

  await run("open", "-g", laterApp);
  const second = await until("the reopened app is listed", laterPid);
  expect(second).not.toBe(first);
  expect(await use("computer_read", { app: laterId })).toContain(`may not use ${appLabel(laterName, laterId, second)}`);
  await allow(laterId);
  expect(await use("computer_read", { app: laterId })).toContain(`text of process ${second}`);
}, 40_000);

test.if(onMac)("of two running programs without a bundle id only the one that was allowed can be used, until it is started anew", async () => {
  const started: Bun.Subprocess[] = [];
  const start = async (program: string) => {
    const proc = Bun.spawn([program], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    started.push(proc);
    await lineOf(`process ${proc.pid},`);
    return proc;
  };
  const label = (name: string, pid: number) => `${name} (not signed by a developer, no bundle id, process ${pid}, ${join(realpathSync(folder), name)})`;
  try {
    const [tool, game] = [await start(bareTool), await start(bareGame)];
    expect(await use("computer_request_access", { apps: [toolName], reason: "x" })).toContain(`until it quits: ${label(toolName, tool.pid)} (view and click, no typing`);
    expect(await use("computer_read", { app: toolName })).toContain(`text of process ${tool.pid}`);
    expect(await use("computer_read", { app: gameName })).toBe(`This session may not use ${label(gameName, game.pid)} yet. Ask with computer_request_access first.`);
    const listed = await use("computer_apps");
    expect(listed).toContain(`${label(toolName, tool.pid)}: view and click, no typing; allowed in this session`);
    expect(listed).toContain(`${label(gameName, game.pid)}: view and click, no typing; not allowed yet`);

    tool.kill("SIGKILL");
    await until("the program that quit is gone", async () => !(await screen.call("apps")).apps.some((app: { pid: number }) => app.pid === tool.pid));
    const again = await start(bareTool);
    expect(await use("computer_read", { app: toolName })).toBe(`This session may not use ${label(toolName, again.pid)} yet. Ask with computer_request_access first.`);
  } finally {
    for (const proc of started) proc.kill("SIGKILL");
  }
}, 40_000);

test.if(onMac)("a program that was signed as KerfL's own window is never allowed, though it runs under another name and without a bundle id", async () => {
  const window = join(folder, `Harmless ${process.pid}`);
  copyFileSync(bareTool, window);
  await run("codesign", "--force", "--sign", "-", "--identifier", "app.kerfl.KerfL", window);
  const proc = Bun.spawn([window], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try {
    await until("the program is listed", async () => (await screen.call("apps")).apps.some((app: { pid: number }) => app.pid === proc.pid));
    expect(await use("computer_request_access", { apps: [String(proc.pid)], reason: "x" })).toEndWith("): never allowed, because it is KerfL itself, where you approve what agents do.");
    expect(await use("computer_read", { app: String(proc.pid) })).toContain("is never allowed");
  } finally {
    proc.kill("SIGKILL");
  }
}, 40_000);

test.if(onMac)("a running app that says it opens web links, or that it is a website saved as an app, is view only", async () => {
  for (const [name, app, id] of [[webName, webApp, webId], [savedName, savedApp, savedId]] as const) {
    await run("open", "-g", app);
    const label = appLabel(name, id, await until("the app is listed", () => pidOf(id)));
    expect(await lineOf(id)).toMatch(new RegExp(`${RegExp.escape(label)}[^)]*\\): view only`));
    await allow(name);
    expect(await use("computer_type", { app: name, text: "x" })).toMatch(new RegExp(`${RegExp.escape(label)}[^)]*\\) is view only`));
    expect(await use("computer_read", { app: name })).toContain("text of process");
  }
}, 40_000);

test.if(onMac && process.env.KERFL_FRONT_TEST === "1")("an app is listed, in front and can be read as soon as it is opened, until it quits", async () => {
  expect(await use("computer_apps")).not.toContain(laterId);
  // macOS does not find an app in the temp folder by its id, so this names it by its path from /Applications.
  const { pid } = await screen.call("open", { app: join("..", laterApp) });
  const listed = await use("computer_apps");
  const front = await screen.call("front");
  expect(listed.split("\n").filter((line) => line.endsWith("; in front"))).toEqual([expect.stringContaining(laterId)]);
  expect(front).toEqual({ pid });
  await allow(laterId);
  expect(await use("computer_read", { app: laterId })).toContain(`text of process ${pid}`);

  process.kill(pid);
  await until("another app is in front", async () => (await screen.call("front")).pid !== pid);
}, 40_000);
