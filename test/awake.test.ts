import { expect, test } from "bun:test";
import { KeepAwake } from "../src/server/awake.ts";

function fakeHolders() {
  const started: { killed: boolean; end(): void }[] = [];
  const start = () => {
    let end = () => {};
    const exited = new Promise<void>((resolve) => (end = resolve));
    const holder = { killed: false, exited, end, kill: () => (holder.killed = true) };
    started.push(holder);
    return holder;
  };
  return { started, start };
}

test("holds the Mac awake once while busy and lets go when the work ends", () => {
  const { started, start } = fakeHolders();
  const awake = new KeepAwake(start);
  awake.set(true);
  awake.set(true);
  expect(started).toHaveLength(1);
  expect(awake.on).toBe(true);

  awake.set(false);
  expect(started[0]!.killed).toBe(true);
  expect(awake.on).toBe(false);

  awake.set(true);
  expect(started).toHaveLength(2);
});

test("takes hold again when the holder ended on its own", async () => {
  const { started, start } = fakeHolders();
  const awake = new KeepAwake(start);
  awake.set(true);
  started[0]!.end();
  await Bun.sleep(0);
  expect(awake.on).toBe(false);
  awake.set(true);
  expect(started).toHaveLength(2);
});

test("does nothing where there is no way to hold the machine awake", () => {
  const awake = new KeepAwake(() => null);
  awake.set(true);
  expect(awake.on).toBe(false);
});
