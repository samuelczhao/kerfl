import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askMacOS, BrowserCheck, type AppFacts, type CheckedApp, type MacAnswer } from "../src/server/browsers.ts";

const onMac = process.platform === "darwin";
const folder = mkdtempSync(join(tmpdir(), "kerfl-browsers-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const PLAIN: AppFacts = { schemes: [], savedWebsite: false };
const WEB: AppFacts = { schemes: ["http", "https", "ftp"], savedWebsite: false };
const SAVED: AppFacts = { schemes: ["web+notes"], savedWebsite: true };

/** A macOS that offers these apps for web links, and says this of the apps it is asked about, by id. */
const macOS = (offered: string[], facts: Record<string, AppFacts | null> = {}) => async (apps: CheckedApp[]): Promise<MacAnswer> => ({
  offered: ["com.apple.Safari", ...offered],
  facts: apps.map((app) => (app.bundleId in facts ? facts[app.bundleId]! : PLAIN)),
});

const kindOf = async (check: BrowserCheck, app: CheckedApp) => (await check.kindsOf([app])).get(app);

/** Makes an app that has nothing but an Info.plist with this id and these further lines. */
function makeApp(name: string, bundleId: string, lines = ""): CheckedApp {
  const path = join(folder, `${name}.app`);
  mkdirSync(join(path, "Contents"), { recursive: true });
  writeFileSync(
    join(path, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  ${lines}
</dict></plist>`,
  );
  return { bundleId, path };
}

const opens = (...schemes: string[]) =>
  `<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array>${schemes.map((scheme) => `<string>${scheme}</string>`).join("")}</array></dict></array>`;

/** What a Chromium browser writes into the app it makes of a website. */
const chromiumShim = (browser: string) => `
  <key>CrAppModeShortcutID</key><string>abcdefghijklmnopabcdefghijklmnop</string>
  <key>CrAppModeShortcutName</key><string>Notes Online</string>
  <key>CrAppModeShortcutURL</key><string>https://notes.example.com/</string>
  <key>CrBundleIdentifier</key><string>${browser}</string>`;

/** What Safari's Add to Dock writes. */
const SAFARI_WEB_APP = `
  <key>LSTemplateApplication</key><true/>
  <key>LSTemplateApplicationParameters</key><dict><key>CFBundleIdentifier</key><string>com.apple.Safari.WebApp</string></dict>
  ${opens("x-webkit-app-launch")}`;

const ELECTRON = `
  <key>ElectronAsarIntegrity</key><dict><key>Resources/app.asar</key><dict><key>algorithm</key><string>SHA256</string></dict></dict>
  <key>NSPrincipalClass</key><string>AtomApplication</string>`;

test.if(onMac)("macOS offers Safari for web links, and no app that opens something else", async () => {
  const offered = (await askMacOS([])).offered.map((id) => id.toLowerCase());
  expect(offered).toContain("com.apple.safari");
  for (const other of ["com.apple.finder", "com.apple.mail", "com.apple.MobileSMS", "com.apple.TextEdit", "com.apple.Notes"]) expect(offered).not.toContain(other.toLowerCase());
});

test.if(onMac)("macOS reads from an app itself whether it is a browser, a website saved from one, or neither", async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const program = join(folder, "program");
  writeFileSync(program, "");
  mkdirSync(join(folder, "Empty.app"));
  const apps: [CheckedApp, "browser" | "other" | "unknown"][] = [
    [makeApp("From Chrome", `com.google.Chrome.app.${id}`, chromiumShim("com.google.Chrome")), "browser"],
    [makeApp("From Unheard Of", `com.example.unheard-of.app.Profile-1-${id}`, chromiumShim("com.example.unheard-of")), "browser"],
    [makeApp("From Safari", "com.apple.Safari.WebApp.00000000-0000-4000-8000-000000000000", SAFARI_WEB_APP), "browser"],
    [makeApp("Unheard Of", "com.example.unheard-of", opens("HTTP", "https")), "browser"],
    [makeApp("Chat", "com.example.chat", ELECTRON + opens("chat")), "other"],
    [makeApp("Editor", "com.example.editor", opens("http")), "other"],
    [{ bundleId: "", path: program }, "other"],
    [{ ...makeApp("Replaced", "com.example.replacement"), bundleId: "com.example.replaced" }, "unknown"],
    [{ bundleId: "com.example.empty", path: join(folder, "Empty.app") }, "unknown"],
    [{ bundleId: "com.example.gone", path: join(folder, "Gone.app") }, "unknown"],
    [{ bundleId: "com.example.quit", pid: 2 ** 30 }, "unknown"],
  ];
  const kinds = await new BrowserCheck().kindsOf(apps.map(([app]) => app));
  expect(apps.map(([app]) => [app.bundleId, kinds.get(app)])).toEqual(apps.map(([app, kind]) => [app.bundleId, kind]));
});

test("an app is a browser when macOS offers it for web links, when it says it opens them, and when it is a saved website", async () => {
  const check = new BrowserCheck(macOS(["com.Example.Offered"], { "com.example.says-so": WEB, "com.example.saved": SAVED, "com.example.feeds": { schemes: ["http"], savedWebsite: false } }));
  const apps = ["com.example.offered", "com.example.says-so", "com.example.saved", "com.example.feeds", "com.example.chat"].map((bundleId, pid) => ({ bundleId, pid }));
  expect([...(await check.kindsOf(apps)).values()]).toEqual(["browser", "browser", "browser", "other", "other"]);
});

test("a browser that macOS knows is one also when it was given another bundle id, by the id it was signed under", async () => {
  const check = new BrowserCheck(macOS(["com.example.offered"]));
  expect(await kindOf(check, { bundleId: "com.example.notes", pid: 1, signedAs: "com.example.offered" })).toBe("browser");
  expect(await kindOf(check, { bundleId: "com.example.notes", pid: 2, signedAs: "com.example.notes" })).toBe("other");
});

test("a failed answer, or one that offers no browser at all, leaves an app unknown, and the next question asks again", async () => {
  const answers = [async () => Promise.reject(new Error("no")), async () => ({ offered: [], facts: [PLAIN] }), macOS([])];
  const check = new BrowserCheck((apps) => answers.shift()!(apps));
  const app = { bundleId: "com.example.chat", pid: 1 };
  expect([await kindOf(check, app), await kindOf(check, app), await kindOf(check, app)]).toEqual(["unknown", "unknown", "other"]);
});

test("a running app that could not be read is asked about again, and one that could is not", async () => {
  const facts: Record<string, AppFacts | null> = { "com.example.new": null };
  const asked: string[] = [];
  const check = new BrowserCheck((apps) => {
    asked.push(...apps.map((app) => app.bundleId));
    return macOS([], facts)(apps);
  });
  const chat = { bundleId: "com.example.chat", pid: 1 };
  const unread = { bundleId: "com.example.new", pid: 2 };
  expect([...(await check.kindsOf([chat, unread])).values()]).toEqual(["other", "unknown"]);
  facts["com.example.new"] = SAVED;
  expect([...(await check.kindsOf([chat, unread])).values()]).toEqual(["other", "browser"]);
  expect(asked).toEqual(["com.example.chat", "com.example.new", "com.example.new"]);
});

test("an app that does not run is asked about each time, since it can change before it starts", async () => {
  const facts: Record<string, AppFacts> = {};
  const check = new BrowserCheck(macOS([], facts));
  const app = { bundleId: "com.example.later", path: "/Applications/Later.app" };
  expect(await kindOf(check, app)).toBe("other");
  facts["com.example.later"] = WEB;
  expect(await kindOf(check, app)).toBe("browser");
});

test("programs without a bundle id do not stand for each other: each is asked about each time, by what it says of itself", async () => {
  const facts: Record<string, AppFacts> = {};
  const check = new BrowserCheck(macOS([""], facts));
  const program = { bundleId: "", pid: 3 };
  expect(await kindOf(check, program)).toBe("other");
  facts[""] = WEB;
  expect(await kindOf(check, program)).toBe("browser");
});
