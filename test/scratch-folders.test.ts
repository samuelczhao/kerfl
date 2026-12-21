import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import type { Access } from "../src/server/types.ts";

/** A stand-in `claude` that writes down the arguments it was started with and answers the first message. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
for await (const chunk of process.stdin) {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "native-1" }) + "\\n");
  break;
}
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-scratch-"));
const realPath = process.env.PATH;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

test("every Claude turn may use the system's temp folders, where skills leave workflow scripts", async () => {
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE);
  chmodSync(join(dir, "claude"), 0o755);
  process.env.PATH = `${dir}:${realPath}`;
  const log = join(dir, "args.jsonl");
  const turn = (access: Access, planOnly = false) =>
    claudeDriver.runTurn({
      prompt: "review the branch",
      cwd: dir,
      account: { id: "a", vendor: "claude", label: "a", configDir: join(dir, "a"), env: { FAKE_LOG: log } },
      nativeSessionId: null,
      forkNative: false,
      planOnly,
      model: null,
      effort: null,
      access,
      toolServerUrl: null,
      signal: new AbortController().signal,
      onEvent: () => {},
    });

  for (const access of ["auto", "edit", "ask"] as const) expect((await turn(access)).outcome.status).toBe("ok");
  await turn("ask", true);

  const added = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as string[]).flatMap((arg, index, args) => (args[index - 1] === "--add-dir" ? [arg] : [])));
  const expected = [...new Set([tmpdir(), "/tmp"])];
  expect(added).toEqual([expected, expected, expected, expected]);
}, 15000);
