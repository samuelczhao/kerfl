/** Runs the real commands and the real watcher against stand-ins for macOS's programs, so this Mac's sleep is never touched. */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeepAwake } from "../src/server/awake.ts";
import { MacSleep, readPower, REFUSED } from "../src/server/mac-sleep.ts";

const folder = mkdtempSync(join(tmpdir(), "kerfl-mac-sleep-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const ON_BATTERY = `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t64%; discharging; 3:10 remaining present: true\n`;

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 400) throw new Error("Never came.");
    await Bun.sleep(10);
  }
}

/** The stand-ins, shared because macOS takes its time over a program it has not seen. Each works on the Mac it is linked into. */
const programs = join(folder, "programs");
mkdirSync(programs);
for (const [name, text] of Object.entries({
  caffeinate: "exec tail -f /dev/null",
  sudo: `[ -e "$mac/no-sudo" ] && exit 1\nshift\nexec "$@"`,
  pmset: `case "$*" in "-g batt") cat "$mac/batt" ;; "-a disablesleep "*) printf %s "$3" > "$mac/sleep" ;; esac`,
  ioreg: `echo '"AppleClamshellCausesSleep" = Yes'\n[ -e "$mac/lid-closed" ] && echo '"AppleClamshellState" = Yes'\n[ "$(cat "$mac/sleep")" = 1 ] && echo '"SleepDisabled" = Yes'\nexit 0`,
})) {
  writeFileSync(join(programs, name), `#!/bin/sh\nmac=$(dirname "$0")/..\necho "${name} $*" >> "$mac/log"\n${text}\n`, { mode: 0o755 });
}

let macs = 0;
/** A made-up Mac on battery: `sleep` holds 0 or 1 as `pmset disablesleep` left it, and `log` every command that was run. */
function makeMac() {
  const home = join(folder, `mac-${macs++}`);
  const tools = join(home, "tools");
  mkdirSync(tools, { recursive: true });
  for (const name of readdirSync(programs)) symlinkSync(join(programs, name), join(tools, name));
  const read = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8") : "");
  const write = (name: string, text = "") => writeFileSync(join(home, name), text);
  write("batt", ON_BATTERY);
  write("sleep", "0");
  return {
    home,
    tools,
    write,
    mac: (silenceSeconds?: number) => new MacSleep(home, tools, silenceSeconds),
    sleepOff: () => read("sleep") === "1",
    log: () => read("log").trim().split("\n").filter(Boolean),
    note: join(home, "sleep-switched-off"),
    allowSudo: () => rmSync(join(home, "no-sudo")),
  };
}

test("reads what the Mac runs on and how full its battery is", () => {
  expect(readPower(ON_BATTERY)).toEqual({ onAc: false, battery: 64 });
  expect(readPower(`Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n`)).toEqual({ onAc: true, battery: 100 });
  expect(readPower("Now drawing from 'AC Power'\n")).toEqual({ onAc: true, battery: null });
  expect(readPower(`Now drawing from 'UPS Power'\n -Some UPS (id=2)\t90%; discharging; present: true\n`)).toEqual({ onAc: false, battery: null });
  expect(readPower("")).toBeNull();
});

test("holds the Mac awake with caffeinate, tied to KerfL's own process", async () => {
  const { mac, log } = makeMac();
  const holders = [mac().holdIdle()!, mac().holdLidClosed()!];
  await until(() => log().length === 2);
  expect(log().sort()).toEqual([`caffeinate -i -w ${process.pid}`, `caffeinate -s -w ${process.pid}`]);
  for (const holder of holders) {
    holder.kill();
    await holder.exited;
  }
});

test("switches sleep off with a note of it, and on again when it is let go", async () => {
  const { mac, sleepOff, log, note } = makeMac();
  const held = mac();
  const holder = held.switchSleepOff()!;
  expect(readFileSync(note, "utf8")).toContain("sudo pmset -a disablesleep 0");
  await until(sleepOff);
  expect(held.switchSleepOff()).toBeNull();
  expect(held.leftSleepOff()).toBe(false);

  holder.kill();
  expect(await holder.exited).toBe(0);
  expect(sleepOff()).toBe(false);
  expect(existsSync(note)).toBe(false);
  expect(log()).not.toContain("pmset sleepnow");
});

test("a Mac whose lid was closed meanwhile is sent to sleep once it may", async () => {
  const { mac, sleepOff, log, write } = makeMac();
  write("lid-closed");
  const holder = mac().switchSleepOff()!;
  await until(sleepOff);
  holder.kill();
  await holder.exited;
  expect(sleepOff()).toBe(false);
  expect(log().at(-1)).toBe("pmset sleepnow");
});

test("a KerfL that is killed leaves the Mac able to sleep", async () => {
  const killed = makeMac();
  const script = `const { MacSleep } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/mac-sleep.ts"))});
    new MacSleep(${JSON.stringify(killed.home)}, ${JSON.stringify(killed.tools)}).switchSleepOff();
    setInterval(() => {}, 1000);`;
  const kerfl = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" });
  await until(killed.sleepOff);
  kerfl.kill("SIGKILL");
  await until(() => !killed.sleepOff() && !existsSync(killed.note));
});

test("so does one that hangs", async () => {
  const hung = makeMac();
  const holder = hung.mac(1).switchSleepOff()!;
  await until(hung.sleepOff);
  for (let beats = 0; beats < 5; beats++) {
    await Bun.sleep(300);
    holder.beat!();
  }
  expect(hung.sleepOff()).toBe(true);
  expect(await holder.exited).toBe(0);
  expect(hung.sleepOff()).toBe(false);
});

test("without sudo nothing is switched and no note is left", async () => {
  const { mac, sleepOff, note, write } = makeMac();
  write("no-sudo");
  const held = mac();
  expect(await held.switchSleepOff()!.exited).toBe(REFUSED);
  expect(sleepOff()).toBe(false);
  expect(existsSync(note)).toBe(false);
  expect(held.leftSleepOff()).toBe(false);
});

test("a setting that could not be undone is kept on record until it is", async () => {
  const { mac, sleepOff, note, write, allowSudo } = makeMac();
  const before = mac();
  const holder = before.switchSleepOff()!;
  await until(sleepOff);
  write("no-sudo");
  holder.kill();
  await holder.exited;
  expect(existsSync(note)).toBe(true);

  const after = mac();
  expect(after.leftSleepOff()).toBe(true);
  expect(await after.switchSleepOn()).toBe(false);
  expect(after.leftSleepOff()).toBe(true);
  allowSudo();
  expect(await after.switchSleepOn()).toBe(true);
  expect(sleepOff()).toBe(false);
  expect(after.leftSleepOff()).toBe(false);
});

test("what an earlier KerfL left is undone before sleep is switched off anew, so the new switch stays on record", async () => {
  const { mac, sleepOff, note, write, log } = makeMac();
  write("sleep", "1");
  write("sleep-switched-off", "left by an earlier KerfL");
  const held = mac();
  const awake = new KeepAwake(held, { keepAwake: true, onBattery: true, batteryFloor: 30 });
  const work = { working: 1, waitingOnUser: 0, quietTerminals: 0, next: null };
  const switches = () => log().filter((line) => line.startsWith("pmset -a"));
  for (let looks = 0; looks < 200 && switches().length < 2; looks++) {
    awake.look(work);
    await Bun.sleep(10);
  }
  await Bun.sleep(300);
  expect(switches()).toEqual(["pmset -a disablesleep 0", "pmset -a disablesleep 1"]);
  expect(sleepOff()).toBe(true);
  expect(readFileSync(note, "utf8")).toContain("KerfL switched this Mac's sleep off");
  // A KerfL that starts after this one and its watcher were lost together still knows what to undo.
  expect(mac().leftSleepOff()).toBe(true);

  awake.release();
  await until(() => !sleepOff() && !existsSync(note));
});

test("sleep is not switched off while an undo is under way or has failed", async () => {
  const { mac, sleepOff, note, write, allowSudo } = makeMac();
  write("sleep", "1");
  write("sleep-switched-off", "left by an earlier KerfL");
  write("no-sudo");
  const held = mac();
  const failing = held.switchSleepOn();
  expect(held.switchSleepOff()).toBeNull();
  expect(await failing).toBe(false);
  expect(held.switchSleepOff()).toBeNull();
  expect(held.leftSleepOff()).toBe(true);

  allowSudo();
  const undoing = held.switchSleepOn();
  expect(held.switchSleepOff()).toBeNull();
  expect(held.leftSleepOff()).toBe(false);
  expect(await undoing).toBe(true);
  const holder = held.switchSleepOff()!;
  await until(sleepOff);
  expect(existsSync(note)).toBe(true);
  holder.kill();
  await holder.exited;
  expect(sleepOff()).toBe(false);
});

test("tells sleep that somebody else switched off from its own", async () => {
  const { mac, write, sleepOff } = makeMac();
  const held = mac();
  expect(await held.power(true)).toEqual({ onAc: false, battery: 64, sleepOff: false });
  write("sleep", "1");
  expect(await held.power(true)).toEqual({ onAc: false, battery: 64, sleepOff: true });
  expect(await held.power(false)).toEqual({ onAc: false, battery: 64, sleepOff: false });
  expect(held.leftSleepOff()).toBe(false);

  write("sleep", "0");
  const holder = held.switchSleepOff()!;
  await until(sleepOff);
  expect((await held.power(true))!.sleepOff).toBe(false);
  holder.kill();
  await holder.exited;
});
