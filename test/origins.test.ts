/**
 * Asks macOS who made real programs. The stand-ins are compiled or copied into the temp folder and started from there without a
 * window; no app of the user is started or changed.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { constants, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildsIn, type Face, type FileLookup, macFiles, Origins } from "../src/server/origins.ts";
import { APPLE, appOf, type Program, programOf } from "../src/server/programs.ts";

const onMac = process.platform === "darwin";
const canRun = onMac && Bun.which("cc") !== null;
const folder = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-origins-")));
const running: Bun.Subprocess[] = [];
/** Compiling and signing take a moment, and on a busy Mac more than that. */
const SLOW_MS = 60_000;
setDefaultTimeout(SLOW_MS);

const KNOWN = "com.example.known-terminal";
const known = join(folder, "Known.app");
const otherKnown = join(folder, "Other Known.app");
/** Two apps of the same program with other contents, as all apps built on one Electron are. */
const chat = join(folder, "Known Chat.app");

/** Bun itself is signed by a developer when it comes from its makers, so a copy of it stands in for such an app. */
const bun = realpathSync(process.execPath);
const isBunSigned = onMac && Boolean(programOf(process.pid)?.signer);
/** An app of Apple's that is small enough to copy. */
const APPLE_APP = "/System/Library/CoreServices/Shortcuts Events.app";

const program = (app: string) => join(app, "Contents", "MacOS", "program");
const info = (bundleId: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleExecutable</key><string>program</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`;

function run(...command: string[]): void {
  const done = Bun.spawnSync(command);
  if (!done.success) throw new Error(`${command[0]}: ${done.stderr}`);
}

function compile(path: string, says: string): void {
  writeFileSync(join(folder, "program.c"), `#include <unistd.h>\nint main(void) { write(1, "${says}", 1); sleep(30); return 0; }`);
  run("cc", "-o", path, join(folder, "program.c"));
}

function makeApp(app: string, bundleId: string, from: string, contents?: string): string {
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents", "Resources"));
  copyFileSync(from, program(app), constants.COPYFILE_FICLONE);
  writeFileSync(join(app, "Contents", "Info.plist"), info(bundleId));
  if (contents !== undefined) writeFileSync(join(app, "Contents", "Resources", "app.asar"), contents);
  return app;
}

/** Signs as anyone can, without a certificate, which is what macOS needs to run a changed copy at all. */
const signAnew = (path: string, ...options: string[]) => run("codesign", "--force", "--sign", "-", ...options, path);

/** Starts a program and waits until it runs. */
async function start(path: string, ...args: string[]): Promise<number> {
  const proc = Bun.spawn([path, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  running.push(proc);
  await proc.stdout.getReader().read();
  return proc.pid;
}
const startBun = (path: string) => start(path, "-e", "console.log(1); await Bun.sleep(30_000)");

/** The real answers of macOS, except that the known apps are the made-up ones here, and that programs without a window are apps too. */
const files: FileLookup = {
  ...macFiles,
  faceOf: async (pid) => ({ place: appOf(programOf(pid)!.path), names: [] }),
  programsOf: async () => [
    { id: KNOWN, path: program(known) },
    { id: "com.example.other-known", path: program(otherKnown) },
    { id: "com.example.known-chat", path: program(chat) },
    { id: "com.example.gone", path: join(folder, "Gone.app", "Contents", "MacOS", "program") },
  ],
};
const originsWith = (lookup: Partial<FileLookup> = {}, patienceMs?: number) => new Origins(programOf, { ...files, ...lookup }, [KNOWN], (id) => id === KNOWN, patienceMs);
const origins = originsWith();

beforeAll(() => {
  if (!canRun) return;
  compile(join(folder, "terminal"), "t");
  compile(join(folder, "electron"), "e");
  makeApp(known, KNOWN, join(folder, "terminal"));
  makeApp(otherKnown, "com.example.other-known", join(folder, "electron"));
  rmSync(program(otherKnown));
  compile(program(otherKnown), "o");
  makeApp(chat, "com.example.known-chat", join(folder, "electron"), "the files of the known chat app");
}, SLOW_MS);

afterAll(() => {
  for (const proc of running) proc.kill("SIGKILL");
  rmSync(folder, { recursive: true, force: true });
});

test.if(canRun)("a copy of a known app is recognised with another id, another name and a new signature, and without an app around it", async () => {
  const copy = makeApp(join(folder, "Notes.app"), "com.example.notes", program(known));
  signAnew(copy);
  expect(await origins.of({ bundleId: "com.example.notes", pid: await start(program(copy)) })).toMatchObject({ state: "unsigned", signer: null, signedAs: "com.example.notes", copyOf: [KNOWN] });

  const bare = join(folder, "notes");
  copyFileSync(program(known), bare);
  signAnew(bare, "--identifier", "com.apple.Notes");
  expect(await origins.of({ bundleId: "", pid: await start(bare) })).toMatchObject({ state: "unsigned", signer: null, signedAs: "com.apple.Notes", copyOf: [KNOWN] });
});

test.if(canRun)("a program that is no copy of a known app is not taken for one, and nobody whom Apple knows signed it", async () => {
  const own = join(folder, "own");
  compile(own, "m");
  const pid = await start(own);
  expect(await origins.of({ bundleId: "", pid })).toMatchObject({ state: "unsigned", signer: null, copyOf: [] });
});

test.if(canRun)("apps that share a program, as those built on Electron do, are told apart by the files they run", async () => {
  const mine = makeApp(join(folder, "My Chat.app"), "com.example.my-chat", program(chat), "the files of an app of my own");
  const copy = makeApp(join(folder, "Chat Copy.app"), "com.example.chat-copy", program(chat), "the files of the known chat app");
  for (const [app, copyOf] of [[mine, []], [copy, ["com.example.known-chat"]]] as const) {
    signAnew(app);
    expect((await origins.of({ bundleId: "com.example.x", pid: await start(program(app)) })).copyOf).toEqual([...copyOf]);
  }
});

test.if(canRun)("a pipe in the place of an app's files does not hold KerfL up", async () => {
  const app = makeApp(join(folder, "Pipe.app"), "com.example.pipe", join(folder, "electron"));
  signAnew(app);
  run("mkfifo", join(app, "Contents", "Resources", "app.asar"));
  expect((await origins.of({ bundleId: "com.example.pipe", pid: await start(program(app)) })).copyOf).toEqual([]);
});

test.if(canRun && isBunSigned)("a program signed by a developer is as they signed it on its own, and not inside an app they did not make", async () => {
  const bare = join(folder, "bun-copy");
  copyFileSync(bun, bare, constants.COPYFILE_FICLONE);
  const { signer, signedAs } = programOf(process.pid)!;
  expect(await origins.of({ bundleId: "", pid: await startBun(bare) })).toMatchObject({ state: "intact", signer, signedAs });

  const app = makeApp(join(folder, "Wrapped.app"), signedAs, bun);
  expect(await origins.of({ bundleId: signedAs, pid: await startBun(program(app)) })).toMatchObject({ state: "changed", signer, signedAs });
  writeFileSync(join(app, "Contents", "Info.plist"), info("com.example.wrapped"));
  expect(await origins.of({ bundleId: "com.example.wrapped", pid: await startBun(program(app)) })).toMatchObject({ state: "changed", signer, signedAs });
});

/** An app that shows nothing on the screen, as its stand-in for a signed one and those that borrow its program. */
const FACELESS = `
#import <AppKit/AppKit.h>
int main(void) {
  [[NSApplication sharedApplication] setActivationPolicy:NSApplicationActivationPolicyAccessory];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 10), dispatch_get_main_queue(), ^{ write(1, "f", 1); });
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ exit(0); });
  [NSApp run];
}`;

test.if(canRun)("a signed program counts only as the app it was signed in, not as one that links to it or that it was told to be", async () => {
  const bundleId = "com.example.faceless";
  const named = (name: string) => info(bundleId).replace("<dict>", `<dict><key>CFBundleName</key><string>${name}</string>`);
  const mine = join(folder, "Mine.app");
  const link = (to: string, ...at: string[]) => {
    const path = join(folder, ...at);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(to, path);
    return path;
  };
  mkdirSync(join(mine, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(mine, "Contents", "Info.plist"), named("Mine"));
  writeFileSync(join(folder, "faceless.m"), FACELESS);
  run("cc", "-framework", "AppKit", "-o", program(mine), join(folder, "faceless.m"));
  signAnew(mine);

  // Nobody can sign for a developer here, so only who signed it is made up; what runs where is what macOS says.
  const bySomeone = new Origins((pid) => ({ ...programOf(pid)!, signer: "TEAM" }), { ...macFiles, isIntact: async () => true, programsOf: async () => [] }, [], () => false);
  // In a sandbox macOS names the app of the program that runs, also when the process uses the name and files of another one.
  for (const sandbox of [[], ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"]]) {
    const at = (name: string) => `${sandbox.length ? "Sandboxed " : ""}${name}`;
    const of = async (...command: string[]) => {
      const [path, ...rest] = [...sandbox, ...command];
      return bySomeone.of({ bundleId, pid: await start(path!, ...rest) });
    };
    expect(await of(program(mine))).toMatchObject({ state: "intact", names: ["Mine"] });
    expect(await of(program(link(mine, at("Link.app"))))).toMatchObject({ state: "intact", names: ["Mine"] });

    // The name of the signed app is no name of its own either.
    const wrapper = join(folder, at("Wrapper.app"));
    link(program(mine), at("Wrapper.app"), "Contents", "MacOS", "program");
    writeFileSync(join(wrapper, "Contents", "Info.plist"), named("Mine"));
    const borrowed = { state: "changed", names: [], program: { path: program(mine) } };
    expect(await of(program(wrapper))).toMatchObject(borrowed);
    expect(await of("/usr/bin/env", `CFProcessPath=${program(wrapper)}`, program(mine))).toMatchObject(borrowed);
    // Links to its folders, or from outside any app: it takes the folder of the link for its own.
    const own = join(mine, "Contents", "MacOS");
    for (const path of [link(own, at("Folder.app"), "Contents", "MacOS"), link(own, at("Old Folder"), "MacOS")]) expect(await of(join(path, "program"))).toMatchObject(borrowed);
    expect(await of(link(program(mine), at("bare"), "program"))).toMatchObject(borrowed);
  }
});

test.if(onMac)("an app of Apple's is as Apple signed it in its own place and under its own id, and a copy of it is not", async () => {
  const copy = join(folder, "Copied.app");
  // Apple seals the files of its own apps by the system volume they are on, so any copy counts as changed.
  run("cp", "-R", APPLE_APP, copy);
  const bundleId = "com.apple.shortcuts.events";
  expect(await origins.of({ bundleId, path: APPLE_APP })).toMatchObject({ state: "intact", signer: APPLE, signedAs: bundleId });
  expect(await origins.of({ bundleId: "com.example.other", path: APPLE_APP })).toMatchObject({ state: "changed", signer: null });
  expect(await origins.of({ bundleId, path: copy })).toMatchObject({ state: "changed", signer: null });
});

test.if(canRun)("an installed app that nobody whom Apple knows signed, or that is not there, is not taken for a signed one", async () => {
  const app = makeApp(join(folder, "Homemade.app"), "com.example.homemade", join(folder, "terminal"));
  signAnew(app);
  expect(await origins.of({ bundleId: "com.example.homemade", path: app })).toMatchObject({ state: "unsigned", signer: null });
  expect(await origins.of({ bundleId: "com.example.gone", path: join(folder, "Gone.app") })).toMatchObject({ state: "unclear", signer: null });
  expect(await origins.of({ bundleId: "com.example.gone", pid: 2 ** 30 })).toMatchObject({ state: "unclear", signer: null, program: null });
});

test.if(onMac)("the build id in a program's file is the one macOS gives for it while it runs, for each processor it was built for", async () => {
  const proc = Bun.spawn(["/bin/sleep", "30"]);
  running.push(proc);
  const builds = buildsIn("/bin/sleep");
  expect(builds.length).toBeGreaterThan(1);
  expect(builds).toContain(programOf(proc.pid)!.build);
  const broken = join(folder, "broken");
  for (const bytes of [[], [0xca, 0xfe], [0xca, 0xfe, 0xba, 0xbe, 0xff, 0xff, 0xff, 0xff], [0xcf, 0xfa, 0xed, 0xfe, ...Array(60).fill(0xff)], [0xcf, 0xfa, 0xed, 0xfe, ...Array(12).fill(0), 1, 0, 0, 0, 64, 0, 0, 0, ...Array(80).fill(0)]]) {
    writeFileSync(broken, new Uint8Array(bytes));
    expect(buildsIn(broken)).toEqual([]);
  }
  expect(buildsIn(folder)).toEqual([]);
});

/** Answers from a list instead of macOS, for what depends only on when and how it answers. */
const PROGRAM = { path: "/opt/App.app/Contents/MacOS/App", places: ["/opt/App.app"], run: "1.1", build: "b1", signer: "TEAM", signedAs: "com.example.app" };
const FACE: Face = { place: "/opt/App.app", names: ["App"] };
const listed = (lookup: Partial<FileLookup>, patienceMs?: number, program: Program = PROGRAM) =>
  new Origins(() => program, { isIntact: async () => true, signatureOf: async () => null, faceOf: async () => FACE, programsOf: async () => [], ...lookup }, [KNOWN], (id) => id === KNOWN, patienceMs);
const APP = { bundleId: "com.example.app", pid: 1 };

test("an app that was found as its developer signed it is not read again while it runs, and one that was not is", async () => {
  const answers = [false, true, false];
  let copies = 0;
  const checked = listed({ isIntact: async () => answers.shift()!, programsOf: async () => (copies++, []) });
  expect([(await checked.of(APP)).state, (await checked.of(APP)).state, (await checked.of(APP)).state]).toEqual(["changed", "intact", "intact"]);
  expect(answers).toEqual([false]);
  expect(copies).toBe(1);
});

test("while macOS still reads an app's files its state is unclear, except for an app KerfL knows, and the reading is not started twice", async () => {
  let finish = (_: boolean) => {};
  let reads = 0;
  const isIntact = () => new Promise<boolean>((resolve) => ((finish = resolve), reads++));
  const slow = listed({ isIntact }, 10);
  expect((await slow.of(APP)).state).toBe("unclear");
  expect((await slow.of(APP)).state).toBe("unclear");
  expect(reads).toBe(1);
  finish(true);
  await Bun.sleep(1);
  expect((await slow.of(APP)).state).toBe("intact");
  expect((await listed({ isIntact }, 10, { ...PROGRAM, signedAs: KNOWN }).of({ ...APP, bundleId: KNOWN })).state).toBe("intact");
});

test("without an answer about its files or about the known apps an app is unclear, and is asked about again the next time", async () => {
  const noFiles = [async () => null, () => Promise.reject(new Error("no")), async () => true];
  const unread = listed({ isIntact: () => noFiles.shift()!() });
  expect([(await unread.of(APP)).state, (await unread.of(APP)).state, (await unread.of(APP)).state]).toEqual(["unclear", "unclear", "intact"]);
  const noFaces = [async () => null, () => Promise.reject(new Error("no")), async () => FACE];
  const unseen = listed({ faceOf: () => noFaces.shift()!() });
  expect([(await unseen.of(APP)).state, (await unseen.of(APP)).state, (await unseen.of(APP)).state]).toEqual(["unclear", "unclear", "intact"]);
  const noApps = [() => Promise.reject(new Error("no")), async () => []];
  const uncompared = listed({ programsOf: () => noApps.shift()!() });
  expect([(await uncompared.of(APP)).state, (await uncompared.of(APP)).state]).toEqual(["unclear", "intact"]);
});

test("an app is in its place in its own folder, on a Mac's or an iPhone's layout, and a program without one in its own file", async () => {
  /** The state when the kernel names one place and macOS another, which has to be the same. */
  const stateWith = async (places: string[] | null, place: string, path: string) => (await listed({ faceOf: async () => ({ place, names: [] }) }, undefined, { ...PROGRAM, places, path }).of(APP)).state;
  const stateOf = async (place: string, path: string) => {
    const right = appOf(path);
    const states = [await stateWith([place], right, path), await stateWith([right, place], right, path), await stateWith([right], place, path)];
    expect(new Set(states).size).toBe(1);
    return states[0]!;
  };
  expect(await stateWith(null, "/opt/App.app", PROGRAM.path)).toBe("unclear");
  expect(await stateOf("/opt/App.app", "/opt/App.app/Contents/MacOS/App")).toBe("intact");
  expect(await stateOf("/opt/App.app/Wrapper/App.app", "/opt/App.app/Wrapper/App.app/App")).toBe("intact");
  expect(await stateOf("/opt/tool", "/opt/tool")).toBe("intact");
  for (const place of ["/opt/Outer.app", "/opt/App.app/Contents", "/opt", "/opt/tool", ""]) expect(await stateOf(place, "/opt/App.app/Contents/MacOS/App")).toBe("changed");
  // An app inside another one is not that other one, whose own files nobody has looked at.
  expect(await stateOf("/opt/Outer.app", "/opt/Outer.app/Contents/App.app/Contents/MacOS/App")).toBe("changed");
});
