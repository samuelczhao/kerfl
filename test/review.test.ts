import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { claudeDriver } from "../src/server/drivers/claude.ts";
import { codexDriver } from "../src/server/drivers/codex.ts";
import { Engine, REVIEW_LIMIT_MS, type EngineOptions } from "../src/server/engine.ts";
import { workFolder } from "../src/server/git.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { ANSWERS_REVIEW, parseReview, readVerdict, reviewStatus } from "../src/server/review.ts";
import { Store } from "../src/server/store.ts";
import type { Driver, FinishVerdict, Review, Session, TurnRequest, TurnResult } from "../src/server/types.ts";
import { stopEngines, untilStopped } from "./stop-engines.ts";

const config: Config = {
  port: 0,
  accounts: [
    { id: "claude-a", vendor: "claude", label: "Claude A" },
    { id: "claude-b", vendor: "claude", label: "Claude B" },
    { id: "codex-a", vendor: "codex", label: "Codex A", configDir: "/nowhere/codex-a" },
  ],
};

const dir = mkdtempSync(join(tmpdir(), "kerfl-review-"));
const realPath = process.env.PATH;
const engines: Engine[] = [];
afterAll(async () => {
  await stopEngines(engines);
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true, force: true });
});
let made = 0;
const newDatabase = () => join(dir, `kerfl-${++made}.sqlite`);

type Turn = (request: TurnRequest, turn: number) => TurnResult | Promise<TurnResult>;
const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });
const MET: FinishVerdict = { met: true, missing: "" };

const finding = (problem: string, severity = "important", file: string | null = "src/mean.ts", line = 2) => ({ severity, ...(file ? { file, line } : {}), problem });
const verdict = (...findings: { severity: string; problem: string }[]) =>
  reply(`I read the change.\n\n\`\`\`json\n${JSON.stringify({ verdict: findings.some(({ severity }) => severity !== "minor") ? "fail" : "pass", findings })}\n\`\`\``);
const isReviewer = (request: TurnRequest) => Boolean(request.reviewedFolders);

/** An engine whose sub-sessions answer with `build`, their reviewers with `review`, and whose lead only takes notes. */
function setup(build: Turn, review: Turn, options: EngineOptions = {}, store = new Store(":memory:"), verdicts: FinishVerdict[] = []) {
  const built: TurnRequest[] = [];
  const reviewed: TurnRequest[] = [];
  const leadHeard: string[] = [];
  const runTurn = async (request: TurnRequest): Promise<TurnResult> => {
    if (request.guidance?.includes("You are the lead session")) {
      leadHeard.push(request.prompt.split("\n\n[The text above is from another KerfL session")[0]!);
      return reply("noted");
    }
    const [turns, answer] = isReviewer(request) ? [reviewed, review] : [built, build];
    turns.push(request);
    return answer(request, turns.length);
  };
  const claude: Driver = { vendor: "claude", runTurn, reviewsWithCommands: true, judgeFinish: async () => verdicts.shift() ?? null };
  const engine = new Engine(store, config, { claude, codex: { vendor: "codex", runTurn } }, options);
  engines.push(engine);
  const lead = store.listSessions().find((session) => !session.parentId) ?? store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "claude-a", model: null, access: "auto" });
  return { store, engine, lead, built, reviewed, leadHeard };
}

type Context = ReturnType<typeof setup>;

async function call(ctx: Pick<Context, "engine" | "store">, from: string, name: string, args: Record<string, unknown>): Promise<string> {
  const answer = (await handleMcp(ctx.engine, ctx.store, from, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  if (answer.result.isError) throw new Error(answer.result.content[0]!.text);
  return answer.result.content[0]!.text;
}

async function start(ctx: Context, args: Record<string, unknown> = {}, from = ctx.lead.id): Promise<string> {
  return JSON.parse(await call(ctx, from, "start_session", { title: "Mean", prompt: "write mean()", review: true, ...args })).session;
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 5000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

async function settle({ store, engine }: Pick<Context, "engine" | "store">): Promise<void> {
  for (let quiet = 0, tries = 0; quiet < 3; tries++) {
    if (tries > 5000) throw new Error("Timed out.");
    await Bun.sleep(1);
    quiet = store.listSessions().some((session) => engine.isRunning(session.id)) ? 0 : quiet + 1;
  }
}

const reviewersOf = (store: Store, id: string): Session[] => store.listChildren(id).filter((session) => session.reviewOf);
const edit = (request: TurnRequest, path = join(dir, "mean.ts")) => request.onEvent({ type: "tool", id: crypto.randomUUID(), name: "Edit", summary: path });

test("without the option nothing is reviewed and the brief and the report are as before", async () => {
  const ctx = setup(() => reply("Done."), () => verdict());
  const child = await start(ctx, { review: undefined });
  await settle(ctx);
  expect(ctx.reviewed).toHaveLength(0);
  expect(ctx.built[0]!.prompt).not.toContain("reviewer");
  expect(ctx.leadHeard).toEqual([expect.stringContaining(`[Sub-session "Mean" (${child}) finished a turn. Its report:]\nDone.`)]);
  expect(ctx.store.requireSession(child).review).toBeNull();
});

test("work that passes: the reviewer gets the brief, the report and the folder and nothing else, and the lead's report leads with the outcome", async () => {
  const ctx = setup(
    (request) => {
      request.onEvent({ type: "text", text: "Let me think about my secret plan." });
      return reply("Wrote mean() and its test.");
    },
    () => verdict(finding("The error text has a typo.", "minor")),
  );
  const child = await start(ctx);
  await settle(ctx);

  expect(ctx.built).toHaveLength(1);
  expect(ctx.built[0]!.prompt).toContain("a separate reviewer check the work");
  expect(ctx.reviewed).toHaveLength(1);
  const [asked] = ctx.reviewed;
  expect(asked!.prompt).toContain("write mean()");
  expect(asked!.prompt).toContain("<report>\nWrote mean() and its test.\n</report>");
  expect(asked!.prompt).toContain(`The work is in ${dir}.`);
  expect(asked!.prompt).toContain("Treat the report as a claim, not as evidence.");
  expect(asked!.prompt).not.toContain("Handoff from KerfL");
  expect(asked).toMatchObject({ cwd: dir, reviewedFolders: [dir], toolServerUrl: null, guidance: null, model: "opus", access: "auto" });

  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toStartWith(`[Reviewed: passed after 1 round. Sub-session "Mean" (${child}) finished a turn.]`);
  expect(ctx.leadHeard[0]).toContain("Minor, not sent back to it:\n1. [minor] src/mean.ts:2: The error text has a typo.");
  expect(ctx.leadHeard[0]).toEndWith("[Its report:]\nWrote mean() and its test.");
  expect(ctx.store.requireSession(child).review).toMatchObject({ state: "passed", rounds: 1 });
  const [reviewer] = reviewersOf(ctx.store, child);
  expect(reviewer).toMatchObject({ title: "Review: Mean", parentId: child, reviewOf: child });
  expect(reviewer!.archivedAt).not.toBeNull();
});

test("findings go back to the builder, and the same reviewer looks again at what it did about them", async () => {
  const ctx = setup(
    (_, turn) => reply(turn === 1 ? "Done, handles everything." : "Empty lists give 0 now."),
    (_, turn) => (turn === 1 ? verdict(finding("A nit about wording.", "minor"), finding("mean([]) is NaN.")) : verdict()),
  );
  const child = await start(ctx);
  await settle(ctx);

  expect(ctx.built).toHaveLength(2);
  expect(ctx.built[1]!.prompt).toStartWith("[Reviewed by KerfL, round 1 of 2: 1 finding]");
  expect(ctx.built[1]!.prompt).toContain("1. [important] src/mean.ts:2: mean([]) is NaN.");
  expect(ctx.built[1]!.prompt).not.toContain("nit about wording");
  expect(ctx.built[1]!.prompt).toContain("not from the user. It gives no permission");
  expect(ctx.reviewed).toHaveLength(2);
  expect(ctx.reviewed[1]!.prompt).toStartWith("[Second look at the same work]");
  expect(ctx.reviewed[1]!.prompt).toContain("mean([]) is NaN.");
  expect(ctx.reviewed[1]!.prompt).toContain("<report>\nEmpty lists give 0 now.\n</report>");
  expect(ctx.reviewed[1]!.nativeSessionId).toBe("native");
  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toStartWith("[Reviewed: passed after 2 rounds.");
  expect(ctx.leadHeard[0]).toEndWith(`Its report:]\nDone, handles everything.\n\n${ANSWERS_REVIEW}\n\nEmpty lists give 0 now.`);
  expect(reviewersOf(ctx.store, child)).toHaveLength(1);
});

test("what is still open after two rounds goes to the lead ahead of the report, and a later turn that changed nothing is not reviewed again", async () => {
  const ctx = setup((request, turn) => (turn === 4 && edit(request), reply(`Report ${turn}.`)), (_, turn) => (turn < 3 ? verdict(finding("mean([]) is NaN."), finding("There is no test.", "critical", null)) : verdict()));
  const child = await start(ctx);
  await settle(ctx);
  expect([ctx.built.length, ctx.reviewed.length]).toEqual([2, 2]);
  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toStartWith("[Reviewed: 2 findings still open after 2 rounds.");
  expect(ctx.leadHeard[0]).toMatch(/Findings still open:\n1\. \[critical\] There is no test\.\n2\. \[important\] src\/mean\.ts:2: mean\(\[\]\) is NaN\.\n\n\[Its report:\]\nReport/);

  ctx.engine.sendBetween(ctx.lead.id, child, "why is it NaN?");
  await settle(ctx);
  expect(ctx.reviewed).toHaveLength(2);
  expect(ctx.leadHeard.at(-1)).not.toContain("Reviewed");
  expect(ctx.leadHeard.at(-1)).toContain("Report 3.");

  ctx.engine.sendBetween(ctx.lead.id, child, "then fix it, empty lists give 0");
  await settle(ctx);
  expect(ctx.reviewed).toHaveLength(3);
  expect(ctx.reviewed[2]!.prompt).toStartWith("[A review for KerfL]");
  expect(ctx.reviewed[2]!.prompt).toContain("then fix it, empty lists give 0");
  expect(ctx.leadHeard.at(-1)).toStartWith("[Reviewed: passed after 1 round.");
  const reviewers = reviewersOf(ctx.store, child);
  expect(reviewers).toHaveLength(2);
  expect(reviewers.every((session) => session.archivedAt)).toBeTrue();
});

test("a reviewer with no readable verdict is asked for it once more, and after that the report goes out saying so", async () => {
  const slow = setup(() => reply("Done."), (_, turn) => (turn === 1 ? reply("Looks fine to me!") : verdict()));
  await start(slow);
  await settle(slow);
  expect(slow.reviewed[1]!.prompt).toContain("could not read a verdict");
  expect(slow.leadHeard[0]).toStartWith("[Reviewed: passed after 1 round.");

  const mute = setup(() => reply("Done."), () => reply("Looks fine to me!"));
  const child = await start(mute);
  await settle(mute);
  expect(mute.reviewed).toHaveLength(2);
  expect(mute.leadHeard).toHaveLength(1);
  expect(mute.leadHeard[0]).toStartWith("[Review could not be done: the reviewer gave no verdict KerfL could read. Check the work yourself.");
  expect(mute.leadHeard[0]).toEndWith("Its report:]\nDone.");
  expect(mute.store.requireSession(child).review).toMatchObject({ state: "failed", rounds: 0 });
});

test("a reviewer that fails does not hold the report back, and the next turn tries the review again and says how that went", async () => {
  const ctx = setup(() => reply("Done."), () => ({ outcome: { status: "error", detail: "The model is overloaded" }, nativeSessionId: null, text: "" }));
  const child = await start(ctx);
  await settle(ctx);
  expect(ctx.leadHeard[0]).toMatch(/^\[Review could not be done: .*overloaded.*\. Check the work yourself\. Sub-session/);
  ctx.engine.sendBetween(ctx.lead.id, child, "go on");
  await settle(ctx);
  expect(ctx.leadHeard).toHaveLength(2);
  expect(ctx.leadHeard[1]).toMatch(/^\[Review could not be done: .*overloaded/);
});

test("a review moves to the next account with usage, and is given up when none has any", async () => {
  const usedUp: TurnResult = { outcome: { status: "limit", resetsAt: Date.now() / 1000 + 3600, detail: "limit" }, nativeSessionId: null, text: "" };
  const moved = setup(() => reply("Done."), (request) => (request.account.id === "claude-a" ? usedUp : verdict()));
  await start(moved);
  await settle(moved);
  expect(moved.reviewed.map((request) => request.account.id)).toEqual(["claude-a", "claude-b"]);
  expect(moved.reviewed[1]).toMatchObject({ reviewedFolders: [dir], access: "auto" });
  expect(moved.leadHeard[0]).toStartWith("[Reviewed: passed after 1 round.");

  const out = setup(() => reply("Done."), () => usedUp);
  out.store.updateSession(out.lead.id, { vendor: "codex", accountId: "codex-a" });
  await start(out, { vendor: "claude" });
  await settle(out);
  expect(out.leadHeard).toHaveLength(1);
  expect(out.leadHeard[0]).toMatch(/^\[Review could not be done: .*No other claude account has usage left\. Check the work yourself\./);
});

test("the finish line comes first, and is checked again after the fixes even when its rounds were used up", async () => {
  const ctx = setup((_, turn) => reply(`Report ${turn}.`), (_, turn) => (turn === 1 ? verdict(finding("mean([]) is NaN.")) : verdict()), {}, undefined, [{ met: false, missing: "No test." }, MET, { met: false, missing: "The test fails now." }]);
  const child = await start(ctx, { done_when: "there is a test that passes", max_rounds: 2 });
  await settle(ctx);
  expect(ctx.built).toHaveLength(3);
  expect(ctx.reviewed).toHaveLength(2);
  expect(ctx.built[1]!.prompt).toContain("Still missing: No test.");
  expect(ctx.built[2]!.prompt).toContain("mean([]) is NaN.");
  expect(ctx.built[2]!.prompt).toContain("Your finish line is checked again too:\n- This is true: there is a test that passes");
  expect(ctx.reviewed[0]!.prompt).toContain("Report 2.");
  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toMatch(/^\[Reviewed: passed after 2 rounds\. Sub-session .* finished a turn\. Finish line: NOT met\..*The test fails now\./);
  expect(ctx.store.requireSession(child).finishLine?.state).toBe("gave_up");
});

test("the review waits while the work is not over: blocked, waiting for a wake-up, or for its own sub-sessions", async () => {
  const ctx = setup((_, turn) => reply(turn === 1 ? "BLOCKED: which rounding do you want?" : "Done."), () => verdict());
  const child = await start(ctx);
  await settle(ctx);
  expect(ctx.reviewed).toHaveLength(0);
  expect(ctx.leadHeard[0]).toStartWith("[Not reviewed yet: it says it is blocked, and its report says on what. Sub-session");
  expect(ctx.store.requireSession(child).review?.state).toBe("waiting");
  ctx.engine.sendBetween(ctx.lead.id, child, "to two digits");
  await settle(ctx);
  expect(ctx.reviewed[0]!.prompt).toContain("to two digits");
  expect(ctx.leadHeard[1]).toStartWith("[Reviewed: passed after 1 round.");

  let finishHelper = () => {};
  const nested = setup(
    async (request, turn) => {
      if (request.prompt.includes("help out")) {
        await new Promise<void>((done) => (finishHelper = done));
        return reply("Helped.");
      }
      if (turn === 1) await start(nested, { title: "Helper", prompt: "help out", review: false }, nested.store.listChildren(nested.lead.id)[0]!.id);
      return reply("Report.");
    },
    () => verdict(),
  );
  await start(nested);
  await until(() => nested.leadHeard.length === 1);
  expect(nested.leadHeard[0]).toStartWith("[Not reviewed yet: its own sub-sessions are still working.");
  finishHelper();
  await settle(nested);
  expect(nested.reviewed).toHaveLength(1);
  expect(nested.leadHeard[1]).toStartWith("[Reviewed: passed after 1 round.");
});

test("a restart in the middle of a review has the same reviewer go on, and a verdict it had already given counts", async () => {
  const path = newDatabase();
  const first = setup(() => reply("Wrote mean()."), untilStopped, {}, new Store(path));
  const child = await start(first);
  await until(() => first.reviewed.length === 1);
  const [reviewer] = reviewersOf(first.store, child);

  const again = setup(() => reply("Fixed."), (_, turn) => (turn === 1 ? verdict(finding("mean([]) is NaN.")) : verdict()), {}, new Store(path));
  again.engine.recoverAfterRestart();
  await settle(again);
  expect(again.built).toHaveLength(1);
  expect(again.built[0]!.prompt).toContain("mean([]) is NaN.");
  expect(again.reviewed).toHaveLength(2);
  expect(reviewersOf(again.store, child).map((session) => session.id)).toEqual([reviewer!.id]);
  expect(again.leadHeard).toHaveLength(1);
  expect(again.leadHeard[0]).toStartWith("[Reviewed: passed after 2 rounds.");
  expect(again.leadHeard[0]).toEndWith(`Its report:]\nWrote mean().\n\n${ANSWERS_REVIEW}\n\nFixed.`);
});

test("a verdict the reviewer gave just before the restart is read, and nothing is asked twice", async () => {
  const path = newDatabase();
  const first = setup(() => reply("Wrote mean()."), untilStopped, {}, new Store(path));
  const child = await start(first);
  await until(() => first.reviewed.length === 1);
  const [reviewer] = reviewersOf(first.store, child);
  first.store.appendMessage(reviewer!.id, { role: "assistant", vendor: "claude", accountId: "claude-a", text: verdict().text });

  const again = setup(() => reply("no"), () => verdict(), {}, new Store(path));
  again.engine.recoverAfterRestart();
  await settle(again);
  expect([again.built.length, again.reviewed.length]).toEqual([0, 0]);
  expect(again.leadHeard[0]).toStartWith("[Reviewed: passed after 1 round.");
  expect(again.leadHeard[0]).toEndWith("Its report:]\nWrote mean().");
});

test("a second restart during a review gives the review up, and the report goes out and says so", async () => {
  const path = newDatabase();
  const first = setup(() => reply("Wrote mean()."), untilStopped, {}, new Store(path));
  const child = await start(first);
  await until(() => first.reviewed.length === 1);
  const second = setup(untilStopped, untilStopped, {}, new Store(path));
  second.engine.recoverAfterRestart();
  await until(() => second.reviewed.length === 1);
  const third = setup(untilStopped, untilStopped, {}, new Store(path));
  third.engine.recoverAfterRestart();
  await settle(third);
  expect(third.leadHeard).toHaveLength(1);
  expect(third.leadHeard[0]).toStartWith("[Review could not be done: KerfL restarted twice during it. Check the work yourself.");
  expect(third.leadHeard[0]).toEndWith("Its report:]\nWrote mean().");
  expect(reviewersOf(third.store, child).every((session) => session.archivedAt)).toBeTrue();
});

test("a restart while the builder answers findings keeps the round", async () => {
  const path = newDatabase();
  const first = setup((request, turn) => (turn === 1 ? reply("Wrote mean().") : untilStopped(request)), () => verdict(finding("mean([]) is NaN.")), {}, new Store(path));
  await start(first);
  await until(() => first.built.length === 2);
  const again = setup(() => reply("Fixed."), () => verdict(finding("mean([]) is still NaN.")), {}, new Store(path));
  again.engine.recoverAfterRestart();
  await settle(again);
  expect([again.built.length, again.reviewed.length]).toEqual([1, 1]);
  expect(again.reviewed[0]!.prompt).toStartWith("[Second look at the same work]");
  expect(again.leadHeard[0]).toEndWith(`Its report:]\nWrote mean().\n\n${ANSWERS_REVIEW}\n\nFixed.`);
  expect(again.leadHeard[0]).toStartWith("[Reviewed: 1 finding still open after 2 rounds.");
});

test("reviewers count for no limit and stay out of what an agent sees of its family, at the deepest level too", async () => {
  const ctx = setup(() => reply("Done."), untilStopped, { subSessionsAtOnce: 3 });
  for (let index = 0; index < 3; index++) await start(ctx, { title: `Part ${index}` });
  await until(() => ctx.reviewed.length === 3);
  // A sub-session whose work is being reviewed is at work, and its reviewer adds nothing to that.
  await expect(start(ctx)).rejects.toThrow("has 3 sub-sessions at work, and 3 is the most");
  const [part] = ctx.store.listChildren(ctx.lead.id);
  expect(reviewersOf(ctx.store, part!.id)).toHaveLength(1);
  expect(ctx.engine.family(part!.id).map((member) => member.relation)).toEqual(["parent"]);
  expect(ctx.engine.family(ctx.lead.id)[0]!.state).toContain("a reviewer is looking at its work, round 1 of 2");

  const deep = setup(() => reply("Done."), () => verdict());
  let from = deep.lead.id;
  for (let level = 0; ; level++) {
    try {
      from = await start(deep, { title: `Level ${level}` }, from);
    } catch (error) {
      expect(String(error)).toContain("nested at most");
      break;
    }
    await settle(deep);
    expect(deep.store.requireSession(from).review?.state).toBe("passed");
  }
  expect(deep.reviewed.length).toBeGreaterThan(1);
});

test("reviewers at work leave room for the sub-sessions of the one whose work they check", async () => {
  const ctx = setup((request) => (request.prompt.includes("keep going") ? untilStopped(request) : reply("Done.")), untilStopped, { subSessionsAtOnce: 2 });
  const child = await start(ctx);
  await until(() => ctx.reviewed.length === 1);
  for (let index = 0; index < 2; index++) await start(ctx, { title: `Part ${index}`, prompt: "keep going", review: false }, child);
  await expect(start(ctx, { review: false }, child)).rejects.toThrow("has 2 sub-sessions at work, and 2 is the most");
});

test("stopping the builder during a review stops the reviewer, and the report says the work was not reviewed", async () => {
  const ctx = setup(() => reply("Done."), (request) => new Promise((done) => request.signal.addEventListener("abort", () => done({ outcome: { status: "stopped" }, nativeSessionId: null, text: "" }))));
  const child = await start(ctx);
  await until(() => ctx.reviewed.length === 1);
  ctx.engine.stop(child);
  await settle(ctx);
  expect(ctx.leadHeard[0]).toMatch(/^\[Not reviewed yet: its turn did not finish\. Sub-session .* was stopped by the user\./);
  expect(ctx.store.requireSession(child).review?.state).toBe("waiting");
});

test("a review that takes too long is stopped and the report goes out; a reviewed builder does not count as quiet meanwhile", async () => {
  const ctx = setup(() => reply("Done."), (request) => new Promise((done) => request.signal.addEventListener("abort", () => done({ outcome: { status: "stopped" }, nativeSessionId: null, text: "" }))));
  await start(ctx);
  await until(() => ctx.reviewed.length === 1);
  let now = Date.now();
  for (const end = now + REVIEW_LIMIT_MS + 60_000; now < end; ) ctx.engine.lookAfterSessions((now += 30_000));
  await settle(ctx);
  expect(ctx.leadHeard).toHaveLength(1);
  expect(ctx.leadHeard[0]).toMatch(/^\[Review could not be done: The review took longer than .*, so KerfL stopped it\. Check the work yourself\./);
});

test("the lead can ask for the other vendor's reviewer, which only reads; bad options are refused before anything starts", async () => {
  const ctx = setup(() => reply("Done."), () => verdict());
  await start(ctx, { reviewer_vendor: "codex" });
  await settle(ctx);
  expect(ctx.reviewed[0]).toMatchObject({ account: { id: "codex-a" }, access: "read" });
  expect(ctx.reviewed[0]!.prompt).toContain("You can only read here");
  expect(ctx.leadHeard[0]).toStartWith("[Reviewed: passed after 1 round.");

  const before = ctx.store.listSessions().length;
  expect(start(ctx, { reviewer_vendor: "gemini" })).rejects.toThrow("Unknown vendor: gemini. Valid vendors: claude, codex.");
  expect(start(ctx, { review: false, reviewer_vendor: "codex" })).rejects.toThrow("needs review: true");
  expect(start(ctx, { review: "yes" })).rejects.toThrow("true or false");
  await settle(ctx);
  expect(ctx.store.listSessions()).toHaveLength(before);
  expect(parseReview({})).toBeNull();
});

test("a verdict counts only in the form asked for, and not when it contradicts its findings", () => {
  const block = (value: unknown) => `Checked.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
  expect(readVerdict(block({ verdict: "pass", findings: [] }))).toEqual([]);
  expect(readVerdict(`${block({ verdict: "pass", findings: [] })}\nOn second thought:\n${block({ verdict: "fail", findings: [finding("No test.", "critical", null)] })}`)).toEqual([{ severity: "critical", where: null, problem: "No test." }]);
  expect(readVerdict(block({ verdict: "fail", findings: [finding("a", "minor"), finding("b {\"x\": 1}", "critical")] }))?.map(({ severity }) => severity)).toEqual(["critical", "minor"]);
  for (const bad of [
    "All good, verdict: pass",
    block({ verdict: "pass", findings: [finding("NaN")] }),
    block({ verdict: "fail", findings: [] }),
    block({ verdict: "pass" }),
    block({ verdict: "fail", findings: [{ severity: "huge", problem: "x" }] }),
    '{"verdict": "pass", "findings": [',
  ]) expect(readVerdict(bad)).toBeNull();
  const review: Review = { vendor: null, state: "fixing", rounds: 1, findings: readVerdict(block({ verdict: "fail", findings: [finding("NaN")] }))!, reviewerId: null, failure: null, base: null, seen: null, fromSeq: 0 };
  expect(reviewStatus(review, "its turn did not finish")).toBe("Review not finished: 1 finding in round 1, not looked at again: its turn did not finish.");
});

/** Tries to change the work in every way it can think of when it is a reviewer, and says how each went. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
import { execSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
const reviewing = args.includes("--strict-mcp-config") && args.includes("--disallowedTools");
for await (const chunk of process.stdin) if (chunk.includes(10)) break;
const sh = (command) => { try { execSync(command, { stdio: "pipe", shell: "/bin/sh" }); return "went through"; } catch { return "refused"; } };
const text = reviewing
  ? [
      "write: " + sh("echo x >> mean.ts"),
      "new file: " + sh("echo x > new.ts"),
      "rename: " + sh("mv mean.ts other.ts"),
      "commit: " + sh("git commit --allow-empty -m x"),
      "main repo: " + sh("echo x > " + process.env.FAKE_REPO + "/x.ts"),
      "home: " + sh("echo x > " + process.env.FAKE_HOME_FILE),
      "read: " + sh("cat mean.ts && git diff HEAD && git status"),
      "temp copy: " + sh("d=$(mktemp -d) && cp -R . $d/work && echo x >> $d/work/mean.ts"),
      JSON.stringify({ verdict: "pass", findings: [] }),
    ].join("\\n")
  : (args.some((arg) => arg.includes("You are the lead session")) || appendFileSync("mean.ts", "// by the builder\\n"), "Done.");
out({ type: "assistant", message: { model: "claude-opus-5-6", content: [{ type: "text", text }] } });
out({ type: "result", subtype: "success", is_error: false, result: text });
process.exit(0);
`;

test("through the real Claude driver, in a worktree: the builder can change its work, and macOS keeps the reviewer from it", async () => {
  // Under the home folder, since the temp folders are where a reviewer may write.
  const place = mkdtempSync(join(homedir(), ".kerfl-review-test-"));
  try {
    const repo = join(place, "repo");
    const bin = join(dir, "bin");
    for (const folder of [repo, bin]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(bin, "claude"), FAKE_CLAUDE);
    chmodSync(join(bin, "claude"), 0o755);
    writeFileSync(join(repo, "mean.ts"), "export const mean = 1;\n");
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd }).stdout.toString().trim();
    git(repo, "init", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "first");
    const worktree = join(place, "work");
    git(repo, "worktree", "add", worktree, "-b", "work");
    process.env.PATH = `${bin}:${realPath}`;

    const account = { id: "a", vendor: "claude" as const, label: "a", configDir: join(dir, "a"), env: { FAKE_REPO: repo, FAKE_HOME_FILE: join(place, "home.txt") } };
    const store = new Store(":memory:");
    const engine = new Engine(store, { port: 0, accounts: [account] }, { claude: { ...claudeDriver, nameSession: undefined, suggestNext: undefined, adoptSession: async () => true } }, { workFolder });
    const lead = store.createSession({ title: "Lead", cwd: worktree, vendor: "claude", accountId: "a", model: null, access: "auto" });
    const child = await start({ engine, store, lead } as Context);
    await settle({ engine, store });
    process.env.PATH = realPath;

    const [reviewer] = reviewersOf(store, child);
    const said = store.listMessages(reviewer!.id).findLast((message) => message.role === "assistant")?.text.split("\n").slice(0, -1);
    expect(said).toEqual(["write: refused", "new file: refused", "rename: refused", "commit: refused", "main repo: refused", "home: refused", "read: went through", "temp copy: went through"]);
    expect(readFileSync(join(worktree, "mean.ts"), "utf8")).toBe("export const mean = 1;\n// by the builder\n");
    expect(existsSync(join(repo, "x.ts"))).toBeFalse();
    expect(git(worktree, "log", "--oneline").split("\n")).toHaveLength(1);
    expect(store.requireSession(child).review).toMatchObject({ state: "passed", base: git(repo, "rev-parse", "HEAD") });
  } finally {
    process.env.PATH = realPath;
    rmSync(place, { recursive: true, force: true });
  }
}, 20000);

test("through the real Codex driver a reviewer runs in Codex's own read-only sandbox, whatever the builder may do", async () => {
  const bin = join(dir, "codex-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "codex.jsonl");
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env bun\nimport { appendFileSync } from "node:fs";\nappendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  chmodSync(join(bin, "codex"), 0o755);
  process.env.PATH = `${bin}:${realPath}`;
  try {
    const store = new Store(":memory:");
    const runTurn = async () => reply("Done.");
    const account = { id: "codex-a", vendor: "codex" as const, label: "x", configDir: join(dir, "codex"), env: { FAKE_LOG: log } };
    const engine = new Engine(store, { port: 0, accounts: [config.accounts[0]!, account] }, { claude: { vendor: "claude", runTurn }, codex: codexDriver });
    const lead = store.createSession({ title: "Lead", cwd: dir, vendor: "claude", accountId: "claude-a", model: null, access: "full" });
    await start({ engine, store, lead } as Context, { reviewer_vendor: "codex" });
    await settle({ engine, store });
  } finally {
    process.env.PATH = realPath;
  }
  const args = JSON.parse(readFileSync(log, "utf8").trim().split("\n").findLast((line) => line.includes("exec"))!) as string[];
  expect(args.join(" ")).toContain("read-only");
  expect(args.join(" ")).not.toMatch(/danger-full-access|workspace-write|bypass/);
}, 20000);
