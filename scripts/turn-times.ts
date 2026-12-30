/**
 * Times each stage of a turn on the real `claude`, through KerfL and without it: where the seconds before the first word go.
 *
 *   bun scripts/turn-times.ts --account <id> [--root <checkout>] [--model opus] [--effort xhigh] [--runs 3] [--only <cases>] [--json <file>]
 *
 * This sends real, short messages on that login of `~/.kerfl/config.json`, which counts towards its usage. Everything else is
 * its own: it compiles the engine of `--root` (this checkout by default) and runs it on a spare port with a data folder in
 * the temp folder. A login with an `env` is refused, since that may be a gateway that is paid by the message.
 *
 * Each case is one way for a message to come in:
 *   plain     `claude -p` with nothing of KerfL's
 *   open      a `claude` that is open and ready, as in a terminal
 *   fresh     the first message of a new KerfL session, sent at once
 *   typed     the first message of a new session, 4 seconds after its first key
 *   next      a message 4 seconds after the turn before it ended
 *   later     the same, with nothing started ahead: over 5 minutes later, or after another session
 *   side      a side question (/btw)
 *   low, medium, high, xhigh, max
 *             the case `next` at another effort level, one after the other in one session; only when named with --only
 *             and with as many questions in --ask, split by "|", as there are levels and one more
 *   busy      a message sent 10 seconds into a turn whose agent is in the middle of a command of 15 seconds
 *   writing   the same, while the agent writes a long answer
 *   aside     a side question (/btw) 8 seconds into a turn whose agent is in the middle of a command of a minute
 *   asidelong the same, while the agent writes a long answer
 * With --server-delay <ms> the sessions also have a tool server that takes that long to connect, as a slow one of the user's.
 * With --grow <tokens> each session's first message brings about so much made-up text along. That one is the case `cold`: the
 * model reads it all for the first time, as it does the whole of a long session once the cache has forgotten it.
 * A stand-in on the PATH passes everything to the real `claude` and notes when it came by. Times are medians, in ms from
 * sending the message; one below zero was over before that.
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { buildEngine, freePort, option, runFolder, writePowerTools } from "./stand-in.ts";

const realTemp = process.env.TMPDIR ?? "/tmp";
const root = resolve(option("root", join(import.meta.dir, "..")));
const runs = Number(option("runs", "3"));
const model = option("model", "opus");
const effort = option("effort", "xhigh");
const only = option("only", "").split(",").filter(Boolean);
const questions = option("ask", "What is 1+1? Answer with the number only.").split("|").map((one) => one.trim());
const question = questions[0]!;
const grow = Number(option("grow", "0"));
const accountId = option("account", "");
const serverDelay = Number(option("server-delay", "0"));

const config = JSON.parse(readFileSync(join(homedir(), ".kerfl/config.json"), "utf8")) as { accounts: { id: string; vendor: string; configDir?: string; env?: object }[] };
const logins = config.accounts.filter(({ vendor, env }) => vendor === "claude" && !env);
const account = logins.find(({ id }) => id === accountId);
if (!account) throw new Error(`Name a login with --account: ${logins.map(({ id }) => id).join(", ")}.`);

/** How long a `claude` that was started ahead gets to be ready. */
const READY_MS = 4000;

const home = runFolder("turn-times");
const log = join(home, "claude.log");
const folder = join(home, "work");
for (const path of [folder, join(home, "bin")]) mkdirSync(path, { recursive: true });
if (serverDelay) {
  // A project's own server, which its settings let start.
  const server = `await Bun.sleep(${serverDelay}); for await (const line of console) { const { id, method, params } = JSON.parse(line); if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } } : { tools: [{ name: "slow_tool", description: "Does nothing", inputSchema: { type: "object" } }] } })); }`;
  mkdirSync(join(folder, ".claude"));
  writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { slow: { command: "bun", args: ["-e", server] } } }));
  writeFileSync(join(folder, ".claude/settings.local.json"), JSON.stringify({ enableAllProjectMcpServers: true }));
}
const claude = Bun.which("claude");
if (!claude) throw new Error("There is no claude on the PATH.");

/** Notes when each kind of line first came by after the last message, and passes everything on as it is. */
const STAND_IN = `#!/usr/bin/env bun
const { appendFileSync } = require("node:fs");
const now = () => performance.timeOrigin + performance.now();
const args = process.argv.slice(2);
const kind = args.includes("--claude-in-chrome-mcp") ? "browsers" : args.includes("--no-session-persistence") ? "small" : args[0] === "-p" ? "turn" : "other";
const note = (stage, more = {}) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, kind, stage, at: now(), ...more }) + "\\n");
note("started", { startedAt: performance.timeOrigin });
const child = Bun.spawn([${JSON.stringify(claude)}, ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, PATH: process.env.PATH.split(":").slice(1).join(":") } });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
let seen = new Set();
const once = (stage, more) => { if (!seen.has(stage)) { seen.add(stage); note(stage, more); } };
void (async () => {
  for await (const chunk of process.stdin) {
    if (kind === "turn" && (!args.includes("--input-format") || String(chunk).startsWith('{"type":"user"'))) { seen = new Set(); note("asked"); }
    child.stdin.write(chunk); child.stdin.flush();
  }
  child.stdin.end();
})();
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of child.stdout) {
  process.stdout.write(chunk);
  if (kind !== "turn") continue;
  buffer += decoder.decode(chunk, { stream: true });
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
    let event; try { event = JSON.parse(buffer.slice(0, at)); } catch {}
    buffer = buffer.slice(at + 1);
    if (!event) continue;
    if (event.type === "system" && event.subtype === "init") once("init", { conversation: event.session_id, servers: event.mcp_servers?.map((server) => server.name + " " + server.status), tools: event.tools?.length });
    // It reads a message sent into a running turn only at its next step, and what it wrote before that answers another one.
    if (event.type === "user" && event.isReplay && event.origin?.kind !== "task-notification") { once("read"); for (const stage of ["replying", "thinking", "text", "result"]) seen.delete(stage); }
    if (event.type === "stream_event" && !event.parent_tool_use_id) {
      if (event.event.type === "message_start") once("replying", { usage: event.event.message.usage });
      if (event.event.content_block?.type === "thinking") once("thinking");
      if (event.event.delta?.type === "text_delta") once("text");
    }
    if (event.type === "result") once("result", { usage: event.usage, api: event.duration_api_ms, own: event.duration_ms, failed: event.is_error ? event.result : undefined });
  }
}
const exitCode = await child.exited;
note("gone");
process.exit(exitCode);
`;
writeFileSync(join(home, "bin/claude"), STAND_IN, { mode: 0o755 });

interface Note { pid: number; kind: string; stage: string; at: number; [more: string]: any }
const notes = (): Note[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const now = () => performance.timeOrigin + performance.now();

const engineEnv = { ...process.env, TMPDIR: realTemp, PATH: `${join(home, "bin")}:${process.env.PATH}`, KERFL_HOME: home, KERFL_POWER_TOOLS: writePowerTools(join(home, "power")), NODE_ENV: "production" };

/** The stages in the order they come, and what each row of the table is called. */
const STAGES = { started: "claude started", asked: "claude has the message", init: "its turn begins", read: "claude takes it in", replying: "the model replies", thinking: "it thinks", text: "first word leaves claude", shown: "first word reaches the page", result: "claude is done", ended: "KerfL's turn has ended" };
type Stage = keyof typeof STAGES;
type Times = Partial<Record<Stage, number>> & { cached?: number; written?: number; load: number };
const results: Record<string, Times[]> = {};

/** The stages of the process that got a message at or after `from`, in ms from then. */
function stagesSince(from: number): Times {
  const all = notes();
  const asked = all.find((note) => note.stage === "asked" && note.at >= from);
  if (!asked) throw new Error("No claude got the message.");
  const own = all.filter((note) => note.pid === asked.pid);
  const read = own.find((note) => note.stage === "read" && note.at >= asked.at)?.at ?? asked.at;
  const times: Times = { load: Math.round(loadavg()[0]! * 10) / 10, started: own[0]!.startedAt - from, asked: asked.at - from };
  for (const note of own) {
    const isAnswer = ["replying", "thinking", "text", "result"].includes(note.stage);
    if (note.at < (isAnswer ? read : asked.at) || note.stage in times || !(note.stage in STAGES)) continue;
    times[note.stage as Stage] = note.at - from;
    if (note.stage === "replying") Object.assign(times, { cached: note.usage.cache_read_input_tokens, written: note.usage.cache_creation_input_tokens });
    if (note.failed) throw new Error(note.failed);
    if (note.servers?.some((server: string) => server === "kerfl failed")) throw new Error("KerfL's own tools did not reach claude.");
  }
  return times;
}

function record(name: string, times: Times) {
  (results[name] ??= []).push(times);
  const said = Object.entries(times).map(([stage, ms]) => `${stage} ${Math.round(ms as number)}`);
  console.log(`${name.padEnd(9)} ${said.join("  ")}`);
}

const plainArgs = ["-p", "--model", model, "--effort", effort, "--verbose", "--output-format", "stream-json", "--include-partial-messages"];
const plainEnv = { ...engineEnv, ...(account.configDir ? { CLAUDE_CONFIG_DIR: account.configDir } : {}) };
const userLine = `${JSON.stringify({ type: "user", message: { role: "user", content: question } })}\n`;

async function plain() {
  const from = now();
  const run = Bun.spawn([join(home, "bin/claude"), ...plainArgs], { cwd: folder, env: plainEnv, stdin: Buffer.from(question), stdout: "ignore", stderr: "inherit" });
  await run.exited;
  record("plain", stagesSince(from));
}

async function open() {
  const run = Bun.spawn([join(home, "bin/claude"), ...plainArgs, "--input-format", "stream-json"], { cwd: folder, env: plainEnv, stdin: "pipe", stdout: "ignore", stderr: "inherit" });
  await Bun.sleep(READY_MS);
  const from = now();
  run.stdin.write(userLine);
  await run.stdin.end();
  await run.exited;
  record("open", stagesSince(from));
}

/** A KerfL of its own. */
async function startKerfl() {
  const accounts = [account, ...logins.filter((login) => login !== account)];
  writeFileSync(join(home, "config.json"), JSON.stringify({ accounts, lidClosed: { keepAwake: false } }));
  const binary = await buildEngine(root, home);
  const engine = Bun.spawn([binary], { env: { ...engineEnv, PORT: String(freePort()) }, stdout: "pipe", stderr: Bun.file(join(home, "engine.log")) });
  const reader = engine.stdout.getReader();
  let said = "";
  while (!said.includes("is running at")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The engine did not start.");
    said += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const base = said.match(/http:\/\/[^\s]+?(?=\/?\s)/)![0];
  const post = async (path: string, body: object) => {
    const answer = await fetch(`${base}/api/sessions${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!answer.ok) throw new Error(await answer.text());
    return (await answer.json()) as any;
  };
  const patch = async (id: string, change: object) => {
    const answer = await fetch(`${base}/api/sessions/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(change) });
    if (!answer.ok) throw new Error(await answer.text());
  };
  // The app has run for a while when a message comes, so its first look for the user's Chrome is over: a head start brings that about.
  const { id } = await post("", { cwd: folder, accountId: account.id, model, effort });
  await post(`/${id}/prepare`, { typing: true });
  await Bun.sleep(READY_MS);
  return { engine, base, post, patch };
}
type Kerfl = Awaited<ReturnType<typeof startKerfl>>;

/** Sends a message and waits until its turn is over. */
async function send({ base, post }: Kerfl, id: string, text = question): Promise<Times> {
  const events = await fetch(`${base}/api/sessions/${id}/events`);
  const from = now();
  let shown = 0;
  const listen = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of events.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let at = buffer.indexOf("\n\n"); at !== -1; at = buffer.indexOf("\n\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (!line.startsWith("data: ")) continue;
        const event = JSON.parse(line.slice(6));
        if (event.kind === "agent" && event.event.type === "text_delta") shown ||= now();
        if (event.kind === "state" && !event.running) return now();
      }
    }
    throw new Error("The engine is gone.");
  })();
  await post(`/${id}/messages`, { text });
  const ended = await listen;
  const times = stagesSince(from);
  return { ...times, ...(shown ? { shown: shown - from } : {}), ended: ended - from };
}

/** English words, no two sessions the same from the first on, so that nothing of it is in the cache. A word is about one token. */
const WORDS = "the engine reads a session and sends only what changed so each page stays quick while one turn streams its answer to the user".split(" ");
const text = (tokens: number) => `Notes ${crypto.randomUUID()}, only to keep in mind:\n${Array.from({ length: Math.ceil(tokens / 21) }, () => Array.from({ length: 20 }, () => WORDS[Math.floor(Math.random() * WORDS.length)]).join(" ")).join("\n")}\n\n`;
const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const sleeping = (seconds: number) => `Run this one command in Bash, in the foreground, and then say done: python3 -c 'import time; time.sleep(${seconds})'`;
const BUSY = {
  busy: sleeping(15),
  writing: "Write about 1200 words on how a letter travels by post, from memory and without any tool.",
};
/** What the agent does while it is asked a side question. It has to go on for longer than the answer takes. */
const ASIDE = { aside: sleeping(60), asidelong: BUSY.writing.replace("1200", "4000") };
const ASIDE_AFTER_MS = 8000;

/** Asks a side question in a session. `ended` is when the answer is there, which the page shows whole. */
async function askAside({ base, post }: Kerfl, id: string): Promise<Times> {
  const from = now();
  const { answer } = await post(`/${id}/side-question`, { text: question });
  const answered = now();
  const { running } = (await (await fetch(`${base}/api/sessions/${id}`)).json()) as { running: boolean };
  console.log(`         answer: ${JSON.stringify(answer)}, the session's turn ${running ? "still runs" : "is over"}`);
  return { ...stagesSince(from), ended: answered - from };
}

const wanted = (name: string) => only.length === 0 || only.includes(name);
console.log(`${root}\n${model} at ${effort} on ${account.id}, load ${loadavg()[0]!.toFixed(1)}`);
if (wanted("plain")) for (let run = 0; run < runs; run++) await plain();
if (wanted("open")) for (let run = 0; run < runs; run++) await open();

if (["fresh", "typed", "next", "later", "side", "busy", "writing", "aside", "asidelong", ...LEVELS].some(wanted)) {
  const kerfl = await startKerfl();
  const newSession = async (): Promise<string> => (await kerfl.post("", { cwd: folder, accountId: account.id, model, effort })).id;
  try {
    for (let run = 0; run < runs; run++) {
      if (wanted("fresh") && !grow) record("fresh", await send(kerfl, await newSession()));
      for (const name of ["busy", "writing"] as const) {
        if (!wanted(name)) continue;
        const id = await newSession();
        await kerfl.post(`/${id}/messages`, { text: BUSY[name] });
        await Bun.sleep(READY_MS + 6000);
        const { shown, ...times } = await send(kerfl, id);
        record(name, times);
      }
      for (const name of ["aside", "asidelong"] as const) {
        if (!wanted(name)) continue;
        const id = await newSession();
        // The turn before it gives the session a conversation to fork, as any but a new session has.
        await send(kerfl, id, (grow ? text(grow) : "") + question);
        await kerfl.post(`/${id}/messages`, { text: ASIDE[name] });
        await Bun.sleep(ASIDE_AFTER_MS);
        record(name, await askAside(kerfl, id));
        await kerfl.post(`/${id}/stop`, {});
      }
      if (!["typed", "next", "later", "side"].some(wanted) && !LEVELS.some((level) => only.includes(level))) continue;
      const id = await newSession();
      await kerfl.post(`/${id}/prepare`, { typing: true });
      await Bun.sleep(READY_MS);
      record(grow ? "cold" : "typed", await send(kerfl, id, grow ? text(grow) + question : question));
      for (const [at, level] of LEVELS.filter((level) => only.includes(level)).entries()) {
        await kerfl.patch(id, { effort: level });
        await kerfl.post(`/${id}/prepare`, { typing: true });
        await Bun.sleep(READY_MS);
        // A question of its own, since the answer to one that came before is only copied.
        record(level, await send(kerfl, id, questions[(at + run + 1) % questions.length]));
      }
      if (wanted("next")) {
        await kerfl.post(`/${id}/prepare`, { typing: false });
        await Bun.sleep(READY_MS);
        record("next", await send(kerfl, id));
      }
      if (wanted("later")) {
        await Bun.sleep(1000);
        record("later", await send(kerfl, id));
      }
      if (wanted("side")) {
        record("side", await askAside(kerfl, id));
      }
    }
  } finally {
    kerfl.engine.kill();
    await kerfl.engine.exited;
  }
}

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.ceil((sorted.length - 1) / 2)]!) / 2;
};
const names = Object.keys(results);
console.log(`\n${"median, ms from sending".padEnd(30)}${names.map((name) => name.padStart(10)).join("")}`);
for (const [stage, label] of [...Object.entries(STAGES), ["cached", "tokens read from the cache"], ["written", "tokens written to it"], ["load", "load"]] as [keyof Times, string][]) {
  const cells = names.map((name) => {
    const values = results[name]!.map((times) => times[stage]).filter((value) => value !== undefined);
    return (values.length > 0 ? String(stage === "load" ? Math.round(median(values) * 10) / 10 : Math.round(median(values))) : "-").padStart(10);
  });
  console.log(`${label.padEnd(30)}${cells.join("")}`);
}
const file = option("json", "");
if (file) writeFileSync(file, JSON.stringify({ root, model, effort, results }, null, 2));
