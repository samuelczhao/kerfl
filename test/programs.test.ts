/** Runs a small program of its own, compiled into the temp folder, and asks macOS which program each process runs. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLE, programOf } from "../src/server/programs.ts";

const canRun = process.platform === "darwin" && Bun.which("cc") !== null;
const folder = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-programs-")));
const tool = join(folder, "tool");
const other = join(folder, "other");
const running: Bun.Subprocess[] = [];

/** Says "ready", then at each line it reads starts the program named by its first argument in its own place. */
const SOURCE = `
#include <stdio.h>
#include <unistd.h>
int main(int count, char **args) {
  char line[8];
  puts("ready"); fflush(stdout);
  if (read(0, line, sizeof line) > 0 && count > 1) execv(args[1], args + 1);
  return 0;
}`;

/** Starts a program and waits until it says that it runs; `next` has it start the following one in its place. */
async function start(...command: string[]) {
  const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe" });
  running.push(proc);
  const said = proc.stdout.getReader();
  await said.read();
  return {
    pid: proc.pid,
    async next() {
      proc.stdin.write("\n");
      proc.stdin.flush();
      await said.read();
    },
    async quit() {
      proc.kill("SIGKILL");
      await proc.exited;
    },
  };
}

beforeAll(() => {
  if (!canRun) return;
  writeFileSync(join(folder, "tool.c"), SOURCE);
  const compiled = Bun.spawnSync(["cc", "-o", tool, join(folder, "tool.c")]);
  if (!compiled.success) throw new Error(String(compiled.stderr));
  copyFileSync(tool, other);
});

afterAll(() => {
  for (const proc of running) proc.kill("SIGKILL");
  rmSync(folder, { recursive: true, force: true });
});

test.if(canRun)("each run of a program is its own, and a link to it does not hide which file runs", async () => {
  symlinkSync(tool, join(folder, "link"));
  const [first, second, linked] = [await start(tool), await start(tool), await start(join(folder, "link"))];
  const found = [first, second, linked].map(({ pid }) => programOf(pid));
  expect(found.map((program) => program?.path)).toEqual([tool, tool, tool]);
  expect(new Set(found.map((program) => program?.run)).size).toBe(3);
  expect(programOf(first.pid)).toEqual(found[0]!);
});

test.if(canRun)("a program that starts another one in its place, or itself once more, is another run in the same process", async () => {
  const proc = await start(tool, other, other);
  const before = programOf(proc.pid);
  await proc.next();
  const replaced = programOf(proc.pid);
  await proc.next();
  const again = programOf(proc.pid);
  expect([before, replaced, again].map((program) => program?.path)).toEqual([tool, other, other]);
  expect(new Set([before, replaced, again].map((program) => program?.run)).size).toBe(3);
});

test.if(canRun)("a file put in the place of a running program's own does not pass as that program", async () => {
  const path = join(folder, "replaced");
  copyFileSync(tool, path);
  const old = await start(path);
  const before = programOf(old.pid);
  expect(before?.path).toBe(path);
  copyFileSync(other, join(folder, "new"));
  renameSync(join(folder, "new"), path);
  const fresh = programOf((await start(path)).pid);
  expect(fresh?.path).toBe(path);
  expect(fresh?.run).not.toBe(before?.run);
});

test.if(canRun)("a process that has quit, or never was, runs no program", async () => {
  const proc = await start(tool);
  await proc.quit();
  expect(programOf(proc.pid)).toBeNull();
  expect(programOf(2 ** 30)).toBeNull();
});

test.if(canRun)("macOS says who signed what runs: Apple, or nobody it knows, whatever id the signature has", async () => {
  const sleeping = Bun.spawn(["/bin/sleep", "30"]);
  running.push(sleeping);
  expect(programOf(sleeping.pid)).toMatchObject({ signer: APPLE, signedAs: "com.apple.sleep" });

  const pretender = join(folder, "pretender");
  copyFileSync(tool, pretender);
  const signing = Bun.spawnSync(["codesign", "--force", "--sign", "-", "--identifier", "com.apple.Terminal", pretender]);
  if (!signing.success) throw new Error(String(signing.stderr));
  const [original, copy] = [programOf((await start(tool)).pid)!, programOf((await start(pretender)).pid)!];
  expect(copy).toMatchObject({ signer: null, signedAs: "com.apple.Terminal" });
  expect(original.signer).toBeNull();
  expect(original.build).toMatch(/^[0-9a-f]{32}$/);
  expect(copy.build).toBe(original.build);
});

test.if(canRun)("the kernel says where a program was started, by a link too, and where it was told to be", async () => {
  const started = join(folder, "started");
  symlinkSync(tool, started);
  expect(programOf((await start(tool)).pid)).toMatchObject({ path: tool, places: [tool] });
  expect(programOf((await start(started)).pid)).toMatchObject({ path: tool, places: [started] });
  const app = join(folder, "Told.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  const told = (path: string) => start("/usr/bin/env", `CFProcessPath=${path}`, tool);
  expect(programOf((await told(join(app, "Contents", "MacOS", "told"))).pid)).toMatchObject({ path: tool, places: [tool, app] });
  // Nobody can say where these lead: nothing is there, or it depends on the folder it was started from.
  for (const path of [join(folder, "gone"), "tool"]) expect(programOf((await told(path)).pid)).toMatchObject({ places: [tool, ""] });
});
