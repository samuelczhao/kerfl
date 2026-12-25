/**
 * Compiles the Mac app's program and runs it with the flags that post a notification or tell of the permission and exit.
 * It runs from a bundle in the temp folder with an id of its own, which macOS refuses without asking the user, so
 * nothing shows on the screen and KerfL's own permission is not touched.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postThrough } from "../src/server/notices.ts";

const mac = join(import.meta.dir, "../mac");
const folder = mkdtempSync(join(tmpdir(), "kerfl-mac-notice-"));
const contents = join(folder, "KerfL Test.app", "Contents");
const program = join(contents, "MacOS", "KerfL");
const onMac = process.platform === "darwin" && Bun.which("swiftc") !== null;

function run(...command: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { timeout: 100_000 });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

beforeAll(() => {
  if (!onMac) return;
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  writeFileSync(join(contents, "Info.plist"), readFileSync(join(mac, "Info.plist"), "utf8").replaceAll("__VERSION__", "1").replace("app.kerfl.KerfL", "app.kerfl.test"));
  const compiled = run("swiftc", "-Onone", "-swift-version", "5", "-o", program, join(mac, "main.swift"), join(mac, "notice.swift"));
  if (compiled.exitCode !== 0) throw new Error(compiled.stderr);
  run("codesign", "--force", "--sign", "-", join(folder, "KerfL Test.app"));
}, 120_000);

afterAll(() => rmSync(folder, { recursive: true, force: true }));

test.if(onMac)("the app's program tells what macOS lets it do, and says the same when macOS refuses a notice", async () => {
  const status = run(program, "--notify-status");
  expect(status.exitCode).toBe(0);
  const lines = status.stdout.trim().split("\n");
  expect(lines.map((line) => line.split(":")[0])).toEqual(["authorization", "alerts", "sound", "notification center"]);
  const reason = lines[0]!.split(": ")[1]!;
  expect(["not determined", "denied"]).toContain(reason);
  const notice = { id: 1, sessionId: "s", title: "KerfL's test", text: "Nothing to do", at: 0 };
  expect(await postThrough(program)(notice)).toEqual({ reason, allowed: false });
});

test.if(onMac)("without a notice it says so and exits, and does not start the app", () => {
  for (const extra of [[], ["not JSON"], ["[1]"]]) expect(run(program, "--notify", ...extra)).toMatchObject({ exitCode: 2, stderr: "not a notice in JSON\n" });
});
