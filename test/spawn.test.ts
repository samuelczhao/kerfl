import { expect, test } from "bun:test";
import { runLines } from "../src/server/spawn.ts";

test("a run that reports it has finished returns at once, without waiting for the process to exit", async () => {
  const lines: string[] = [];
  const started = Date.now();
  const exit = await runLines({
    cmd: ["sh", "-c", "echo working; echo result; sleep 5; echo late"],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "" },
    stdin: "",
    signal: new AbortController().signal,
    onLine: (line) => lines.push(line),
    finished: () => lines.includes("result"),
  });

  expect(Date.now() - started).toBeLessThan(2000);
  expect(lines).toEqual(["working", "result"]);
  expect(exit.exitCode).toBe(0);
});

test("without a finish signal, a run reads every line and waits for the exit", async () => {
  const lines: string[] = [];
  const exit = await runLines({
    cmd: ["sh", "-c", "echo one; echo two; exit 3"],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "" },
    stdin: "",
    signal: new AbortController().signal,
    onLine: (line) => lines.push(line),
  });

  expect(lines).toEqual(["one", "two"]);
  expect(exit.exitCode).toBe(3);
});
