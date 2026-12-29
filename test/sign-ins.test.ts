import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeStream } from "../src/server/drivers/claude.ts";
import { CodexStream } from "../src/server/drivers/codex.ts";
import { Engine } from "../src/server/engine.ts";
import { morningReport } from "../src/server/morning-report.ts";
import { CHECK_EVERY_MS, isSignInNote, signedOut, SignIns, signInViews, WATCH_SHELL_MS, type Ran } from "../src/server/sign-ins.ts";
import { Store } from "../src/server/store.ts";
import type { AgentEvent, TurnRequest } from "../src/server/types.ts";

/** What the AWS CLI prints once `aws login` has to be run again. */
const RAN_OUT = "aws: [ERROR]: Your session has expired. Please reauthenticate using 'aws login'.";
const WORKS: Ran = { ok: true, out: '{ "Account": "made-up" }', err: "" };
const EXPIRED: Ran = { ok: false, out: "", err: `\n${RAN_OUT}\n` };
const NO_NETWORK: Ran = { ok: false, out: "", err: "Could not connect to the endpoint URL" };
const NO_PROFILE: Ran = { ok: false, out: "", err: "The config profile (release) could not be found" };
const RUNNING = new AbortController().signal;

const profilesOf = (command: string) => signedOut("Bash", { command }, RAN_OUT)?.profiles;

test("the AWS CLI's and the AWS SDKs' words for a sign-in that ran out are spotted in what a command printed", () => {
  for (const words of [
    RAN_OUT,
    "Unable to refresh login credentials because of a change in your password. Please reauthenticate with your new password using 'aws login'.",
    "CredentialsProviderError: Failed to refresh token: Error. Please re-authenticate using aws login",
    "CredentialsProviderError: Your session has expired. Please reauthenticate.",
    "Error: login session is invalid, please reauthenticate",
  ]) {
    expect(signedOut("Bash", { command: "bun deploy.ts" }, `Building…\n${words}\nexit 1`)).toEqual({ kind: "aws", profiles: [] });
  }
  for (const words of ["", "An error occurred (AccessDenied) when calling the ListBuckets operation", "Unable to locate credentials. You can configure credentials by running \"aws login\".", "Run aws login to start."]) {
    expect(signedOut("Bash", { command: "aws s3 ls" }, words)).toBeNull();
  }
});

test("only what a command printed counts, not a page, a file or another agent that quotes the words", () => {
  for (const tool of ["Bash", "Shell", "TaskOutput"]) expect(signedOut(tool, {}, RAN_OUT)).not.toBeNull();
  for (const tool of ["Read", "Grep", "WebFetch", "Agent", "mcp__kerfl__read_session"]) expect(signedOut(tool, { file_path: "/work/README.md" }, RAN_OUT)).toBeNull();
  expect(signedOut("Read", { file_path: "/tmp/claude/work/tasks/b1.output" }, RAN_OUT)).toEqual({ kind: "aws", profiles: [] });
});

test("the profile is the one the command named, however it did, and only one that can be typed as it is", () => {
  expect(profilesOf("aws s3 ls --profile staging")).toEqual(["staging"]);
  expect(profilesOf("aws --profile=staging s3 ls && aws s3 ls --profile 'team/live'")).toEqual(["staging", "team/live"]);
  expect(profilesOf('cd app; AWS_PROFILE="staging" bun deploy.ts')).toEqual(["staging"]);
  expect(profilesOf("export AWS_PROFILE=staging\naws s3 ls")).toEqual(["staging"]);
  expect(profilesOf("aws s3 ls --profile default")).toEqual([]);
  for (const command of ["aws s3 ls", 'aws s3 ls --profile "$P"', "aws s3 ls --profile 'a; rm -rf x'", "aws s3 ls --profile $(cat p)", "aws s3 ls --profile -x"]) expect(profilesOf(command)).toEqual([]);
});

test("both drivers spot it in all that a command printed, also far past what the conversation keeps, and never in what the agent says", () => {
  const long = `${"a line of the build\n".repeat(200)}${RAN_OUT}`;
  const claude: AgentEvent[] = [];
  const stream = new ClaudeStream((event) => claude.push(event));
  const push = (message: object) => stream.push(JSON.stringify(message));
  const call = (id: string, name: string, input: object, more: object = {}) => push({ type: "assistant", ...more, message: { content: [{ type: "tool_use", id, name, input }] } });
  const answer = (id: string, content: string, more: object = {}) => push({ type: "user", ...more, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }] } });
  call("t1", "Bash", { command: "aws s3 ls --profile staging" });
  answer("t1", long);
  call("t2", "Read", { file_path: "/work/notes.md" });
  answer("t2", RAN_OUT);
  push({ type: "assistant", message: { content: [{ type: "text", text: RAN_OUT }] } });
  call("t3", "Bash", { command: "aws s3 ls" }, { parent_tool_use_id: "agent-1" });
  answer("t3", RAN_OUT, { parent_tool_use_id: "agent-1" });
  const spotted = (events: AgentEvent[]) => events.filter((event) => event.type === "signed_out");
  expect(spotted(claude)).toEqual([{ type: "signed_out", kind: "aws", profiles: ["staging"] }, { type: "signed_out", kind: "aws", profiles: [] }]);

  const codex: AgentEvent[] = [];
  const other = new CodexStream((event) => codex.push(event));
  const item = (item: object) => other.push(JSON.stringify({ type: "item.completed", item }));
  item({ id: "1", type: "command_execution", command: "/bin/zsh -lc 'aws s3 ls --profile staging'", aggregated_output: long, exit_code: 255, status: "failed" });
  item({ id: "2", type: "agent_message", text: RAN_OUT });
  item({ id: "3", type: "mcp_tool_call", server: "docs", tool: "read", aggregated_output: RAN_OUT, status: "completed" });
  expect(spotted(codex)).toEqual([{ type: "signed_out", kind: "aws", profiles: ["staging"] }]);
});

/** The sign-ins with an `aws` that answers by profile, "" being the one it takes by itself, and a clock that stands still. */
function setup(store = new Store(":memory:")) {
  const aws = { answers: { "": EXPIRED } as Record<string, Ran>, sources: {} as Record<string, string>, checks: [] as string[], asked: [] as string[] };
  const shell = { busy: false, typed: [] as string[] };
  const clock = { now: 1_000_000 };
  const told: string[] = [];
  const changes = { count: 0 };
  const runs = async (cmd: string[]): Promise<Ran> => {
    const profile = cmd.includes("--profile") ? cmd.at(-1)! : "";
    if (cmd[1] === "configure") {
      aws.asked.push(profile);
      return { ok: profile in aws.sources, out: `${aws.sources[profile] ?? ""}\n`, err: "" };
    }
    expect(cmd.slice(0, 3)).toEqual(["aws", "sts", "get-caller-identity"]);
    aws.checks.push(profile);
    return aws.answers[profile] ?? NO_PROFILE;
  };
  const port = {
    tell: (sessionId: string, text: string) => void told.push(`${sessionId}: ${text}`),
    type: (sessionId: string, command: string) => void shell.typed.push(`${sessionId}: ${command}`),
    isShellBusy: async () => shell.busy,
    changed: () => void changes.count++,
  };
  const signIns = new SignIns(store, port, runs, () => clock.now);
  const failed = (sessionId: string | null, ...profiles: string[]) => signIns.failed(sessionId, { kind: "aws", profiles }, RUNNING);
  const look = async () => {
    signIns.look();
    await Bun.sleep(1);
  };
  const names = () => signInViews(store).map(({ name }) => name);
  return { store, aws, shell, clock, told, changes, port, runs, signIns, failed, look, names };
}

test("several sessions that run into it make one notice, with one check, and each is told once", async () => {
  const { store, aws, told, changes, failed, clock } = setup();
  await Promise.all([failed("one"), failed("two")]);
  await failed("one");
  clock.now += 5000;
  await failed("three");
  expect(signInViews(store)).toEqual([{ id: "aws", name: "AWS", command: "aws login", since: 1_000_000 }]);
  expect(aws.checks).toEqual([""]);
  expect(changes.count).toBe(1);
  expect(told.map((line) => line.split(":")[0])).toEqual(["one", "two", "three"]);
  expect(told[0]).toBe(
    "one: [From KerfL: the AWS sign-in on this Mac has run out. KerfL has told the user, who signs in again themselves: do not ask them to, and do not run `aws login` yourself. " +
      "Carry on with whatever does not need it, and say in your report what waits for it. KerfL tells you here once it works again.]",
  );
});

test("words that a command only quoted raise no notice, since the check has the last word", async () => {
  for (const answer of [WORKS, NO_NETWORK, null]) {
    const { aws, told, names, failed, clock } = setup();
    aws.answers[""] = answer;
    for (let i = 0; i < 3; i++) await failed("one");
    expect(aws.checks).toHaveLength(1);
    clock.now += CHECK_EVERY_MS;
    await failed("one");
    expect(aws.checks).toHaveLength(2);
    expect([names(), told]).toEqual([[], []]);
  }
});

test("each profile has a notice of its own, and a name that is no AWS profile falls back to the usual one", async () => {
  const { store, aws, failed, names } = setup();
  aws.answers.staging = EXPIRED;
  await failed("one", "staging");
  expect(signInViews(store)).toEqual([{ id: "aws:staging", name: "AWS (staging)", command: "aws login --profile staging", since: 1_000_000 }]);
  await failed("two", "release");
  expect(names()).toEqual(["AWS (staging)", "AWS"]);
});

test("a profile that takes its sign-in from another one leads to that one's notice", async () => {
  const { aws, told, failed, names } = setup();
  Object.assign(aws.answers, { deploy: EXPIRED, admin: EXPIRED });
  Object.assign(aws.sources, { deploy: "admin", admin: "default" });
  await failed("one", "deploy");
  await failed("two");
  expect(names()).toEqual(["AWS"]);
  expect(told).toHaveLength(2);
});

test("the default profile leads to the one it takes its sign-in from too, whether the command named it or not", async () => {
  const { aws, told, failed, look, clock, store, names } = setup();
  Object.assign(aws.answers, { deploy: EXPIRED, admin: EXPIRED });
  Object.assign(aws.sources, { "": "admin", deploy: "default" });
  await failed("one");
  await failed("two", ...signedOut("Bash", { command: "aws s3 ls --profile default" }, RAN_OUT)!.profiles);
  await failed("three", "deploy");
  expect(signInViews(store).map(({ name, command }) => [name, command])).toEqual([["AWS (admin)", "aws login --profile admin"]]);
  expect(told).toHaveLength(3);
  aws.answers[""] = aws.answers.admin = WORKS;
  clock.now += CHECK_EVERY_MS;
  await look();
  expect([names(), told.length]).toEqual([[], 6]);
});

test("a profile that names itself as its source is asked for it once", async () => {
  const { aws, failed, names } = setup();
  aws.answers.self = EXPIRED;
  Object.assign(aws.sources, { self: "self", "": "default" });
  await failed("one", "self");
  await failed("one");
  expect(names()).toEqual(["AWS (self)", "AWS"]);
  expect(aws.asked).toEqual(["self", ""]);
});

test("when that other one works by its own check, the notice is about the profile itself and stays", async () => {
  const { aws, failed, names, look, clock } = setup();
  Object.assign(aws.answers, { "": WORKS, deploy: EXPIRED });
  aws.sources.deploy = "default";
  await failed("one", "deploy");
  clock.now += CHECK_EVERY_MS;
  await look();
  expect(names()).toEqual(["AWS (deploy)"]);
});

test("while the notice is up the check runs once a minute at most, and no answer leaves it up", async () => {
  const { aws, failed, look, clock, names, told } = setup();
  await look();
  expect(aws.checks).toEqual([]);
  await failed("one");
  aws.answers[""] = NO_NETWORK;
  for (let seconds = 0; seconds < 180; seconds += 3) {
    clock.now += 3000;
    await look();
  }
  expect(aws.checks).toHaveLength(4);
  expect(names()).toEqual(["AWS"]);
  // A session that runs into it now is told all the same, though the check cannot say anything.
  await failed("two");
  expect(told).toHaveLength(2);
});

test("when it works again the notice goes, each session that was told hears so once, and the next time is news again", async () => {
  const { aws, failed, look, clock, names, told, changes } = setup();
  await failed("one");
  await failed("two");
  aws.answers[""] = WORKS;
  clock.now += CHECK_EVERY_MS;
  await look();
  await look();
  expect(names()).toEqual([]);
  expect(changes.count).toBe(2);
  expect(told.slice(2)).toEqual(["one", "two"].map((id) => `${id}: [From KerfL: the AWS sign-in works again. Carry on with what waited for it.]`));

  aws.answers[""] = EXPIRED;
  await failed("one");
  expect(names()).toEqual(["AWS"]);
  expect(told).toHaveLength(5);
});

test("a session waits only for the sign-in it was told of", async () => {
  const { aws, failed, look, clock, names, told } = setup();
  aws.answers.staging = EXPIRED;
  await failed("one");
  await failed("one", "staging");
  await failed("two", "staging");
  aws.answers[""] = WORKS;
  clock.now += CHECK_EVERY_MS;
  await look();
  expect(names()).toEqual(["AWS (staging)"]);
  expect(told.slice(3)).toEqual(["one: [From KerfL: the AWS sign-in works again. Carry on with what waited for it.]"]);
  aws.answers.staging = WORKS;
  clock.now += CHECK_EVERY_MS;
  await look();
  expect(told.slice(4).map((line) => line.split(" sign-in")[0])).toEqual(["one: [From KerfL: the AWS (staging)", "two: [From KerfL: the AWS (staging)"]);
});

test("the button types the command into the shell, and the check runs at once then and when the command has ended", async () => {
  const { aws, shell, failed, look, names, signIns, told } = setup();
  await failed("one");
  await signIns.signIn("other", "aws");
  await Bun.sleep(1);
  expect(shell.typed).toEqual(["other: aws login"]);
  expect(aws.checks).toHaveLength(2);
  shell.busy = true;
  await look();
  await look();
  expect(aws.checks).toHaveLength(2);
  aws.answers[""] = WORKS;
  shell.busy = false;
  await look();
  expect(aws.checks).toHaveLength(3);
  expect(names()).toEqual([]);
  expect(told.at(-1)).toStartWith("one: [From KerfL: the AWS sign-in works again.");
  await expect(signIns.signIn("other", "aws")).rejects.toThrow("This sign-in works again.");
});

test("what the user runs in that shell later does not have the check run each time", async () => {
  const { aws, shell, failed, look, signIns } = setup();
  await failed("one");
  await signIns.signIn("one", "aws");
  await Bun.sleep(1);
  for (let i = 0; i < 10; i++) {
    shell.busy = !shell.busy;
    await look();
  }
  expect(aws.checks).toHaveLength(5);
});

test("a sign-in that is never finished has the shell watched for a while only", async () => {
  const { shell, port, failed, look, clock, signIns } = setup();
  let looks = 0;
  port.isShellBusy = async () => Boolean(++looks) && shell.busy;
  await failed("one");
  await signIns.signIn("one", "aws");
  await look();
  expect(looks).toBe(2);
  clock.now += WATCH_SHELL_MS;
  for (let i = 0; i < 3; i++) await look();
  expect(looks).toBe(2);
});

test("nothing is typed into a shell in which a command runs", async () => {
  const { shell, failed, signIns } = setup();
  await failed("one");
  shell.busy = true;
  await expect(signIns.signIn("one", "aws")).rejects.toThrow("Something still runs in this session's shell, so KerfL typed nothing. Finish that first, or run aws login in another shell.");
  await Bun.sleep(1);
  expect(shell.typed).toEqual([]);
});

test("the notice and who was told are kept over a restart of KerfL", async () => {
  const { store, failed, port, runs, aws, told, clock } = setup();
  await failed("one");
  aws.answers[""] = WORKS;
  const after = new SignIns(store, port, runs, () => clock.now + CHECK_EVERY_MS);
  after.look();
  await Bun.sleep(1);
  expect(signInViews(store)).toEqual([]);
  expect(told).toHaveLength(2);
});

test("a notice shows in the morning report until the sign-in works again, whenever it came up", async () => {
  const { store, failed, look, aws, clock } = setup();
  await failed("one");
  const engine = new Engine(store, { port: 0, accounts: [] }, {});
  const listed = () => morningReport(store, engine, Date.now()).signIns.map(({ command }) => command);
  expect(listed()).toEqual(["aws login"]);
  aws.answers[""] = WORKS;
  clock.now += CHECK_EVERY_MS;
  await look();
  expect(listed()).toEqual([]);
});

/** An engine whose agent runs a command that needs the sign-in in each turn that says "deploy", and ends its turn when told. */
function engineWith(steers = true) {
  const store = new Store(":memory:");
  const base = setup(store);
  const prompts: string[] = [];
  const steered: string[] = [];
  let release = Promise.withResolvers<void>();
  const runTurn = async (request: TurnRequest) => {
    prompts.push(request.prompt);
    if (steers) request.onSteerable?.((text) => Boolean(steered.push(text)));
    if (request.prompt.startsWith("deploy")) {
      request.onEvent({ type: "tool", id: "t1", name: "Bash", summary: "aws s3 ls" });
      request.onEvent({ type: "tool_result", id: "t1", ok: false, summary: RAN_OUT });
      request.onEvent({ type: "signed_out", kind: "aws", profiles: [] });
      await Promise.race([release.promise, new Promise((resolve) => request.signal.addEventListener("abort", resolve))]);
    }
    request.onSteerable?.(null);
    const outcome = request.signal.aborted ? { status: "stopped" as const } : { status: "ok" as const };
    return { outcome, nativeSessionId: "native-1", text: request.signal.aborted ? "" : "done" };
  };
  const signIns = new SignIns(store, { ...base.port, tell: (id, text) => engine.tell(id, text) }, base.runs, () => base.clock.now);
  const engine: Engine = new Engine(store, { port: 0, accounts: [{ id: "a", vendor: "claude" }] }, { claude: { runTurn } }, { signIns });
  const session = (more: object = {}) => store.createSession({ title: "Work", cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "auto", ...more }).id;
  const notes = (id: string) => store.listMessages(id).filter(({ role }) => role === "note").map(({ text }) => text);
  const renew = async () => {
    base.aws.answers[""] = WORKS;
    base.clock.now += CHECK_EVERY_MS;
    signIns.look();
    await Bun.sleep(5);
  };
  /** Ends the turns that wait; one that starts later waits again. */
  const end = () => {
    release.resolve();
    release = Promise.withResolvers<void>();
  };
  return { ...base, engine, session, prompts, steered, notes, renew, end };
}

test("the agent is told in the middle of its turn, and a turn starts for it once the sign-in works again", async () => {
  const { engine, session, prompts, steered, notes, renew, end, names } = engineWith();
  const [one, two] = [session(), session()];
  const turns = [engine.send(one, "deploy"), engine.send(two, "deploy")];
  await Bun.sleep(5);
  expect(names()).toEqual(["AWS"]);
  expect(steered).toHaveLength(2);
  expect(steered[0]).toStartWith("[From KerfL: the AWS sign-in on this Mac has run out.");
  end();
  await Promise.all(turns);
  expect(prompts).toHaveLength(2);
  await renew();
  expect(names()).toEqual([]);
  expect(prompts.slice(2).every((prompt) => prompt.startsWith("[From KerfL: the AWS sign-in works again."))).toBe(true);
  expect(prompts).toHaveLength(4);
  for (const id of [one, two]) expect(notes(id)).toHaveLength(2);
});

test("an agent that takes nothing in the middle of a turn is told right after it", async () => {
  const { engine, session, prompts, end } = engineWith(false);
  const turn = engine.send(session(), "deploy");
  await Bun.sleep(5);
  expect(prompts).toHaveLength(1);
  end();
  await turn;
  await Bun.sleep(5);
  expect(prompts[1]).toStartWith("[From KerfL: the AWS sign-in on this Mac has run out.");
});

test("a session the user stopped, archived or deleted is not started again by the news", async () => {
  const { engine, session, prompts, renew, end } = engineWith();
  const [stopped, archived, deleted] = [session(), session(), session()];
  const turns = [stopped, archived, deleted].map((id) => engine.send(id, "deploy"));
  await Bun.sleep(5);
  engine.stop(stopped);
  end();
  await Promise.all(turns);
  engine.archiveSession(archived);
  await engine.deleteSession(deleted);
  await renew();
  expect(prompts).toHaveLength(3);
});

test("stopping an agent that takes nothing in the middle of a turn drops the news that waited for its end", async () => {
  const { engine, session, prompts, notes, end } = engineWith(false);
  const id = session();
  const turn = engine.send(id, "deploy");
  await Bun.sleep(5);
  expect(engine.hasMessagesWaiting(id)).toBe(true);
  engine.stop(id);
  await turn;
  await Bun.sleep(5);
  expect([prompts, notes(id), engine.hasMessagesWaiting(id)]).toEqual([["deploy"], [], false]);
  end();
});

test("and so it does when the sign-in came to work again during that turn", async () => {
  const { engine, session, store, prompts, notes, renew, end } = engineWith(false);
  const id = session();
  const told = engine.send(id, "deploy");
  await Bun.sleep(5);
  end();
  await told;
  await Bun.sleep(5);
  expect(notes(id)).toEqual([expect.stringContaining("the AWS sign-in on this Mac has run out")]);
  const stopped = engine.send(id, "deploy again");
  await Bun.sleep(5);
  await renew();
  expect(store.waitingLists("inbox").get(id)).toEqual([expect.stringContaining("the AWS sign-in works again")]);
  engine.stop(id);
  await stopped;
  await Bun.sleep(5);
  expect([prompts.length, notes(id).length, engine.hasMessagesWaiting(id)]).toEqual([3, 1, false]);
});

test("what another session sent meanwhile still goes to a stopped session, without the news", async () => {
  const { engine, session, notes } = engineWith(false);
  const lead = session();
  const id = session({ parentId: lead });
  const turn = engine.send(id, "deploy");
  await Bun.sleep(5);
  engine.sendBetween(lead, id, "Do the docs first.");
  engine.stop(id);
  await turn;
  await Bun.sleep(5);
  expect(notes(id)).toEqual(['[Message from the parent session "Work"]\nDo the docs first.']);
});

test("both lines are known as news of a sign-in, also for a profile, and a message that quotes one is not", async () => {
  const { failed, look, aws, clock, told } = setup();
  aws.answers.staging = EXPIRED;
  await failed("one");
  await failed("one", "staging");
  aws.answers[""] = aws.answers.staging = WORKS;
  clock.now += CHECK_EVERY_MS;
  await look();
  const lines = told.map((line) => line.slice("one: ".length));
  expect(lines).toHaveLength(4);
  for (const line of lines) {
    expect(isSignInNote(line)).toBe(true);
    expect(isSignInNote(`[Message from the parent session "Work"]\n${line}`)).toBe(false);
  }
});

test("a turn stopped before the check has answered is told nothing", async () => {
  const { signIns, told, names } = setup();
  const stop = new AbortController();
  const noted = signIns.failed("one", { kind: "aws", profiles: [] }, stop.signal);
  stop.abort();
  await noted;
  expect(names()).toEqual(["AWS"]);
  expect(told).toEqual([]);
});

test("a reviewer that runs into it raises the notice and is told nothing itself", async () => {
  const { engine, session, steered, prompts, names, end } = engineWith();
  const reviewer = session({ reviewOf: session() });
  const turn = engine.send(reviewer, "deploy");
  await Bun.sleep(5);
  end();
  await turn;
  expect(names()).toEqual(["AWS"]);
  expect([steered, prompts.length]).toEqual([[], 1]);
});

const folder = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-sign-ins-")));
const path = process.env.PATH;
const state = join(folder, "state");
/** A stand-in `aws` that answers by the file `state`, and notes how it was called. */
mkdirSync(join(folder, "bin"));
writeFileSync(
  join(folder, "bin/aws"),
  `#!/bin/sh
echo "$* key=\${AWS_ACCESS_KEY_ID:-none}" >> "${folder}/log"
[ "$1" = configure ] && exit 1
case "$(cat "${state}")" in
  works) echo '{ "Account": "made-up" }' ;;
  *) echo "\n${RAN_OUT}" >&2; exit 255 ;;
esac
`,
  { mode: 0o755 },
);
beforeEach(() => writeFileSync(join(folder, "log"), ""));
afterAll(() => {
  process.env.PATH = path;
  delete process.env.AWS_ACCESS_KEY_ID;
  rmSync(folder, { recursive: true, force: true });
});

test("the check runs the program itself, with the surroundings an agent's commands have, and signs in nowhere", async () => {
  process.env.PATH = `${folder}/bin:/usr/bin:/bin`;
  process.env.AWS_ACCESS_KEY_ID = "made-up";
  const { port, store, clock, told } = setup();
  const signIns = new SignIns(store, port, undefined, () => clock.now);
  writeFileSync(state, "expired");
  await signIns.failed("one", { kind: "aws", profiles: ["staging"] }, RUNNING);
  expect(signInViews(store).map(({ command }) => command)).toEqual(["aws login --profile staging"]);
  writeFileSync(state, "works");
  clock.now += CHECK_EVERY_MS;
  signIns.look();
  for (let tries = 0; told.length < 2 && tries < 200; tries++) await Bun.sleep(20);
  expect(signInViews(store)).toEqual([]);
  expect(readFileSync(join(folder, "log"), "utf8").trim().split("\n")).toEqual([
    "sts get-caller-identity --profile staging key=none",
    "configure get source_profile --profile staging key=none",
    "sts get-caller-identity --profile staging key=none",
  ]);
  expect(told.join()).not.toContain("made-up");
});

test("without the program there is no notice", async () => {
  process.env.PATH = join(folder, "nothing");
  const { port, store, told } = setup();
  await new SignIns(store, port).failed("one", { kind: "aws", profiles: [] }, RUNNING);
  expect([signInViews(store), told]).toEqual([[], []]);
});
