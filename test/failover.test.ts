import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { Engine } from "../src/server/engine.ts";
import { Store } from "../src/server/store.ts";

/**
 * Runs the real engine and Claude driver against a stand-in `claude` program. On account A it answers, leaves a
 * background task running, and has its next request rejected for usage, with the lines Claude Code 2.1.353 printed
 * for a real rejection. It then stays up as Claude Code does, until it is told to stop. On account B it answers all
 * the messages that wait together at once, and echoes each only when it has an id, as Claude Code does. The run on B
 * must carry `--allow-account-switch`, without which Claude Code 2.1.341 and later refuses another account's conversation.
 */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ account: process.env.FAKE_ACCOUNT, ...entry }) + "\\n");
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
const say = (text) => out({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text }] } });
const reject = (origin) => {
  const text = "You've hit your weekly limit · resets Dec 23 at 1pm (Europe/Paris)";
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 4102444800, rateLimitType: "seven_day" } });
  out({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] }, error: "rate_limit" });
  out({ type: "result", subtype: "success", is_error: true, result: text, ...(origin ? { origin } : {}) });
};
process.on("SIGTERM", () => { log({ ended: "SIGTERM" }); process.exit(143); });
const onA = process.env.FAKE_ACCOUNT === "a";
const waiting = [];
const answer = () => {
  const read = waiting.splice(0);
  log({ read: read.map((message) => message.message.content), switchAllowed: process.argv.includes("--allow-account-switch") });
  const echoed = read.every((message) => message.uuid) ? read : read.slice(-1);
  for (const { uuid, message } of echoed) out({ type: "user", isReplay: true, uuid, message });
  if (onA) {
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }, { task_id: "b2" }] });
    say("Started two watchers.");
    out({ type: "result", subtype: "success", is_error: false, result: "Started two watchers." });
    setTimeout(() => {
      out({ type: "system", subtype: "task_notification", task_id: "b1", status: "completed" });
      out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b2" }] });
      say("One watcher is done; reading it.");
      setTimeout(() => reject({ kind: "task-notification" }), 100);
    }, 50);
  } else {
    say("Carried on.");
    out({ type: "result", subtype: "success", is_error: false, result: "Carried on." });
  }
};
let buffer = "";
for await (const chunk of process.stdin) {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
    if (waiting.push(JSON.parse(buffer.slice(0, at))) === 1) setTimeout(answer, 50);
    buffer = buffer.slice(at + 1);
  }
}
if (onA) await new Promise((resolve) => setTimeout(resolve, 60000));
`;

const dir = mkdtempSync(join(tmpdir(), "kerfl-failover-"));
const realPath = process.env.PATH;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

test("a turn whose account runs out while a background task is alive moves to the next account by itself", async () => {
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE);
  chmodSync(join(dir, "claude"), 0o755);
  process.env.PATH = `${dir}:${realPath}`;
  const log = join(dir, "log.jsonl");
  const account = (id: string) => ({ id, vendor: "claude" as const, label: id, configDir: join(dir, id), env: { FAKE_LOG: log, FAKE_ACCOUNT: id } });
  const config: Config = { port: 0, accounts: [account("a"), account("b")] };
  const store = new Store(":memory:");
  const engine = new Engine(store, config, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined, adoptSession: async () => true } });
  const session = store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "a", model: null, access: "auto" });

  const child = store.createSession({ title: "Audit", cwd: dir, vendor: "claude", accountId: "a", model: null, access: "auto", parentId: session.id });

  engine.subscribe(session.id, (event) => {
    if (event.kind === "agent" && event.event.type === "text" && event.event.text.startsWith("One watcher")) engine.sendBetween(child.id, session.id, "the audit is clean");
  });

  const turn = engine.send(session.id, "watch the release");
  const settled = await Promise.race([turn.then(() => true), Bun.sleep(5000).then(() => false)]);
  if (!settled) engine.stop(session.id);

  expect(settled).toBe(true);
  expect(store.requireSession(session.id).accountId).toBe("b");
  const steps = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { account: string; read?: string[]; ended?: string; switchAllowed?: boolean });
  expect(steps.map((step) => `${step.account}: ${step.ended ?? "read"}`)).toEqual(["a: read", "a: SIGTERM", "b: read"]);
  expect(steps[0]!.switchAllowed).toBe(false);
  expect(steps[2]!.switchAllowed).toBe(true);
  const [resumed, report] = steps[2]!.read!;
  expect(resumed).toContain("cut off before it finished");
  expect(resumed).toContain("1 background task running, which stopped with it");
  expect(resumed).not.toContain("watch the release");
  expect(report).toContain("the audit is clean");
  expect(store.listMessages(session.id).map((message) => `${message.role}: ${message.text.replace(/until .*?\. /, "until later. ")}`)).toEqual([
    "user: watch the release",
    "assistant: Started two watchers.",
    "assistant: One watcher is done; reading it.",
    "system: a is out of usage until later. Continuing on b.",
    `note: [Message from the sub-session "Audit"]\nthe audit is clean`,
    "assistant: Carried on.",
  ]);
}, 15000);
