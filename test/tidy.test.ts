import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.ts";
import { Engine, PROPOSAL_LIFETIME_MS, type ChildRequest, type EngineOptions, type SessionActivity } from "../src/server/engine.ts";
import { addWorktree, removeWorktree } from "../src/server/git.ts";
import { handleMcp } from "../src/server/mcp.ts";
import { morningReport } from "../src/server/morning-report.ts";
import { type Answer, Permissions, type PrivacyPort } from "../src/server/permissions.ts";
import { Store } from "../src/server/store.ts";
import { TIDY_AFTER_MS, tidySubSessions, type TidyEngine } from "../src/server/tidy.ts";
import type { Driver, FinishLine, QueuedMessage, SessionItemBody, TurnRequest, TurnResult } from "../src/server/types.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-tidy-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const newFolder = () => {
  const folder = join(root, String(++made));
  mkdirSync(folder);
  return folder;
};

const config: Config = { port: 0, accounts: [{ id: "claude-a", vendor: "claude", label: "Claude A" }] };
const HOUR = 60 * 60_000;
const reply = (text: string): TurnResult => ({ outcome: { status: "ok" }, nativeSessionId: "native", text });
const outOfUsage = (hours: number): TurnResult => ({ outcome: { status: "limit", resetsAt: Math.floor((Date.now() + hours * HOUR) / 1000), detail: "limit" }, nativeSessionId: "native", text: "" });
const never = () => new Promise<TurnResult>(() => {});
const verdict = (...findings: object[]) => reply(`\`\`\`json\n${JSON.stringify({ verdict: findings.length > 0 ? "fail" : "pass", findings })}\n\`\`\``);
const line = (condition: string, maxRounds = 5): FinishLine => ({ condition, command: null, maxRounds, rounds: 0, state: "open", missing: null, run: "none" });

/** What a sub-session's agent does, by a word in its brief or in the message that sets it to work. Any other brief gets "Done." */
const ACTS: Record<string, (request: TurnRequest) => TurnResult | Promise<TurnResult>> = {
  "keep going": never,
  "break down": () => ({ outcome: { status: "error", detail: "no such model" }, nativeSessionId: "native", text: "" }),
  "get stopped": (request) => new Promise((done) => request.signal.addEventListener("abort", () => done({ outcome: { status: "stopped" }, nativeSessionId: "native", text: "" }))),
  "break halfway": () => ({ outcome: { status: "error", detail: "no such model" }, nativeSessionId: "native", text: "Half of it is there." }),
  "say nothing": () => reply(""),
  "wait hours": () => outOfUsage(2),
  "wait days": () => outOfUsage(72),
  "end asking": () => reply("Both ways work. Which one do you want?"),
  "get blocked": () => reply("BLOCKED: I need the name of the bucket."),
};

/** An engine with a lead that takes notes of reports, and time that a test moves on by itself. */
function setup(options: EngineOptions = {}, store = new Store(":memory:"), leadTurn: () => TurnResult | Promise<TurnResult> = () => reply("Noted.")) {
  const calls: TurnRequest[] = [];
  let review: () => TurnResult | Promise<TurnResult> = () => verdict();
  const claude: Driver = {
    vendor: "claude",
    judgeFinish: async (_account, { condition }) => ({ met: condition === "It is done.", missing: "a test" }),
    terminalCommand: () => ({ cmd: ["claude"], env: {}, nativeSessionId: null }),
    runTurn: async (request) => {
      calls.push(request);
      if (request.reviewedFolders) return review();
      if (request.guidance?.includes("You are the lead session")) return leadTurn();
      const act = Object.keys(ACTS).findLast((word) => request.prompt.includes(word));
      return act ? ACTS[act]!(request) : reply("Done.");
    },
  };
  const engine = new Engine(store, config, { claude }, options);
  const lead = store.listSessions().find((session) => !session.parentId) ?? store.createSession({ title: "Lead", cwd: root, vendor: "claude", accountId: "claude-a", model: null, access: "auto" });
  const start = async (title: string, more: Partial<ChildRequest> = {}, from = lead.id) => (await engine.startChild(from, { title, prompt: "build it", ...more })).id;
  const settle = async () => {
    const busy = () => store.listSessions().some(({ id }) => engine.isRunning(id));
    for (let quiet = 0, tries = 0; quiet < 3; tries++) {
      if (tries > 3000) throw new Error("Timed out.");
      await Bun.sleep(1);
      quiet = busy() ? 0 : quiet + 1;
    }
  };
  const tidy = (hours = 25) => tidySubSessions(store, engine, Date.now() + hours * HOUR);
  const isArchived = (id: string) => store.requireSession(id).archivedAt !== null;
  const open = () => store.listSessions().filter(({ archivedAt, parentId }) => parentId && archivedAt === null).map(({ title }) => title).sort();
  const tool = async (from: string, name: string, args: object = {}) => {
    const answer = (await handleMcp(engine, store, from, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as { result: { content: { text: string }[]; isError?: boolean } };
    if (answer.result.isError) throw new Error(answer.result.content[0]!.text);
    return answer.result.content[0]!.text;
  };
  return { store, engine, calls, lead, start, settle, tidy, isArchived, open, tool, reviewWith: (next: typeof review) => (review = next) };
}

type Context = ReturnType<typeof setup>;

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 3000) throw new Error("Timed out.");
    await Bun.sleep(1);
  }
}

test("a finished sub-session goes to the archive a day after its report reached its lead, and its lead stays", async () => {
  const ctx = setup();
  const id = await ctx.start("Part");
  await ctx.settle();
  const said = ctx.store.listMessages(id).length;
  let told = 0;
  ctx.engine.onChange(() => told++);

  ctx.tidy(TIDY_AFTER_MS / HOUR - 0.1);
  expect([ctx.isArchived(id), told]).toEqual([false, 0]);
  ctx.tidy(TIDY_AFTER_MS / HOUR + 0.1);
  expect([ctx.isArchived(id), told]).toEqual([true, 1]);
  ctx.tidy(TIDY_AFTER_MS / HOUR + 0.2);
  expect(told).toBe(1);
  expect(ctx.isArchived(ctx.lead.id)).toBe(false);
  // Nothing is written into it, or the next morning report would take that for news.
  expect(ctx.store.listMessages(id)).toHaveLength(said);
});

/** Each leaves the sub-session "Kept" in a state that keeps it from being tidied. */
const KEPT_BY: Record<string, (ctx: Context) => Promise<unknown>> = {
  "it is working": (ctx) => ctx.start("Kept", { prompt: "keep going" }),
  "it waits for an approval": async (ctx) => {
    const id = await ctx.start("Kept", { prompt: "keep going" });
    void ctx.engine.requestApproval(id, "Bash", { command: "make" });
  },
  "it has a question for the user": async (ctx) => {
    const id = await ctx.start("Kept", { prompt: "keep going" });
    void ctx.engine.requestApproval(id, "AskUserQuestion", { questions: [{ question: "Which colour?" }] });
  },
  "it waits for usage": async (ctx) => {
    const id = await ctx.start("Kept", { prompt: "wait hours" });
    await until(() => ctx.engine.activity(id) === "waiting_for_usage");
  },
  "it waits for another model": async (ctx) => {
    const id = await ctx.start("Kept", { prompt: "wait days" });
    await until(() => ctx.engine.activity(id) === "waiting_for_model_choice");
  },
  "its turn failed": async (ctx) => (await ctx.start("Kept", { prompt: "break down" }), ctx.settle()),
  "its turn failed after it had said something": async (ctx) => (await ctx.start("Kept", { prompt: "break halfway" }), ctx.settle()),
  "its turn ended without a word": async (ctx) => (await ctx.start("Kept", { prompt: "say nothing" }), ctx.settle()),
  "it was stopped": async (ctx) => {
    ctx.engine.stopChild(ctx.lead.id, await ctx.start("Kept", { prompt: "get stopped" }));
    await ctx.settle();
  },
  "its report ends with a question": async (ctx) => (await ctx.start("Kept", { prompt: "end asking" }), ctx.settle()),
  "it says it is blocked": async (ctx) => (await ctx.start("Kept", { prompt: "get blocked" }), ctx.settle()),
  "it asked something when it wrapped up": (ctx) => withItem(ctx, { kind: "next_step", recap: "Built.", ask: "Ship it?", actions: ["Ship it"] }),
  "it proposed a task": (ctx) => withItem(ctx, { kind: "proposal", title: "Later", prompt: "more", worktree: false, status: "open", childId: null }),
  "its list has something for the user to do": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    await ctx.tool(id, "update_todos", { items: [{ text: "Pick a colour", status: "needs_user", detail: "Green or blue?" }] });
  },
  "it waits for a macOS permission": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    await permissionsOf(ctx).permissions.failed(id, "screen");
  },
  "it set itself a wake-up": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    ctx.engine.wakeMe(id, 24 * 60, "check CI");
  },
  "it is open in the terminal": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    ctx.engine.openTerminal(id);
  },
  "a review of it is running": async (ctx) => {
    ctx.reviewWith(never);
    const id = await ctx.start("Kept", { review: { vendor: null } });
    await until(() => ctx.store.requireSession(id).review?.state === "reviewing");
  },
  "its review ended with open findings": async (ctx) => {
    ctx.reviewWith(() => verdict({ severity: "important", problem: "mean([]) is NaN." }));
    const id = await ctx.start("Kept", { review: { vendor: null } });
    await ctx.settle();
    expect(ctx.store.requireSession(id).review?.state).toBe("findings");
  },
  "its finish line is not met and has rounds left": async (ctx) => {
    const id = await ctx.start("Kept", { finishLine: line("It is perfect.") });
    await until(() => ctx.store.requireSession(id).finishLine!.rounds > 0);
    ctx.engine.stopChild(ctx.lead.id, id);
    await ctx.settle();
    // As if its last word had been an ordinary report, so that only the line keeps it.
    ctx.store.setFinishLine(id, { ...line("It is perfect."), rounds: 2, missing: "a test" });
  },
  "it stopped short of its finish line": async (ctx) => {
    const id = await ctx.start("Kept", { finishLine: line("It is perfect.", 1) });
    await ctx.settle();
    expect(ctx.store.requireSession(id).finishLine?.state).toBe("gave_up");
  },
  "a sub-session of its own is still working": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    await ctx.start("Below", { prompt: "keep going" }, id);
  },
  "a sub-session of its own did not finish": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    await ctx.start("Below", { prompt: "break down" }, id);
    await ctx.settle();
  },
  "the user wrote in it after its report": async (ctx) => {
    const id = await ctx.start("Kept");
    await ctx.settle();
    await ctx.engine.send(id, "and the docs");
  },
};

/** What KerfL does about macOS's permissions, on a Mac that refuses them until `mac.answer` says otherwise. */
function permissionsOf({ store, engine }: Context) {
  const mac = { answer: "unknown" as Answer, now: Date.now() };
  const privacy = { check: async () => mac.answer, onRecord: async () => "nothing", endAsking: () => {} } as unknown as PrivacyPort;
  return { mac, permissions: new Permissions(store, { tell: (id, text) => engine.tell(id, text), renew: () => {}, changed: () => engine.notifyChanged() }, privacy, () => mac.now) };
}

async function withItem(ctx: Context, item: SessionItemBody): Promise<void> {
  const id = await ctx.start("Kept");
  await ctx.settle();
  ctx.store.addItem(id, item);
}

test.each(Object.keys(KEPT_BY))("a sub-session stays in the list when %s", async (why) => {
  const ctx = setup({ usageWait: { marginMs: 0, stepMs: 60_000, retryMs: [0], budgetMs: 24 * HOUR } });
  await ctx.start("Done");
  await ctx.settle();
  await KEPT_BY[why]!(ctx);
  await Bun.sleep(5);

  ctx.tidy();
  expect(ctx.open()).toContain("Kept");
  expect(ctx.open()).not.toContain("Done");
});

test("a sub-session that waits for a macOS permission goes on when the user sees to it days later, and is tidied a day after that", async () => {
  const ctx = setup();
  const { mac, permissions } = permissionsOf(ctx);
  const id = await ctx.start("Part");
  await ctx.settle();
  await permissions.failed(id, "screen");
  ctx.tidy(72);
  expect(ctx.isArchived(id)).toBe(false);

  const before = ctx.calls.length;
  Object.assign(mac, { answer: "granted", now: mac.now + 72 * HOUR });
  permissions.look();
  await Bun.sleep(5);
  await ctx.settle();
  expect(ctx.store.listPermissionNotices()).toEqual([]);
  expect(ctx.calls[before]!.prompt).toContain("[From KerfL: macOS lets KerfL Screen take screenshots now.");
  ctx.tidy();
  expect(ctx.isArchived(id)).toBe(true);
});

test("a finish line keeps a sub-session by itself, and one that is met does not, nor does a review it passed", async () => {
  const ctx = setup();
  const id = await ctx.start("Part", { finishLine: line("It is done."), review: { vendor: null } });
  await ctx.settle();
  const { finishLine, review } = ctx.store.requireSession(id);
  expect([finishLine?.state, review?.state]).toEqual(["met", "passed"]);
  ctx.store.setFinishLine(id, { ...finishLine!, state: "open" });
  ctx.tidy();
  expect(ctx.isArchived(id)).toBe(false);
  ctx.store.setFinishLine(id, finishLine!);
  ctx.tidy();
  expect(ctx.isArchived(id)).toBe(true);
});

test("only an idle sub-session is tidied, and only a day after anything last happened in it", async () => {
  const ctx = setup();
  const id = await ctx.start("Part");
  await ctx.settle();
  const seen = (activity: SessionActivity): TidyEngine => ({ activity: () => activity, hasTerminal: () => false, hasMessagesWaiting: () => false, wakeUps: () => [], shell: null, notifyChanged: () => {}, removeFolders: async () => [] });
  for (const activity of ["working", "waiting_for_approval", "waiting_for_usage", "waiting_for_model_choice", "failed"] as const) {
    tidySubSessions(ctx.store, seen(activity), Date.now() + 25 * HOUR);
    expect([activity, ctx.isArchived(id)]).toEqual([activity, false]);
  }

  // KerfL noted something in it five hours after its report.
  const { seq } = ctx.store.appendMessage(id, { role: "system", vendor: null, accountId: null, text: "Moved to Claude B." });
  ctx.store["db"].run("UPDATE messages SET created_at = created_at + ? WHERE session_id = ? AND seq = ?", [5 * HOUR, id, seq]);
  ctx.tidy(25);
  expect(ctx.isArchived(id)).toBe(false);
  ctx.tidy(30);
  expect(ctx.isArchived(id)).toBe(true);
});

test("a sub-session of its own that was put away unfinished does not keep it, and keeps its own time", async () => {
  const ctx = setup();
  const part = await ctx.start("Part");
  await ctx.settle();
  const below = await ctx.start("Below", { prompt: "break down" }, part);
  await ctx.settle();
  ctx.engine.archiveSession(below);
  const { archivedAt } = ctx.store.requireSession(below);
  ctx.tidy();
  expect(ctx.isArchived(part)).toBe(true);
  expect(ctx.store.requireSession(below).archivedAt).toBe(archivedAt);
});

test("a proposed task keeps a sub-session only while it can still be started, and a question only until it is answered", async () => {
  const ctx = setup();
  const [dismissed, expired, asked] = [await ctx.start("Dismissed"), await ctx.start("Expired"), await ctx.start("Asked")];
  await ctx.settle();
  const proposal = { kind: "proposal", title: "Later", prompt: "more", worktree: false, status: "open", childId: null } as const;
  await ctx.engine.answerProposal(dismissed, ctx.store.addItem(dismissed, proposal).id, false);
  ctx.store.addItem(expired, proposal);
  ctx.store.addItem(asked, { kind: "next_step", recap: "Built.", ask: "Ship it?", actions: [] });
  ctx.tidy();
  expect(ctx.open()).toEqual(["Asked", "Expired"]);

  ctx.engine.sendBetween(ctx.lead.id, asked, "Yes, ship it.");
  await ctx.settle();
  ctx.tidy();
  expect(ctx.open()).toEqual(["Expired"]);
  ctx.tidy(PROPOSAL_LIFETIME_MS / HOUR + 1);
  expect(ctx.open()).toEqual([]);
});

test("a report that still waits for its lead keeps the sub-session, and a day counts from when the lead got it", async () => {
  let finish: (result: TurnResult) => void = () => {};
  const ctx = setup({}, undefined, () => new Promise((done) => (finish = done)));
  void ctx.engine.send(ctx.lead.id, "a long job");
  await until(() => ctx.calls.length === 1);
  const id = await ctx.start("Part");
  await until(() => !ctx.engine.isRunning(id));
  ctx.tidy(100);
  expect(ctx.isArchived(id)).toBe(false);

  finish(reply("The long job is done."));
  await until(() => ctx.store.listMessages(ctx.lead.id).some(({ role }) => role === "note"));
  const note = ctx.store.lastMessage(ctx.lead.id, "note")!;
  // The lead's turn went on for five hours before it got the report.
  ctx.store["db"].run("UPDATE messages SET created_at = created_at + ? WHERE session_id = ? AND seq = ?", [5 * HOUR, ctx.lead.id, note.seq]);
  ctx.tidy(25);
  expect(ctx.isArchived(id)).toBe(false);
  ctx.tidy(30);
  expect(ctx.isArchived(id)).toBe(true);
});

test("messages that wait to go to a sub-session keep it, and so does a shell in its side panel", async () => {
  const store = new Store(":memory:");
  const first = setup({}, store);
  const ids = [await first.start("Queued"), await first.start("Inbox"), await first.start("Shell"), await first.start("Done")];
  await first.settle();
  store.waitingLists<QueuedMessage>("queued").set(ids[0]!, [{ text: "one more thing", attachments: [] }]);
  store.waitingLists<string>("inbox").set(ids[1]!, ["news"]);

  const shell = { read: (id: string) => (id === ids[2] ? "" : null), run: () => {}, close: async () => {} };
  setup({ shell }, store).tidy();
  expect(first.open()).toEqual(["Inbox", "Queued", "Shell"]);
});

test("a finished sub-session takes its own finished ones along, and nobody's reviewer is left behind in the list", async () => {
  const ctx = setup();
  const part = await ctx.start("Part", { review: { vendor: null } });
  await ctx.settle();
  const below = await ctx.start("Below", {}, part);
  await ctx.settle();
  const [reviewer] = ctx.store.listChildren(part).filter((session) => session.reviewOf);
  ctx.engine.bringBack(reviewer!.id);
  expect(ctx.open()).toEqual(["Below", "Part", "Review: Part"]);

  ctx.tidy();
  expect(ctx.open()).toEqual([]);
  expect(ctx.store.requireSession(below).archivedAt).toBe(ctx.store.requireSession(part).archivedAt);
});

test("one the user brought back stays in the list until it has done more work", async () => {
  const ctx = setup();
  const id = await ctx.start("Part");
  await ctx.settle();
  ctx.tidy();
  await Bun.sleep(2);
  ctx.engine.bringBack(id);
  ctx.tidy(200);
  expect(ctx.isArchived(id)).toBe(false);

  await Bun.sleep(2);
  ctx.engine.sendBetween(ctx.lead.id, id, "one more thing");
  await ctx.settle();
  ctx.tidy(200);
  expect(ctx.isArchived(id)).toBe(true);
});

test("sub-sessions that finished before KerfL was started again are tidied too", async () => {
  const path = join(newFolder(), "kerfl.sqlite");
  const before = setup({}, new Store(path));
  const done = await before.start("Done");
  const failed = await before.start("Failed", { prompt: "break halfway" });
  await before.settle();

  const after = setup({}, new Store(path));
  after.engine.recoverAfterRestart();
  after.tidy();
  expect([after.isArchived(done), after.isArchived(failed)]).toEqual([true, false]);
});

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.toString().trim();
}

test("tidying loses no work: the worktree, its branch, its commits and its uncommitted changes stay, and work goes on there", async () => {
  const home = newFolder();
  const repo = join(home, "repo");
  const worktreeRoot = join(home, "worktrees");
  for (const folder of [repo, worktreeRoot]) mkdirSync(folder);
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-m", "first");
  const removed: string[] = [];
  const ctx = setup({ createWorktree: addWorktree, worktreeRoot, removeWorktree: (path, branch) => (removed.push(path), removeWorktree(path, branch)) });
  const id = await ctx.start("Part", { worktree: true, cwd: repo });
  await ctx.settle();
  const { cwd, branch } = ctx.store.requireSession(id);
  writeFileSync(join(cwd, "committed.txt"), "one");
  git(cwd, "add", "committed.txt");
  git(cwd, "commit", "-m", "not merged");
  writeFileSync(join(cwd, "a.txt"), "changed");
  writeFileSync(join(cwd, "untracked.txt"), "new");
  const state = () => [git(cwd, "status", "--porcelain"), git(cwd, "log", "--format=%s"), git(repo, "branch", "--list", branch!)];
  const before = state();

  ctx.tidy();
  expect(ctx.isArchived(id)).toBe(true);
  expect(removed).toEqual([]);
  expect(state()).toEqual(before);
  expect([readFileSync(join(cwd, "a.txt"), "utf8"), existsSync(join(cwd, "untracked.txt"))]).toEqual(["changed", true]);

  await ctx.tool(ctx.lead.id, "send_message", { session: id, text: "and the docs" });
  await ctx.settle();
  expect(ctx.calls.findLast((call) => call.prompt.includes("and the docs"))?.cwd).toBe(cwd);
});

test("a lead can read an archived sub-session, and a message brings it back to work and reports as usual", async () => {
  const ctx = setup();
  const byItself = await ctx.start("Tidied");
  await ctx.settle();
  ctx.tidy();
  const byHand = await ctx.start("Put away");
  await ctx.settle();
  await ctx.tool(ctx.lead.id, "archive_session", { session: byHand });

  for (const id of [byItself, byHand]) {
    expect(ctx.isArchived(id)).toBe(true);
    expect(await ctx.tool(ctx.lead.id, "read_session", { session: id })).toContain("assistant: Done.");
    expect(ctx.engine.family(ctx.lead.id).find((member) => member.id === id)?.state).toBe("idle, archived");
    const heard = ctx.store.listMessages(ctx.lead.id).length;

    expect(await ctx.tool(ctx.lead.id, "send_message", { session: id, text: "one more thing" })).toBe("Sent.");
    await ctx.settle();
    expect(ctx.isArchived(id)).toBe(false);
    expect(ctx.calls.findLast((call) => call.prompt.includes("one more thing"))).toBeDefined();
    const news = ctx.store.listMessages(ctx.lead.id).slice(heard);
    expect(news.find(({ role }) => role === "note")?.text).toContain(`(${id}) finished a turn.`);
  }
});

test("an archived sub-session that a message brought back gets its own wake-up, which archived ones do not", async () => {
  const ctx = setup();
  const id = await ctx.start("Part");
  await ctx.settle();
  ctx.tidy();
  ctx.engine.sendBetween(ctx.lead.id, id, "check CI later");
  await ctx.settle();
  ctx.engine.wakeMe(id, 5, "look at CI");
  ctx.engine.lookAfterSessions(Date.now() + 6 * 60_000);
  await ctx.settle();
  expect(ctx.calls.some((call) => call.prompt.includes("look at CI"))).toBe(true);
});

test("the user's own message brings an archived session back too, and its sub-sessions stay put away", async () => {
  const ctx = setup();
  const id = await ctx.start("Part");
  await ctx.settle();
  ctx.engine.archiveSession(ctx.lead.id);
  await ctx.engine.send(ctx.lead.id, "one more thing");
  expect([ctx.isArchived(ctx.lead.id), ctx.isArchived(id)]).toEqual([false, true]);
});

test("the morning report still counts a tidied sub-session as done, with what it said", async () => {
  const ctx = setup();
  const since = Date.now() - HOUR;
  const id = await ctx.start("Part");
  await ctx.start("Broken", { prompt: "break down" });
  await ctx.settle();
  const now = Date.now() + 26 * HOUR;
  const report = () => morningReport(ctx.store, ctx.engine, since, now).entries;
  const before = report();
  ctx.tidy();
  expect(ctx.open()).toEqual(["Broken"]);

  const after = report();
  const row = after[0]!.subs.find((sub) => sub.id === id);
  expect(row).toMatchObject({ group: "finished", state: "Finished. Archived since.", lastWords: "Done.", stopped: false, archived: true, checks: [] });
  expect(after.map(({ group, subs, lead }) => [lead.title, group, subs.length])).toEqual(before.map(({ group, subs, lead }) => [lead.title, group, subs.length]));
  expect(after[0]!.group).toBe("stuck");
  // Being put away is no news of its own.
  expect(morningReport(ctx.store, ctx.engine, Date.now() + 24 * HOUR, now).entries).toEqual([]);
});
