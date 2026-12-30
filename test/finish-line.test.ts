import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeDriver, parseVerdict } from "../src/server/drivers/claude.ts";
import { Engine, type EngineOptions } from "../src/server/engine.ts";
import { afterRound, judgedTranscript, MAX_ROUNDS, nextRoundText, parseFinishLine, saysBlocked } from "../src/server/finish-line.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, FinishEvidence, FinishVerdict, Message, ToolCall, TurnRequest, TurnResult } from "../src/server/types.ts";
import { stopEngines, untilStopped } from "./stop-engines.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B" },
    { id: "codex-a", vendor: "codex", label: "Codex A", configDir: "/nowhere/codex-a" },
  ],
};

const dir = mkdtempSync(join(tmpdir(), "kerfl-finish-"));
const realPath = process.env.PATH;
const engines: Engine[] = [];
afterAll(async () => {
  await stopEngines(engines);
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});

type Round = (request: TurnRequest, round: number) => TurnResult | Promise<TurnResult>;
const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });
const unmet = (missing: string): FinishVerdict => ({ met: false, missing });
const MET: FinishVerdict = { met: true, missing: "" };

/** An engine whose sub-sessions answer with `round` and whose judge gives `verdicts` in turn; the lead only takes notes. */
function setup(round: Round, verdicts: (FinishVerdict | null)[] = [], store = new Store(":memory:"), options: EngineOptions = {}) {
  const rounds: TurnRequest[] = [];
  const leadHeard: string[] = [];
  const judged: (FinishEvidence & { account: string })[] = [];
  const runTurn = async (request: TurnRequest): Promise<TurnResult> => {
    if (request.guidance?.includes("You are the lead session")) {
      leadHeard.push(request.prompt);
      return reply("noted");
    }
    rounds.push(request);
    return round(request, rounds.length);
  };
  const claude: Driver = {
    vendor: "claude",
    runTurn,
    judgeFinish: async (account, evidence) => {
      judged.push({ ...evidence, account: account.id });
      return verdicts.shift() ?? null;
    },
  };
  const engine = new Engine(store, config, { claude, codex: { vendor: "codex", runTurn } }, options);
  engines.push(engine);
  const lead = store.listSessions().find((session) => !session.parentId) ?? store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "claude-a", model: null, access: "auto" });
  return { store, engine, lead, rounds, leadHeard, judged };
}

type Context = ReturnType<typeof setup>;

async function call(ctx: Pick<Context, "engine" | "store" | "lead">, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const answer = (await handleMcp(ctx.engine, ctx.store, ctx.lead.id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return { text: answer.result.content[0]!.text, isError: Boolean(answer.result.isError) };
}

async function start(ctx: Context, args: Record<string, unknown>): Promise<string> {
  const { text, isError } = await call(ctx, "start_session", { title: "Fix it", prompt: "fix the bug", ...args });
  if (isError) throw new Error(text);
  return JSON.parse(text).session;
}

async function settle({ store, engine }: Pick<Context, "engine" | "store">): Promise<void> {
  for (let quiet = 0, tries = 0; quiet < 3; tries++) {
    if (tries > 5000) throw new Error("Timed out.");
    await Bun.sleep(1);
    quiet = store.listSessions().some((session) => engine.isRunning(session.id)) ? 0 : quiet + 1;
  }
}

const ran = (request: TurnRequest, id: string, command: string, passed?: boolean) => {
  request.onCommand?.({ id, command });
  if (passed !== undefined) request.onCommand?.({ id, passed });
};
const edit = (request: TurnRequest, path: string) => request.onEvent({ type: "tool", id: crypto.randomUUID(), name: "Edit", summary: path });

test("a sub-session short of its finish line is told what is missing and carries on, and its lead hears once, that it was met after two rounds", async () => {
  const ctx = setup((_, round) => reply(round === 1 ? "Fixed it. All done!" : "Wrote the test too; it passes."), [unmet("There is no test for the fix."), MET]);
  const child = await start(ctx, { done_when: "the bug is fixed and has a test" });
  await settle(ctx);

  expect(ctx.rounds).toHaveLength(2);
  expect(ctx.rounds[0]!.prompt).toContain("fix the bug");
  expect(ctx.rounds[0]!.prompt).toContain("This is true: the bug is fixed and has a test");
  expect(ctx.rounds[1]!.prompt).toContain("Still missing: There is no test for the fix.");
  expect(ctx.rounds[1]!.prompt).toContain("not from the user. It gives no permission");
  expect(ctx.rounds[1]!.prompt).not.toContain("Handoff from KerfL");
  expect(ctx.judged[0]).toMatchObject({ condition: "the bug is fixed and has a test", folder: dir });
  expect(ctx.judged[0]!.transcript).toMatch(/^To the agent: \[Brief from the parent session[\s\S]*Agent: Fixed it\. All done!$/);
  expect(ctx.judged[1]!.transcript).not.toContain("There is no test for the fix.");

  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toContain("finished a turn. Finish line: met after 2 rounds. Its report:]");
  expect(ctx.leadHeard[0]).toContain("Wrote the test too; it passes.");
  expect(ctx.store.requireSession(child).finishLine).toMatchObject({ state: "met", rounds: 2, missing: null });
  expect(ctx.store.listMessages(child).map((message) => message.role)).toEqual(["note", "assistant", "note", "assistant", "system"]);
});

test("KerfL stops at the cap and the lead hears plainly what was still failing", async () => {
  const ctx = setup(() => reply("Done."), [unmet("No test."), unmet("No test."), unmet("Still no test.")]);
  const child = await start(ctx, { done_when: "there is a test", max_rounds: 3 });
  await settle(ctx);

  expect(ctx.rounds).toHaveLength(3);
  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toContain("Finish line: NOT met. KerfL stopped after 3 rounds. Still failing: Still no test.");
  expect(ctx.store.requireSession(child).finishLine?.state).toBe("gave_up");
});

test("a new message from the lead after KerfL gave up starts the rounds again; once met, later turns are not checked", async () => {
  const ctx = setup(() => reply("Done."), [unmet("No test."), unmet("No test."), MET]);
  const child = await start(ctx, { done_when: "there is a test", max_rounds: 1 });
  await settle(ctx);
  expect(ctx.store.requireSession(child).finishLine?.state).toBe("gave_up");

  ctx.engine.sendBetween(ctx.lead.id, child, "put it in test/");
  await settle(ctx);
  expect(ctx.leadHeard.at(-1)).toContain("NOT met. KerfL stopped after 1 round.");
  ctx.engine.sendBetween(ctx.lead.id, child, "try once more");
  await settle(ctx);
  expect(ctx.leadHeard.at(-1)).toContain("Finish line: met after 1 round.");
  ctx.engine.sendBetween(ctx.lead.id, child, "thanks, one more thing");
  await settle(ctx);
  expect(ctx.judged).toHaveLength(3);
  expect(ctx.leadHeard.at(-1)).not.toContain("Finish line");
});

test("the check command counts only when the agent itself ran exactly it, it passed, and no work was edited after; KerfL never runs it", async () => {
  const marker = join(dir, "kerfl-ran-it");
  const command = `touch ${marker}`;
  const ctx = setup((request, round) => {
    if (round === 1) ran(request, "1", `${command} | tail`, true);
    if (round === 2) ran(request, "2", command, false);
    if (round === 3) {
      ran(request, "3", command, true);
      edit(request, join(dir, "src/fix.ts"));
    }
    if (round === 4) ran(request, "4", command);
    if (round === 5) {
      ran(request, "5", command, true);
      edit(request, "/elsewhere/notes.md");
    }
    return reply(`round ${round}`);
  }, [MET]);
  const child = await start(ctx, { check_command: command, done_when: "the fix is in", max_rounds: 6 });
  await settle(ctx);

  expect(ctx.rounds.slice(1).map((request) => request.prompt.match(/Still missing: The check command (.*?):/)?.[1])).toEqual([
    "was not run exactly as written in this round",
    "failed or was refused when it was last run",
    "passed, but files were edited after that, so it has to run again",
    "was started but was not seen to finish",
  ]);
  expect(ctx.judged).toHaveLength(1);
  expect(ctx.leadHeard[0]).toContain("Finish line: met after 5 rounds.");
  expect(ctx.store.requireSession(child).finishLine).toMatchObject({ state: "met", run: "passed" });
  expect(existsSync(marker)).toBe(false);
});

test("a pass from an earlier round does not count again, and an edit made while the command runs makes its pass stale", async () => {
  const ctx = setup((request, round) => {
    if (round === 1) ran(request, "1", "bun test", true);
    if (round === 3) {
      ran(request, "2", "bun test");
      edit(request, "src/fix.ts");
      request.onCommand?.({ id: "2", passed: true });
    }
    return reply("ok");
  }, [unmet("Not all of it.")]);
  await start(ctx, { check_command: "bun test", done_when: "all of it", max_rounds: 3 });
  await settle(ctx);

  expect(ctx.rounds[2]!.prompt).toContain("was not run exactly as written in this round");
  expect(ctx.leadHeard[0]).toContain("NOT met. KerfL stopped after 3 rounds. Still failing: The check command passed, but files were edited after that");
});

test("a sub-session that says it is blocked reports at once, and the lead's answer carries it on with the count kept", async () => {
  const ctx = setup((_, round) => reply(round === 1 ? "I looked around.\n\n**BLOCKED:** which region?" : "Done in us-east-1."), [unmet("Nothing is deployed."), MET]);
  const child = await start(ctx, { done_when: "the preview is up" });
  await settle(ctx);

  expect(ctx.rounds).toHaveLength(1);
  expect(ctx.leadHeard[0]).toContain("Finish line: not met yet, after 1 of 5 rounds. The sub-session says it is blocked");
  expect(ctx.leadHeard[0]).toContain("which region?");
  ctx.engine.sendBetween(ctx.lead.id, child, "us-east-1");
  await settle(ctx);
  expect(ctx.leadHeard.at(-1)).toContain("Finish line: met after 2 rounds.");
});

test("a condition is judged on everything said to and by the agent and its steps, in order, with the brief kept when it gets long", () => {
  const message = (seq: number, role: Message["role"], text: string): Message => ({ seq, role, vendor: null, accountId: null, text, createdAt: 0 });
  const step = (afterSeq: number, summary: string, result: string | null, ok: boolean | null): ToolCall => ({ id: afterSeq, callId: null, parentCallId: null, afterSeq, name: "Bash", summary, title: null, change: null, result, ok, createdAt: 0 });
  const line = afterRound(parseFinishLine({ doneWhen: "the word is written" })!, "No word yet.");
  const messages = [
    message(1, "note", "Write the word I pick."),
    message(2, "assistant", "BLOCKED: which word?"),
    message(3, "system", "Switched."),
    message(4, "note", `${nextRoundText(line, dir)}\n\n[Message from the parent session "Lead"]\nThe word is teal.`),
    message(5, "assistant", "Written."),
  ];
  const steps = [step(4, "cat word.txt", "teal", true), step(4, "false", "Exit code 1", false), step(4, "sleep 99", null, null)];
  expect(judgedTranscript(messages, steps).split("\n\n")).toEqual([
    "To the agent: Write the word I pick.",
    "Agent: BLOCKED: which word?",
    'To the agent: [Message from the parent session "Lead"]\nThe word is teal.',
    "Step, Bash: cat word.txt\nPrinted: teal",
    "Step, Bash: false\nPrinted: failed: Exit code 1",
    "Step, Bash: sleep 99\nPrinted: (no result)",
    "Agent: Written.",
  ]);

  const long = judgedTranscript([messages[0]!, ...Array.from({ length: 12 }, (_, index) => message(index + 6, "assistant", `${index} ${"x".repeat(3900)}`))], []);
  expect(long.length).toBeLessThanOrEqual(24_002);
  expect(long.startsWith("To the agent: Write the word I pick.")).toBe(true);
  expect(long).toContain("Agent: 11 x");
  expect(long).not.toContain("Agent: 0 x");
});

test("only a line that names what is needed counts as blocked", () => {
  for (const reply of ["BLOCKED: which region?", "Done so far.\n\n**BLOCKED:** the deploy was refused", "- BLOCKED: nodejs is missing"]) expect(saysBlocked(reply)).toBe(true);
  for (const reply of ["BLOCKED: none.", "**BLOCKED:** nothing", "I was blocked: by the lock", "Not BLOCKED: fine"]) expect(saysBlocked(reply)).toBe(false);
});

test("the condition is judged on the session's own account first, then on another, and the report says so when none can", async () => {
  const ctx = setup(() => reply("Done."), [null, MET]);
  await start(ctx, { done_when: "it is done" });
  await settle(ctx);
  expect(ctx.judged.map((entry) => entry.account)).toEqual(["claude-a", "claude-b"]);
  expect(ctx.leadHeard[0]).toContain("met after 1 round.");

  const child = await start(ctx, { title: "Second", done_when: "it is done" });
  await settle(ctx);
  expect(ctx.leadHeard.at(-1)).toContain("Finish line: could not be checked after round 1, because no account could judge it.");
  expect(ctx.store.requireSession(child).finishLine?.state).toBe("unchecked");
});

test("the finish line is not checked while the sub-session waits on its own sub-sessions, or in a turn the user started", async () => {
  let release = () => {};
  const ctx = setup(async (request) => {
    if (request.prompt.includes("dig deeper")) await new Promise<void>((resolve) => (release = resolve));
    if (request.prompt.includes("fix the bug")) await ctx.engine.startChild(ctx.store.listChildren(ctx.lead.id)[0]!.id, { title: "Helper", prompt: "dig deeper" });
    return reply("ok");
  }, [MET]);
  const child = await start(ctx, { done_when: "it is done" });
  for (let tries = 0; ctx.leadHeard.length === 0 && tries < 2000; tries++) await Bun.sleep(1);
  expect(ctx.leadHeard[0]).toContain("Not checked yet: its own sub-sessions are still working.");
  expect(ctx.judged).toHaveLength(0);

  await ctx.engine.send(child, "how is it going?");
  expect(ctx.judged).toHaveLength(0);
  release();
  await settle(ctx);
  expect(ctx.leadHeard.at(-1)).toContain("Finish line: met after 1 round.");
});

test("what the user queued during a round goes into the next one, with its files, ahead of the finish line", async () => {
  const picture = { name: "a.png", mediaType: "image/png" as const, path: "/tmp/a.png" };
  let child = "";
  const ctx = setup(async (request, round) => {
    if (round === 1) {
      await Bun.sleep(5);
      await ctx.engine.send(child, "use the blue one", [picture]);
    }
    return reply("ok");
  }, [unmet("No colour."), MET]);
  child = await start(ctx, { done_when: "it has a colour", vendor: "codex" });
  await settle(ctx);

  expect(ctx.rounds).toHaveLength(2);
  expect(ctx.rounds[1]!.prompt.startsWith("use the blue one\n\n[Finish line checked by KerfL")).toBe(true);
  expect(ctx.rounds[1]!.attachments).toEqual([picture]);
  expect(ctx.engine.queuedMessages(child).map(({ text }) => text)).toEqual([]);
  expect(ctx.leadHeard).toHaveLength(1);
});

test("stopping a sub-session while its finish line is being judged ends it there, and the report says the line is not met", async () => {
  const ctx = setup(() => reply("Done."));
  const judge = ctx.engine["drivers"].claude!;
  judge.judgeFinish = (_, __, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)));
  const child = await start(ctx, { done_when: "it is done" });
  await Bun.sleep(10);
  expect(ctx.engine.isRunning(child)).toBe(true);
  ctx.engine.stop(child);
  await settle(ctx);
  expect(ctx.rounds).toHaveLength(1);
  expect(ctx.leadHeard[0]).toContain("was stopped by the user. Finish line: not met yet, after 0 of 5 rounds.");
});

test("a finish line and its count survive a restart in the middle of a round", async () => {
  const path = join(dir, "restart.sqlite");
  const first = setup((request, round) => (round === 1 ? reply("Half done.") : untilStopped(request)), [unmet("The other half.")], new Store(path));
  const child = await start(first, { done_when: "both halves are done", check_command: "" });
  for (let tries = 0; first.rounds.length < 2 && tries < 2000; tries++) await Bun.sleep(1);

  const second = setup(() => reply("Both halves done."), [MET], new Store(path));
  expect(second.store.requireSession(child).finishLine).toMatchObject({ state: "open", rounds: 1, missing: "The other half." });
  second.engine.recoverAfterRestart();
  await settle(second);
  expect(second.rounds[0]!.prompt).toContain("cut off before it finished");
  expect(second.leadHeard[0]).toContain("Finish line: met after 2 rounds.");
});

test("a round that waits for usage goes on with that round's own prompt after a restart, and what the command did before still counts", async () => {
  const path = join(dir, "usage.sqlite");
  const options: EngineOptions = { usageWait: { marginMs: 5, stepMs: 1000, retryMs: [20], budgetMs: 60 * 60 * 1000 } };
  const outOfUsage = (text: string): TurnResult => ({ outcome: { status: "limit", resetsAt: (Date.now() + 300) / 1000, detail: "limit" }, nativeSessionId: "native", text });
  const first = setup(
    (request, round) => {
      if (round === 1) return reply("Half done.");
      if (round === 2) ran(request, "1", "bun test", true);
      return outOfUsage(round === 2 ? "Tests pass." : "");
    },
    [],
    new Store(path),
    options,
  );
  const child = await start(first, { check_command: "bun test" });
  for (let tries = 0; first.engine.activity(child) !== "waiting_for_usage" && tries < 2000; tries++) await Bun.sleep(1);
  expect(first.store.listOpenTurns()[0]!.usageWait!.prompt).toContain("after round 1 of 5: not met");

  const second = setup(() => reply("Wrote it up."), [], new Store(path), options);
  second.engine.recoverAfterRestart();
  await settle(second);
  expect(second.rounds).toHaveLength(1);
  expect(second.leadHeard.at(-1)).toContain("Finish line: met after 2 rounds.");
});

test("a sub-session that set itself a wake-up is left alone until then, and one KerfL gave up on gets no new rounds from it", async () => {
  const ctx = setup((_, round) => {
    if (round < 3) ctx.engine.wakeMe(ctx.store.listChildren(ctx.lead.id)[0]!.id, 5, "look at CI");
    return reply("BLOCKED: CI is still running.");
  }, [unmet("CI has not passed."), unmet("CI has not passed.")]);
  const child = await start(ctx, { done_when: "CI is green", max_rounds: 2 });
  await settle(ctx);
  expect(ctx.rounds).toHaveLength(1);
  expect(ctx.leadHeard[0]).toContain("Finish line: not met yet, after 1 of 2 rounds. The sub-session has set itself a wake-up and goes on then. CI has not passed.");

  ctx.engine.lookAfterSessions(Date.now() + 6 * 60_000);
  await settle(ctx);
  expect(ctx.rounds).toHaveLength(2);
  expect(ctx.leadHeard[1]).toContain("Finish line: NOT met. KerfL stopped after 2 rounds.");

  ctx.engine.lookAfterSessions(Date.now() + 6 * 60_000);
  await settle(ctx);
  expect(ctx.rounds).toHaveLength(3);
  expect(ctx.judged).toHaveLength(2);
  expect(ctx.leadHeard[2]).not.toContain("Finish line");
  expect(ctx.store.requireSession(child).finishLine).toMatchObject({ state: "gave_up", rounds: 2 });
});

test("a finish line that could never be shown or read is refused before anything starts", async () => {
  const ctx = setup(() => reply("ok"));
  const refusal = async (args: Record<string, unknown>) => (await call(ctx, "start_session", { title: "T", prompt: "p", ...args })).text;
  expect(await refusal({ max_rounds: 3 })).toContain("max_rounds needs a finish line");
  expect(await refusal({ done_when: "x", max_rounds: MAX_ROUNDS + 1 })).toBe(`max_rounds must be a whole number from 1 to ${MAX_ROUNDS}.`);
  expect(await refusal({ check_command: "a\nb" })).toBe("check_command must be one command line.");
  ctx.store.updateSession(ctx.lead.id, { access: "read" });
  expect(await refusal({ check_command: "bun test" })).toContain("read only mode and cannot run a check_command");
  delete ctx.engine["drivers"].claude!.judgeFinish;
  expect(await refusal({ done_when: "x" })).toBe("No account here can judge done_when. Use check_command.");
  expect(ctx.store.listChildren(ctx.lead.id)).toEqual([]);
});

test("a judge's answer is read only when it is a clear yes or no", () => {
  expect(parseVerdict('```json\n{"met": true, "missing": "x"}\n```')).toEqual(MET);
  expect(parseVerdict('{"met": false, "missing": " No test. "}')).toEqual(unmet("No test."));
  expect(parseVerdict('{"met": false}')).toEqual(unmet("The condition is not shown to be met."));
  expect(parseVerdict('{"met": "yes"}')).toBeNull();
  expect(parseVerdict("It looks done.")).toBeNull();
});

/**
 * A stand-in `claude` that prints what Claude Code 2.1.355 printed for the same steps. As the judge it finds the
 * condition met. As a sub-session it first runs a `test -f` that exits 1, which Claude Code does not mark as an error;
 * its second round is cut off on account A for usage; on account B the command passes.
 */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const account = process.env.FAKE_ACCOUNT;
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ account, ...entry }) + "\\n");
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
const say = (text) => out({ type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "text", text }] } });
const end = (text) => { say(text); out({ type: "result", subtype: "success", is_error: false, result: text }); };
const run = (id, command, details) => {
  out({ type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "(Bash completed with no output)" }] }, tool_use_result: { stdout: "", stderr: "", interrupted: false, ...details } });
};
if (args.includes("--no-session-persistence")) {
  const input = await Bun.stdin.json();
  log({ judge: input.condition, transcript: input.transcript });
  out({ type: "result", subtype: "success", is_error: false, result: '{"met": true, "missing": ""}' });
  process.exit(0);
}
if (args.some((arg) => arg.includes("You are the lead session"))) { await new Response(Bun.stdin.stream()).body?.cancel().catch(() => {}); end("noted"); process.exit(0); }
let first = "";
for await (const chunk of process.stdin) { first += chunk; if (first.includes("\\n")) break; }
const prompt = JSON.parse(first.split("\\n")[0]).message.content;
log({ prompt, resumed: args.includes("--resume"), model: args[args.indexOf("--model") + 1] });
const command = "test -f done.txt";
if (account === "b") { run("t3", command, {}); end("It is there now."); }
else if (!args.includes("--resume")) { run("t1", command, { returnCodeInterpretation: "Condition is false", exitMeaning: "condition_false" }); end("All done!"); }
else {
  const text = "You've hit your weekly limit";
  say("Making the file.");
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 4102444800, rateLimitType: "seven_day" } });
  out({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] }, error: "rate_limit" });
  out({ type: "result", subtype: "success", is_error: true, result: text });
}
process.exit(0);
`;

test("through the real Claude driver: a quiet exit 1 is not a pass, and the finish line goes along to the next account", async () => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), FAKE_CLAUDE);
  chmodSync(join(bin, "claude"), 0o755);
  process.env.PATH = `${bin}:${realPath}`;
  const log = join(dir, "log.jsonl");
  const account = (id: string) => ({ id, vendor: "claude" as const, label: id, configDir: join(dir, id), env: { FAKE_LOG: log, FAKE_ACCOUNT: id } });
  const store = new Store(":memory:");
  const engine = new Engine(store, { port: 0, accounts: [account("a"), account("b")] }, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined, adoptSession: async () => true } });
  const lead = store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "a", model: null, access: "auto" });

  const { text } = await call({ engine, store, lead }, "start_session", { title: "Make it", prompt: "make done.txt", check_command: "test -f done.txt", done_when: "done.txt is there", model: "sonnet" });
  await settle({ engine, store });
  process.env.PATH = realPath;

  const steps = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(steps.map((step) => `${step.account}: ${step.judge ? "judge" : `${step.model}${step.resumed ? " resumed" : ""}`}`)).toEqual(["a: sonnet", "a: sonnet resumed", "b: sonnet resumed", "b: judge"]);
  expect(steps[1].prompt).toContain("The check command failed or was refused when it was last run: test -f done.txt");
  expect(steps[2].prompt).toContain("cut off before it finished");
  expect(steps[3].transcript).toContain("Bash: test -f done.txt");
  const child = store.requireSession(JSON.parse(text).session);
  expect(child).toMatchObject({ accountId: "b", finishLine: { state: "met", rounds: 2 } });
  expect(store.listMessages(lead.id).find((message) => message.role === "note")?.text).toContain("Finish line: met after 2 rounds.");
}, 20000);
