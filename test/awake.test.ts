import { expect, spyOn, test } from "bun:test";
import { Hold, KeepAwake, type Work } from "../src/server/awake.ts";
import { readLidClosed, type LidClosed } from "../src/server/config.ts";
import { REFUSED, type Mac, type Power } from "../src/server/mac-sleep.ts";

const MINUTE = 60_000;
const START = new Date(2026, 0, 5, 22, 0).getTime();
const NOTHING: Work = { working: 0, waitingOnUser: 0, quietTerminals: 0, next: null };
const WORKING: Work = { ...NOTHING, working: 1 };
const ON_AC: Power = { onAc: true, battery: 80, sleepOff: false };
const ON_BATTERY: Power = { onAc: false, battery: 80, sleepOff: false };

function fakeHolders() {
  const started: { killed: boolean; beats: number; end(code?: number): void }[] = [];
  const start = () => {
    let end: (code?: number) => void = () => {};
    const exited = new Promise<number | undefined>((resolve) => (end = resolve));
    const holder = { killed: false, beats: 0, exited, end, kill: () => (holder.killed = true), beat: () => holder.beats++ };
    started.push(holder);
    return holder;
  };
  return { started, start, on: () => started.filter((holder) => !holder.killed).length === 1 };
}

/** A KerfL on a made-up Mac, whose clock moves only with `look`. */
function setup(power: Power | null = ON_AC, settings: Partial<LidClosed> = {}) {
  const [idle, lid, battery] = [fakeHolders(), fakeHolders(), fakeHolders()];
  const state = { power, left: false, undoes: true, undone: 0, reads: 0, changes: 0 };
  const mac: Mac = {
    holdIdle: idle.start,
    holdLidClosed: lid.start,
    switchSleepOff: battery.start,
    switchSleepOn: async () => {
      state.undone++;
      if (state.undoes) state.left = false;
      return state.undoes;
    },
    leftSleepOff: () => state.left,
    power: async () => {
      state.reads++;
      return state.power;
    },
  };
  const awake = new KeepAwake(mac, { ...readLidClosed(undefined), ...settings }, () => state.changes++);
  let now = START;
  /** Looks after `minutes`, and once more when what the first look asked the Mac has come back. */
  const look = async (work: Work, minutes = 0) => {
    now += minutes * MINUTE;
    awake.look(work, now);
    await Bun.sleep(0);
    awake.look(work, now);
    await Bun.sleep(0);
  };
  return { awake, look, state, battery, held: () => ({ idle: idle.on(), lid: lid.on(), battery: battery.on() }) };
}

test("a hold starts once while it is wanted, hears from KerfL meanwhile and ends when it is not", () => {
  const { started, start } = fakeHolders();
  const hold = new Hold(start);
  hold.set(true);
  hold.set(true);
  expect(started).toHaveLength(1);
  expect(started[0]!.beats).toBe(1);
  expect(hold.on).toBe(true);

  hold.set(false);
  expect(started[0]!.killed).toBe(true);
  expect(hold.on).toBe(false);

  hold.set(true);
  expect(started).toHaveLength(2);
});

test("a hold that ended by itself starts again, and one that cannot start is not on", async () => {
  const { started, start } = fakeHolders();
  const hold = new Hold(start);
  hold.set(true);
  started[0]!.end();
  await Bun.sleep(0);
  expect(hold.on).toBe(false);
  hold.set(true);
  expect(started).toHaveLength(2);

  const none = new Hold(() => null);
  none.set(true);
  expect(none.on).toBe(false);
});

test("on AC power work keeps the Mac awake with the lid closed too, until a little after it ends", async () => {
  const { awake, look, held, state } = setup();
  await look(NOTHING);
  expect(held()).toEqual({ idle: false, lid: false, battery: false });
  expect(awake.line).toBeNull();
  expect(state.reads).toBe(0);

  await look(WORKING);
  expect(held()).toEqual({ idle: true, lid: true, battery: false });
  expect(awake.line).toEqual({ why: "1 session is working", lid: "You can close the lid.", trouble: null });
  await look({ ...WORKING, working: 3 });
  expect(awake.line!.why).toBe("3 sessions are working");

  await look(NOTHING, 1);
  expect(held()).toEqual({ idle: true, lid: true, battery: false });
  expect(awake.line).toEqual({ why: "the last session has just finished", lid: "It still sleeps when you close the lid.", trouble: null });
  await look(NOTHING, 2);
  expect(held()).toEqual({ idle: false, lid: false, battery: false });
  expect(awake.line).toBeNull();
});

test("a wake-up or a usage reset keeps a closed Mac awake only in the hour before it", async () => {
  const { awake, look, held } = setup();
  const wakeUp: Work = { ...NOTHING, next: { at: START + 5 * 60 * MINUTE, what: "wake-up" } };
  await look(wakeUp);
  expect(held()).toEqual({ idle: true, lid: false, battery: false });
  expect(awake.line).toEqual({ why: "a wake-up is due at Tue 03:00", lid: "With the lid closed it sleeps until shortly before that.", trouble: null });
  await look(wakeUp, 3 * 60);
  expect(held().lid).toBe(false);
  await look(wakeUp, 60);
  expect(held().lid).toBe(true);
  expect(awake.line!.lid).toBe("You can close the lid.");

  const usage = setup();
  await usage.look({ ...NOTHING, next: { at: START + 30 * MINUTE, what: "usage" } });
  expect(usage.held().lid).toBe(true);
  expect(usage.awake.line!.why).toBe("usage is back at 22:30");
});

test("during a long wait the page follows the Mac being unplugged and plugged in again", async () => {
  for (const what of ["wake-up", "usage"] as const) {
    const { awake, look, state } = setup();
    const wait: Work = { ...NOTHING, next: { at: START + 10 * 60 * MINUTE, what } };
    await look(wait);
    expect(awake.line!.lid).toBe("With the lid closed it sleeps until shortly before that.");

    state.power = ON_BATTERY;
    await look(wait, 1);
    expect(awake.line!.lid).toBe("On battery, it sleeps through that with the lid closed, until you plug it in or open it.");
    await look(wait, 6 * 60);
    expect(awake.line!.lid).toBe("On battery, it sleeps through that with the lid closed, until you plug it in or open it.");

    state.power = ON_AC;
    await look(wait, 1);
    expect(awake.line!.lid).toBe("With the lid closed it sleeps until shortly before that.");

    state.power = null;
    await look(wait, 1);
    expect(awake.line!.lid).toBeNull();
  }
});

test("on battery the page says that a closed Mac sleeps through what comes next, and never promises more than it can", async () => {
  const later: Work = { ...NOTHING, next: { at: START + 5 * 60 * MINUTE, what: "usage" } };
  const soon: Work = { ...NOTHING, next: { at: START + 30 * MINUTE, what: "usage" } };
  const asleep = "it sleeps through that with the lid closed, until you plug it in or open it.";
  const off = setup(ON_BATTERY);
  for (const wait of [later, soon]) {
    await off.look(wait);
    expect(off.awake.line!.lid).toBe(`On battery, ${asleep}`);
  }

  const allowed = setup(ON_BATTERY, { onBattery: true, batteryFloor: 40 });
  await allowed.look(later);
  expect(allowed.held().battery).toBe(false);
  expect(allowed.awake.line!.lid).toBe("On battery it may sleep through that with the lid closed.");
  await allowed.look(soon);
  expect(allowed.awake.line!.lid).toBe("You can close the lid until the battery is below 40%.");
  allowed.state.power = { ...ON_BATTERY, battery: 39 };
  for (const wait of [soon, later]) {
    await allowed.look(wait, 1);
    expect(allowed.awake.line!.lid).toBe(`The battery is below 40%, so ${asleep}`);
  }

  const never = setup(ON_BATTERY, { keepAwake: false });
  await never.look(later);
  expect(never.awake.line!.lid).toBe("It still sleeps when you close the lid.");
});

test("a session that waits for the user, or a terminal nobody uses, keeps only an open Mac awake", async () => {
  for (const [work, why] of [
    [{ ...NOTHING, waitingOnUser: 1 }, "a session waits for you"],
    [{ ...NOTHING, quietTerminals: 2 }, "2 terminals are open"],
  ] as const) {
    const { awake, look, held } = setup();
    await look(WORKING);
    await look(work, 1);
    expect(awake.line!.lid).toBe("It still sleeps when you close the lid.");
    await look(work, 2);
    expect(held()).toEqual({ idle: true, lid: false, battery: false });
    expect(awake.line).toEqual({ why, lid: "It still sleeps when you close the lid.", trouble: null });
  }
});

test("on battery the sleep switch stays alone unless the user allows it", async () => {
  const { awake, look, held } = setup(ON_BATTERY);
  await look(WORKING);
  expect(held()).toEqual({ idle: true, lid: true, battery: false });
  expect(awake.line!.lid).toBe("On battery, closing the lid stops the work.");
});

test("allowed on battery, the Mac's sleep is off down to the floor", async () => {
  const { awake, look, held, state } = setup(ON_BATTERY, { onBattery: true, batteryFloor: 40 });
  await look(WORKING);
  expect(held().battery).toBe(true);
  expect(awake.line!.lid).toBe("You can close the lid until the battery is below 40%.");

  state.power = { ...ON_BATTERY, battery: 40 };
  await look(WORKING, 1);
  expect(held().battery).toBe(true);
  state.power = { ...ON_BATTERY, battery: 39 };
  await look(WORKING, 1);
  expect(held()).toEqual({ idle: true, lid: true, battery: false });
  expect(awake.line!.lid).toBe("The battery is below 40%, so closing the lid stops the work.");
});

test("the sleep switch goes back when the Mac is plugged in, when the work ends and when macOS stops answering", async () => {
  for (const change of ["plugged in", "done", "no answer"]) {
    const { look, battery, state } = setup(ON_BATTERY, { onBattery: true });
    await look(WORKING);
    expect(battery.started).toHaveLength(1);
    if (change === "plugged in") state.power = ON_AC;
    if (change === "no answer") state.power = null;
    await look(change === "done" ? NOTHING : WORKING, 3);
    expect([change, battery.started[0]!.killed]).toEqual([change, true]);
  }
});

test("KerfL leaves sleep alone that somebody else switched off", async () => {
  const { awake, look, battery } = setup({ ...ON_BATTERY, sleepOff: true }, { onBattery: true });
  await look(WORKING);
  expect(battery.started).toHaveLength(0);
  expect(awake.line!.lid).toContain("You can close the lid");
});

test("when macOS refuses the switch, KerfL says so and does not try again for a while", async () => {
  const { awake, look, battery } = setup(ON_BATTERY, { onBattery: true });
  await look(WORKING);
  battery.started[0]!.end(REFUSED);
  await Bun.sleep(0);
  await look(WORKING, 1);
  expect(battery.started).toHaveLength(1);
  expect(awake.line!.lid).toBe("On battery KerfL needs sudo without a password for pmset, so for now closing the lid stops the work.");
  await look(WORKING, 10);
  expect(battery.started).toHaveLength(2);
});

test("sleep that an earlier KerfL left switched off is switched on again, and the user hears when that fails", async () => {
  const { awake, look, state } = setup();
  await look(NOTHING);
  expect(state.undone).toBe(0);
  state.left = true;
  await look(NOTHING);
  expect(state.undone).toBe(1);
  expect(awake.line).toBeNull();

  const log = spyOn(console, "error").mockImplementation(() => {});
  Object.assign(state, { left: true, undoes: false });
  await look(NOTHING, 1);
  expect(awake.line).toEqual({ why: null, lid: null, trouble: expect.stringContaining("sudo pmset -a disablesleep 0") });
  await look(NOTHING, 1);
  expect(state.undone).toBe(2);
  state.undoes = true;
  await look(NOTHING, 10);
  expect(awake.line).toBeNull();
  log.mockRestore();
});

test("turned off, only an open Mac is kept awake, and a Mac without a battery has no lid to speak of", async () => {
  const off = setup(ON_AC, { keepAwake: false });
  await off.look(WORKING);
  expect(off.held()).toEqual({ idle: true, lid: false, battery: false });
  expect(off.awake.line!.lid).toBe("It still sleeps when you close the lid.");

  const desktop = setup({ onAc: true, battery: null, sleepOff: false });
  await desktop.look(WORKING);
  expect(desktop.awake.line).toEqual({ why: "1 session is working", lid: null, trouble: null });
});

test("everything is let go when KerfL stops, and a late answer from macOS takes nothing back", async () => {
  const { awake, look, held, battery } = setup(ON_BATTERY, { onBattery: true });
  await look(WORKING);
  awake.release();
  expect(held()).toEqual({ idle: false, lid: false, battery: false });

  const late = setup(ON_BATTERY, { onBattery: true });
  late.awake.look(WORKING, START);
  late.awake.release();
  await Bun.sleep(0);
  expect(late.battery.started).toHaveLength(0);
  awake.look(WORKING, START);
  expect(battery.started).toHaveLength(1);
});

test("the page is told only when what it says changes", async () => {
  const { look, state } = setup();
  await look(WORKING);
  const { changes } = state;
  await look(WORKING, 1);
  await look(WORKING, 1);
  expect(state.changes).toBe(changes);
  await look({ ...WORKING, working: 2 });
  expect(state.changes).toBe(changes + 1);
});

test("config.json chooses about the closed lid, and a value KerfL cannot use changes nothing", () => {
  expect(readLidClosed(undefined)).toEqual({ keepAwake: true, onBattery: false, batteryFloor: 30 });
  expect(readLidClosed({ keepAwake: false, onBattery: true, batteryFloor: 55 })).toEqual({ keepAwake: false, onBattery: true, batteryFloor: 55 });
  const log = spyOn(console, "error").mockImplementation(() => {});
  expect(readLidClosed({ keepAwake: "no", onBattery: "yes", batteryFloor: 5 })).toEqual({ keepAwake: true, onBattery: false, batteryFloor: 30 });
  expect(log.mock.calls.map(([line]) => line)).toEqual([
    "config.json: lidClosed.keepAwake has to be true or false. KerfL uses true.",
    "config.json: lidClosed.onBattery has to be true or false. KerfL uses false.",
    "config.json: lidClosed.batteryFloor has to be a number from 10 to 100. KerfL uses 30.",
  ]);
  log.mockRestore();
});
