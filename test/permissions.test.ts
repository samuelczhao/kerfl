/**
 * What KerfL does when macOS does not let KerfL Screen do something. Nothing here reaches the real macOS: `tccutil` changes the
 * privacy settings of whoever runs the tests, and asking for a permission opens a window on their screen. So KerfL Screen,
 * `tccutil`, `open` and `lsregister` are all stand-ins.
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenHelper } from "../src/server/computer.ts";
import { Engine } from "../src/server/engine.ts";
import { morningReport } from "../src/server/morning-report.ts";
import { type Answer, CHECK_EVERY_MS, isPermissionNote, listName, MacPrivacy, type Permission, Permissions, permissionViews, type PrivacyPort, WATCH_MS } from "../src/server/permissions.ts";
import { Store } from "../src/server/store.ts";
import type { TurnRequest } from "../src/server/types.ts";

const folder = mkdtempSync(join(tmpdir(), "kerfl-permissions-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const LIST = "“Screen & System Audio Recording”";
const SWITCH = `System Settings then opens at ${LIST}: switch on KerfL Screen there.`;

/** A macOS whose answers and records a test sets, and a clock that stands still. */
function setup(store = new Store(":memory:")) {
  const mac = {
    answer: "unknown" as Answer,
    /** The apps with a yes on record, by bundle id; null for a macOS that cannot say. */
    yes: [] as string[] | null,
    /** Those whose switch is off. */
    off: [] as string[],
    letsForget: true,
    done: [] as string[],
  };
  const privacy: PrivacyPort = {
    check: async () => mac.answer,
    onRecord: async (_permission, id) => mac.yes && (mac.yes.includes(id) ? "on" : mac.off.includes(id) ? "off" : "nothing"),
    forget: async (permission) => (mac.done.push(`forget ${permission}`), mac.letsForget),
    ask: async (permission) => void mac.done.push(`ask ${permission}`),
    endAsking: () => void mac.done.push("end asking"),
    openSettings: async (permission) => void mac.done.push(`settings ${permission}`),
  };
  const clock = { now: 1_000_000 };
  const told: string[] = [];
  const seen = { changes: 0, renewals: 0 };
  const port = { tell: (id: string, text: string) => void told.push(`${id}: ${text}`), renew: () => void seen.renewals++, changed: () => void seen.changes++ };
  const permissions = new Permissions(store, port, privacy, () => clock.now);
  const session = (parentId: string | null = null) => store.createSession({ title: "Work", cwd: "/", vendor: "claude", accountId: "a", model: null, access: "full", parentId }).id;
  const look = async () => {
    permissions.look();
    await Bun.sleep(1);
  };
  return { store, mac, clock, told, seen, permissions, session, look, views: () => permissionViews(store) };
}

test("each reason has its own words, which name the row that counts, and one button", async () => {
  const cases: [Answer, string[] | null, string, string, string[]?][] = [
    ["unknown", [], "macOS has not given KerfL Screen the permission Screen Recording yet. Click Ask macOS.", "Ask macOS"],
    // As when macOS has a switch that is off on record and does not say by itself that it refuses.
    ["unknown", [], "Screen Recording is switched off for KerfL Screen in macOS. Click Repair.", "Repair", ["app.kerfl.screen"]],
    ["refused", [], "Screen Recording is switched off for KerfL Screen in macOS. Click Repair.", "Repair"],
    [
      "unknown",
      ["app.kerfl.screen"],
      "Screen Recording is switched on for KerfL Screen, but macOS gave it to an older build and refuses this one. Switching it off and on does not help. " +
        "Click Repair: KerfL removes the old entry and has macOS ask again.",
      "Repair",
    ],
    ["unknown", null, "macOS refuses KerfL Screen the permission Screen Recording and does not say why. Click Repair: KerfL removes what macOS has on record for KerfL Screen and has it ask again.", "Repair"],
  ];
  for (const [answer, yes, reason, label, off = []] of cases) {
    const { mac, permissions, session, views } = setup();
    Object.assign(mac, { answer, yes, off });
    const id = session();
    await permissions.failed(id, "screen");
    expect(views()).toEqual([
      { permission: "screen", since: 1_000_000, text: "Let KerfL take screenshots of your apps", detail: `${reason} ${SWITCH}`, buttons: [{ label, action: "repair" }], sessions: [id] },
    ]);
    // Nothing is removed or asked before the user clicks.
    expect(mac.done).toEqual([]);
  }
});

test("a row left from when KerfL Screen was inside KerfL.app is named as one that does not count, and is never removed", async () => {
  const { mac, permissions, session, views } = setup();
  mac.yes = ["app.kerfl.KerfL"];
  await permissions.failed(session(), "screen");
  const oldRow = " The row KerfL there is from an older build and does not count.";
  expect(views()[0]!.detail).toBe(`macOS has not given KerfL Screen the permission Screen Recording yet. Click Ask macOS. ${SWITCH}${oldRow}`);
  await permissions.repair("screen");
  expect(views()[0]!.detail).toContain(oldRow);
  expect(mac.done).toEqual(["forget screen", "ask screen", "settings screen"]);
});

test("the list for Accessibility goes by the name it has on this macOS", () => {
  expect(["27.0.0", "27.2.0", "27.3.0", "26.1.0", "28.0.0"].map((system) => listName("accessibility", system))).toEqual([
    "Device Control and Data Access",
    "Device Control and Data Access",
    "Accessibility",
    "Accessibility",
    "Accessibility",
  ]);
  expect(listName("screen", "27.2.0")).toBe("Screen & System Audio Recording");
});

test("the agent hears that the user was shown the repair, which row counts, and not to ask for it", async () => {
  const { permissions, session } = setup();
  const words = await permissions.failed(session(), "screen");
  expect(words).toStartWith("macOS does not let KerfL Screen take screenshots yet. KerfL has already shown the user why, with a button that repairs it");
  expect(words).toContain('do not send them to System Settings: if they ask, the row that counts there is "KerfL Screen" under "Screen & System Audio Recording"');
});

test("one notice shows on the lists of the sessions that ran into it and of their leads, and on no other", async () => {
  const { permissions, session, views, store } = setup();
  const lead = session();
  const sub = session(lead);
  const other = session();
  session();
  for (const id of [sub, other, sub]) await permissions.failed(id, "accessibility");
  expect(views().map(({ sessions }) => sessions.sort())).toEqual([[sub, lead, other].sort()]);
  expect(store.listPermissionNotices()[0]!.sessions).toHaveLength(2);
  store.deleteSessions([sub]);
  expect(views()[0]!.sessions).toEqual([other]);
  store.deleteSessions([other]);
  expect(views()).toEqual([]);
});

test("a click removes the old entry, has macOS ask and opens the list; the words then say what to do there", async () => {
  const { mac, permissions, session, views } = setup();
  mac.yes = ["app.kerfl.screen"];
  await permissions.failed(session(), "screen");
  await Promise.all([permissions.repair("screen"), permissions.repair("screen")]);
  expect(mac.done).toEqual(["forget screen", "ask screen", "settings screen"]);
  expect(views()[0]).toMatchObject({
    detail:
      `System Settings opens at ${LIST}: switch on KerfL Screen there. macOS also shows a window that asks the same, and its button Open System Settings leads to that list too. ` +
      "KerfL notices by itself when KerfL Screen is on.",
    buttons: [
      { label: "Open System Settings", action: "settings" },
      { label: "Ask again", action: "repair" },
    ],
  });
  await permissions.openSettings("screen");
  expect(mac.done.at(-1)).toBe("settings screen");
});

test("when macOS does not let KerfL remove the old entry, the user is told how to, and only then", async () => {
  for (const [yes, isStuck] of [[["app.kerfl.screen"], true], [[], false]] as const) {
    const { mac, permissions, session, views } = setup();
    Object.assign(mac, { yes, letsForget: false });
    await permissions.failed(session(), "screen");
    await permissions.repair("screen");
    const stuck = `macOS did not let KerfL remove the old entry. In System Settings at ${LIST}, select KerfL Screen, remove it with the minus button and click Ask again here.`;
    expect(views()[0]!.detail === stuck).toBe(isStuck);
  }
});

test("after the click KerfL looks every time until it is on; then the notice goes, KerfL Screen is renewed and the sessions go on", async () => {
  const { mac, clock, told, seen, permissions, session, look, views } = setup();
  const [one, two] = [session(), session()];
  for (const id of [one, two]) await permissions.failed(id, "screen");
  await permissions.repair("screen");
  mac.answer = "refused";
  await look();
  expect([views().length, seen.renewals]).toEqual([1, 0]);
  clock.now += 3000;
  mac.answer = "granted";
  await look();
  expect([views().length, seen.renewals, mac.done.at(-1)]).toEqual([0, 1, "end asking"]);
  expect(told).toEqual([one, two].map((id) => `${id}: [From KerfL: macOS lets KerfL Screen take screenshots now. Carry on with what waited for it.]`));
  expect(told.every((line) => isPermissionNote(line.slice(line.indexOf("["))))).toBe(true);
  await look();
  expect(told).toHaveLength(2);
  await expect(permissions.repair("screen")).rejects.toThrow("macOS allows this by now.");
});

test("a user who switches it on by themselves is noticed within a minute, and one who clicked is watched for a while", async () => {
  const { mac, clock, permissions, session, look, views } = setup();
  await permissions.failed(session(), "screen");
  mac.answer = "granted";
  clock.now += CHECK_EVERY_MS - 1;
  await look();
  expect(views()).toHaveLength(1);
  clock.now += 1;
  await look();
  expect(views()).toHaveLength(0);

  mac.answer = "unknown";
  await permissions.failed(session(), "screen");
  await permissions.repair("screen");
  clock.now += WATCH_MS;
  await look();
  mac.answer = "granted";
  clock.now += 3000;
  await look();
  expect(views()).toHaveLength(1);
});

test("a tool that fails though macOS allows it by now can be tried again, and its session is not told on top", async () => {
  const { mac, told, seen, permissions, session, views } = setup();
  const [one, two] = [session(), session()];
  for (const id of [one, two]) await permissions.failed(id, "accessibility");
  mac.answer = "granted";
  expect(await permissions.failed(two, "accessibility")).toBeNull();
  expect([views().length, seen.renewals, told.map((line) => line.split(":")[0])]).toEqual([0, 1, [one]]);
});

test("a session the user stopped is told nothing more, and still has it on its list", async () => {
  const { mac, clock, told, permissions, session, look, views } = setup();
  const id = session();
  await permissions.failed(id, "screen");
  permissions.letGo(id);
  expect(views()[0]!.sessions).toEqual([id]);
  mac.answer = "granted";
  clock.now += CHECK_EVERY_MS;
  await look();
  expect([views(), told]).toEqual([[], []]);
});

test("a session goes on once it works, and one that was deleted, or is stopped while the news waits, does not", async () => {
  const { store, mac, clock, session } = setup();
  const prompts: string[] = [];
  const release = Promise.withResolvers<void>();
  const runTurn = async (request: TurnRequest) => {
    prompts.push(request.prompt);
    if (request.prompt === "look") await Promise.race([release.promise, new Promise((resolve) => request.signal.addEventListener("abort", resolve))]);
    return { outcome: { status: request.signal.aborted ? ("stopped" as const) : ("ok" as const) }, nativeSessionId: "native-1", text: "done" };
  };
  const privacy = { check: async () => mac.answer, onRecord: async () => "nothing", endAsking: () => {} } as unknown as PrivacyPort;
  const permissions = new Permissions(store, { tell: (id, text) => engine.tell(id, text), renew: () => {}, changed: () => {} }, privacy, () => clock.now);
  const engine: Engine = new Engine(store, { port: 0, accounts: [{ id: "a", vendor: "claude" }] }, { claude: { runTurn } }, { permissions });
  const [waits, stopped, deleted] = [session(), session(), session()];
  const turns = [waits, stopped].map((id) => engine.send(id, "look"));
  await Bun.sleep(5);
  for (const id of [waits, stopped, deleted]) await permissions.failed(id, "screen");
  await engine.deleteSession(deleted);
  expect(permissionViews(store)[0]!.sessions.sort()).toEqual([waits, stopped].sort());
  mac.answer = "granted";
  clock.now += CHECK_EVERY_MS;
  permissions.look();
  await Bun.sleep(5);
  expect(engine.hasMessagesWaiting(stopped)).toBe(true);
  engine.stop(stopped);
  release.resolve();
  await Promise.all(turns);
  await Bun.sleep(5);
  expect(prompts.slice(2)).toEqual([expect.stringContaining("[From KerfL: macOS lets KerfL Screen take screenshots now. Carry on with what waited for it.]")]);
  expect(engine.hasMessagesWaiting(stopped)).toBe(false);
});

test("a session that is archived is off the notice, which goes from its lead's list and the morning report when nobody else ran into it", async () => {
  const { store, mac, clock, told, permissions, session, look, views } = setup();
  const engine = new Engine(store, { accounts: [] } as never, {} as never, { permissions });
  const lead = session();
  const [byUser, byLead, other] = [session(lead), session(lead), session()];
  for (const id of [byUser, byLead, other]) await permissions.failed(id, "screen");
  engine.archiveSession(byUser);
  expect(views()[0]!.sessions.sort()).toEqual([byLead, lead, other].sort());
  engine.archiveChild(lead, byLead);
  expect(views()[0]!.sessions).toEqual([other]);

  // The user had macOS ask before they put the last one away: what asks is let go of as well.
  await permissions.repair("screen");
  engine.archiveSession(other);
  expect([views(), morningReport(store, engine, 0).permissions]).toEqual([[], []]);
  await look();
  expect(mac.done.at(-1)).toBe("end asking");

  // Back in the list it hears of it once it runs into it again, and not before.
  engine.bringBack(other);
  expect(views()).toEqual([]);
  await permissions.failed(other, "screen");
  expect(views()[0]!.sessions).toEqual([other]);
  mac.answer = "granted";
  clock.now += CHECK_EVERY_MS;
  await look();
  expect([views(), told.map((line) => line.split(":")[0])]).toEqual([[], [other]]);
});

test("a session that is archived while macOS is still asked about it leaves no notice behind", async () => {
  const { store, permissions, session, views } = setup();
  const [archived, deleted] = [session(), session()];
  const failures = [archived, deleted].map((id) => permissions.failed(id, "screen"));
  store.setArchived([archived], 1);
  store.deleteSessions([deleted]);
  await Promise.all(failures);
  expect(views()).toEqual([]);
});

test("the notice outlasts a restart, and the morning report has it", async () => {
  const { store, permissions, session } = setup();
  await permissions.failed(session(), "screen");
  const after = setup(store);
  expect(after.views()).toHaveLength(1);
  const engine = new Engine(store, { accounts: [] } as never, {} as never, {});
  expect(morningReport(store, engine, 0).permissions).toEqual(after.views());
});

/** Stand-ins for KerfL Screen and macOS's programs. Each notes what it was asked in `log`, and `state` says what macOS answers. */
function standIns(name: string, tccutil: string) {
  const home = join(folder, name);
  const helper = join(home, "KerfL Screen.app", "Contents", "MacOS", "kerfl-screen");
  const tools = join(home, "tools");
  const log = join(home, "log");
  const state = join(home, "state");
  for (const path of [join(helper, ".."), tools]) mkdirSync(path, { recursive: true });
  const program = (path: string, script: string) => {
    writeFileSync(path, `#!/bin/bash\n${script}\n`);
    chmodSync(path, 0o755);
  };
  program(
    helper,
    `echo "helper starts" >> "${log}"
while read -r line; do
  id=$(sed -E 's/.*"id":([0-9]+).*/\\1/' <<< "$line"); op=$(sed -E 's/.*"op":"([a-z]+)".*/\\1/' <<< "$line")
  echo "helper $op" >> "${log}"
  [ "$op" = slow ] && sleep 0.3
  echo "{\\"id\\":$id,\\"ok\\":true,\\"result\\":{\\"screen\\":\\"$(cat "${state}")\\",\\"accessibility\\":\\"granted\\",\\"pid\\":$$}}"
done
echo "helper ends" >> "${log}"`,
  );
  program(join(tools, "tccutil"), `echo "tccutil $*" >> "${log}"\n${tccutil}`);
  for (const tool of ["open", "lsregister"]) program(join(tools, tool), `echo "${tool} $*" >> "${log}"`);
  writeFileSync(state, "unknown");
  const said = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { home, helper, state, said, mac: new MacPrivacy(() => helper, tools, async () => true) };
}

test("macOS's own programs are called for KerfL Screen's entry and the one permission only", async () => {
  const { home, mac, state, said } = standIns("tools", "exit 0");
  expect(await mac.check("screen")).toBe("unknown");
  writeFileSync(state, "refused");
  expect([await mac.check("screen"), await mac.check("accessibility")]).toEqual(["refused", "granted"]);
  expect(await mac.forget("screen")).toBe(true);
  await mac.openSettings("screen");
  await mac.openSettings("accessibility");
  expect(said().filter((line) => !line.startsWith("helper"))).toEqual([
    `lsregister -f ${join(home, "KerfL Screen.app")}`,
    "tccutil reset ScreenCapture app.kerfl.screen",
    "open x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
    "open x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility",
  ]);
});

test("what macOS has on record is a switch that is on, one that is off, or nothing", async () => {
  // As on macOS 27.2: "denied" both for a switch that is off and for an app without a record, which only the list tells apart.
  const { mac, said } = standIns(
    "records",
    `case "$*" in
  "list -s ScreenCapture -b app.kerfl.screen") echo granted ;;
  "list -s Accessibility") printf '/Applications/Other.app/Contents/MacOS/app.kerfl.KerfL\\napp.kerfl.screen\\napp.kerfl.screen.test\\n' ;;
  *) echo denied; exit 1 ;;
esac`,
  );
  expect(await mac.onRecord("screen", "app.kerfl.screen")).toBe("on");
  expect(await mac.onRecord("accessibility", "app.kerfl.screen")).toBe("off");
  expect(await mac.onRecord("accessibility", "app.kerfl.KerfL")).toBe("nothing");
  expect(said()).toEqual([
    "tccutil list -s ScreenCapture -b app.kerfl.screen",
    "tccutil list -s Accessibility -b app.kerfl.screen",
    "tccutil list -s Accessibility",
    "tccutil list -s Accessibility -b app.kerfl.KerfL",
    "tccutil list -s Accessibility",
  ]);
});

test("on a Mac where no app was ever asked about, nothing is on record", async () => {
  const { mac } = standIns("fresh", 'case "$*" in *-b*) echo denied ;; esac; exit 1');
  expect(await mac.onRecord("screen", "app.kerfl.screen")).toBe("nothing");
});

test("an answer KerfL does not know leaves it open what is on record", async () => {
  const limited = standIns("limited", "echo limited; exit 2");
  expect(await limited.mac.onRecord("screen", "app.kerfl.screen")).toBeNull();
  const half = standIns("half", 'case "$*" in *-b*) echo denied; exit 1 ;; *) exit 64 ;; esac');
  expect(await half.mac.onRecord("screen", "app.kerfl.screen")).toBeNull();
});

test("an older macOS, whose tccutil has no list, leaves it open whether there is a stale entry", async () => {
  const { mac } = standIns("older", 'echo "Usage: tccutil reset SERVICE [BUNDLE_ID]" >&2; exit 64');
  expect(await mac.onRecord("screen", "app.kerfl.screen")).toBeNull();
  expect(await mac.forget("screen")).toBe(false);
});

test("the KerfL Screen that asks stays until it is over, so that macOS's window does not go with it", async () => {
  const { mac, said } = standIns("asking", "exit 0");
  await mac.ask("screen" satisfies Permission);
  expect(said()).toEqual(["helper starts", "helper ask"]);
  mac.endAsking();
  expect(said()).not.toContain("helper status");
});

test("a renewed KerfL Screen answers what it was asked before, and the next request goes to a new one", async () => {
  const { helper } = standIns("renew", "exit 0");
  const screen = new ScreenHelper(() => helper, async () => true);
  const slow = screen.call("slow");
  await Bun.sleep(100);
  screen.renew();
  const next = screen.call("status");
  const [before, after] = await Promise.all([slow, next]);
  expect(before.pid).not.toBe(after.pid);
  expect((await screen.call("status")).pid).toBe(after.pid);
  screen.stop();
});

test("a KerfL Screen that is not the one built with KerfL is never started, and one that is stopped meanwhile is not left running", async () => {
  const { helper, said } = standIns("other", "exit 0");
  let own: boolean | null = false;
  const screen = new ScreenHelper(() => helper, async () => (await Bun.sleep(20), own));
  const outcome = () => screen.call("status").then(() => "answered", (error: Error) => error.message);
  expect(await Promise.all([outcome(), outcome()])).toEqual(Array(2).fill(expect.stringContaining("is not the one that was built with KerfL")));
  own = null;
  expect(await outcome()).toContain("macOS did not say");
  own = true;
  const stopped = outcome();
  screen.stop();
  expect(await stopped).toBe("KerfL Screen stopped. Try again.");
  expect(said()).toEqual([]);
  expect(await Promise.all([outcome(), outcome()])).toEqual(["answered", "answered"]);
  expect(said()).toEqual(["helper starts", "helper status", "helper status"]);
  screen.stop();
});
