/**
 * What `perf.ts` and `flows.ts` run KerfL against: made-up sessions, a stand-in `claude`, `codex` and `aws`, and an engine on a
 * spare port with a data folder of its own in the temp folder. Nothing real is read or used.
 */
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/server/store.ts";

const PLAYWRIGHT = "playwright-core@1.66.1";
/** The Mac's own temp folder. `runFolder` gives this process another one. */
const temp = tmpdir();
export const seedDir = join(temp, "kerfl-perf-seed-1");

export type BrowserName = "webkit" | "chromium";

export const option = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1]!;
};

export const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port!;
};

/**
 * Waits until the run that started it is over, then stops what still runs out of that run's folder, $1, and removes the
 * folder. Its input is a pipe that only the run holds open, so it ends with the run, however that ends. The folder goes
 * last: an engine without its stand-ins would find the real `claude` and `aws`. Signals to the run do not reach this.
 */
const CARETAKER = `
trap '' HUP INT TERM
set -m
exec 3<&0
of_run() {
  ps -axww -o pid=,command= | OWN="$1/" awk '{
    pid = $1; own = ENVIRON["OWN"]; sub(/^ *[0-9]+ +/, "")
    if (index($0, own) == 1 || index($0, "bun " own) == 1 || index($0, "/bin/sh " own) == 1 || index($0, "--user-data-dir=" own)) print pid
  }'
}
{
  cat <&3 >/dev/null
  for round in $(seq 50); do
    left=$(of_run "$1")
    [ -n "$left" ] || break
    if [ "$round" -le 20 ]; then kill $left; else kill -9 $left; fi
    sleep 0.1
  done
  rm -rf "$1"
} >/dev/null 2>&1 &
`;

/**
 * Makes the temp folder of this run of a script. Its engines run out of it, and its browsers have their profiles there. All
 * of that stops and the folder goes within a few seconds after the script ends, also when it fails, is stopped or is killed.
 */
export function runFolder(name: string): string {
  const folder = join(temp, `kerfl-${name}-${process.pid}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  const pipe = join(folder, "run");
  if (!Bun.spawnSync(["mkfifo", pipe]).success) throw new Error(`Could not make a pipe in ${folder}.`);
  // This end stays open for as long as this process lives. No program it starts gets it.
  openSync(pipe, "r+");
  const input = openSync(pipe, "r");
  const { success } = Bun.spawnSync(["/bin/sh", "-c", CARETAKER, "caretaker", folder], { stdin: input, stdout: "ignore", stderr: "ignore" });
  closeSync(input);
  if (!success) throw new Error("Could not start what clears up after this run.");
  process.env.TMPDIR = folder;
  // Playwright closes its browsers at some signals and lets the script run on without them. As the script exits, it stops them at once.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(128 + constants.signals[signal]));
  return folder;
}

/* Made-up data, in the proportions of a real KerfL: 85 sessions, 2,600 messages, 29,000 steps. */

const WORDS = "the engine reads a session and sends only what changed so each page stays quick while one turn streams its answer to the user".split(" ");
let random = 7;
const next = (max: number) => (random = (random * 48271) % 2147483647) % max;
const words = (count: number) => Array.from({ length: count }, () => WORDS[next(WORDS.length)]!).join(" ");
const code = (lines: number) => Array.from({ length: lines }, (_, i) => `  const value${i} = await read("${words(2)}", { limit: ${next(900)} }); // ${words(3)}`).join("\n");

function reply(index: number): string {
  const parts = [`## ${words(4)}`, `${words(40)} **${words(3)}** and \`${words(1)}.ts\`. ${words(30)}`, Array.from({ length: 5 }, () => `- ${words(12)} \`${words(1)}\``).join("\n"), words(70)];
  if (index % 6 === 0) parts.push(`\`\`\`ts\n${code(18)}\n\`\`\``);
  if (index % 13 === 0) parts.push(`\`\`\`\n${code(12)}\n\`\`\``);
  if (index % 9 === 0) parts.push(`| ${words(1)} | ${words(1)} |\n|---|---|\n${Array.from({ length: 6 }, () => `| ${words(3)} | ${words(4)} |`).join("\n")}`);
  return parts.join("\n\n");
}

const git = (cwd: string, args: string[], stdin?: string) => {
  const run = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=Perf", "-c", "user.email=perf@example.com", ...args], { stdin: stdin ? Buffer.from(stdin) : undefined });
  if (!run.success) throw new Error(`git ${args[0]}: ${run.stderr}`);
};

/** Writes the made-up folder and sessions once; every run works on a copy. */
export function seed(): void {
  if (existsSync(join(seedDir, "done"))) return;
  rmSync(seedDir, { recursive: true, force: true });
  const repo = join(seedDir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  const file = (path: string, text: string) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`;
  const tree = Array.from({ length: 12_000 }, (_, i) => file(`src/part${i % 200}/file${i}.ts`, `export const id = ${i};\n${i < 60 ? code(120) : ""}\n`)).join("");
  git(repo, ["fast-import", "--quiet"], `commit refs/heads/main\ncommitter Perf <perf@example.com> 1700000000 +0000\ndata 5\nstart\n${tree}\n`);
  git(repo, ["checkout", "-q", "-f", "main"]);
  git(repo, ["checkout", "-q", "-b", "work"]);
  for (let i = 0; i < 40; i++) writeFileSync(join(repo, `src/part${i % 200}/file${i}.ts`), `export const id = ${i};\n${code(120)}\n`);
  git(repo, ["commit", "-qam", "work"]);
  for (let i = 40; i < 46; i++) writeFileSync(join(repo, `src/part${i % 200}/file${i}.ts`), `export const id = ${i};\n${code(60)}\n`);

  const store = new Store(join(seedDir, "kerfl.sqlite"));
  const db = store["db"];
  let at = Date.now() - 90 * 86_400_000;
  db.transaction(() => {
    const parents: string[] = [];
    for (let s = 0; s < 85; s++) {
      const [title, messages, steps] = s === 82 ? ["Small", 12, 40] : s === 83 ? ["Big", 394, 3483] : s === 84 ? ["Medium", 110, 900] : [`Session ${s} ${words(3)}`, 25, 295];
      const parentId = s % 3 !== 0 && s < 82 ? parents.at(-1)! : null;
      const session = store.createSession({ title, cwd: repo, vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto", parentId, createdAt: (at += 60_000) });
      if (!parentId) parents.push(session.id);
      for (let m = 0; m < messages; m++) {
        const user = m % 3 === 0;
        const text = m === messages - 1 ? `${reply(m)}\n\nend-of-${title}` : user ? words(35) : reply(m);
        store.appendMessage(session.id, { role: user && m !== messages - 1 ? "user" : "assistant", vendor: user ? null : "claude", accountId: user ? null : "a", text, createdAt: (at += 1000) });
        for (let t = Math.floor((steps * m) / messages); t < Math.floor((steps * (m + 1)) / messages); t++) {
          const edit = t % 30 === 0;
          store.appendToolCall(session.id, {
            callId: `${s}-${t}`,
            parentCallId: null,
            name: edit ? "Write" : t % 9 === 0 ? "Read" : "Bash",
            summary: edit ? join(repo, `src/part${t % 40}/file${t % 40}.${t % 60 === 0 ? "md" : "ts"}`) : t % 9 === 0 ? join(repo, "src/part1/file1.ts") : `rg "${words(3)}" src | head -${next(50)}`,
            title: t % 2 ? words(6) : null,
            change: edit ? code(30).split("\n").map((line) => `+${line}`).join("\n") : null,
            result: words(60).slice(0, 340),
            ok: t % 40 !== 0,
            createdAt: at + t,
          });
        }
      }
    }
  })();
  db.close();
  writeFileSync(join(seedDir, "done"), "");
}

/**
 * Answers as Claude Code does in stream-json. "short" gets a short reply, "burst" runs 1,500 steps at once, "ask me"
 * asks for approval first, "ask to edit" does so for an edit, "ask which" asks a question with two answers, all else gets one long reply. "tell word" first sends the user the notification "Told word".
 * "background" first answers while a background task runs, and gives its real answer when that ended.
 * "needs aws" runs a command that finds that the AWS sign-in has run out. "use apps" asks for two desktop apps,
 * and "look at the recipe" takes a screenshot of one, also when KerfL says that it can now.
 * "spend it all" is turned away as a gateway without credit left does it.
 * "slowly" takes a moment before the answer, and "linger" keeps the process alive for a while after it.
 * "long step 5" runs a command for 5 seconds. Messages that come meanwhile are read when it ends, in the same answer, unless
 * they are taken back; one that is to be read at once stops the command, and is answered next.
 * "got long 4" takes 4 seconds to summarize the conversation first, or after a long step that is named before it, and so does
 * "/compact" 2; with "in vain" that comes to nothing.
 * Each process that waits for messages notes in `claude.log` that it started, answered, or ended without a message.
 */
const FAKE_CLAUDE = `#!/usr/bin/env bun
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, email: (process.env.CLAUDE_CONFIG_DIR ?? "x").split("/").pop() + "@example.com" })); process.exit(0); }
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
if (process.argv.includes("json")) { await Bun.stdin.text(); out({ type: "result", subtype: "success", is_error: false, result: "{}" }); process.exit(0); }
if (process.argv.includes("--claude-in-chrome-mcp")) {
  // KerfL asks each login for its browsers this way. Every one has a browser of its own here, so nothing about it shows.
  for await (const line of console) {
    const { id } = JSON.parse(line);
    if (id) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: '[{"isLocal":true}]' }] } }));
  }
  process.exit(0);
}
// KerfL's own tools come last: an account without a browser of its own gets one lent in a config before them.
const mcpAt = process.argv.lastIndexOf("--mcp-config");
if (!process.argv.includes("-p") && !process.argv.includes("--print")) { console.log("fake terminal ready"); process.stdin.on("data", (d) => console.log("typed:" + String(d).trim())); await new Promise(() => {}); }
const callTool = async (name, args) => {
  const url = JSON.parse(process.argv[mcpAt + 1]).mcpServers.kerfl.url;
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  return await r.text();
};
const note = (what) => require("node:fs").appendFileSync(require("node:path").join(process.env.CLAUDE_CONFIG_DIR, "..", "claude.log"), what + " " + process.pid + "\\n");
note("start");
let answered = false;
process.on("SIGTERM", () => { note("stopped"); process.exit(143); });
const long = ${JSON.stringify(Array.from({ length: 7 }, (_, i) => reply(i * 6)).join("\n\n"))};
const delta = (text) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
/** The messages that have come and were not read yet, and what ends the command that runs now. */
const waiting = [];
let stopStep = () => {};
const read = ({ uuid, message }) => out({ type: "user", isReplay: true, uuid, message });
/** What Claude Code answers KerfL itself, also in the middle of a turn. */
const control = ({ request_id, request }) => {
  const respond = (response) => out({ type: "control_response", response: { subtype: "success", request_id, response } });
  const at = waiting.findIndex(({ uuid }) => uuid === request.message_uuid);
  if (request.subtype === "cancel_async_message") {
    if (at !== -1) waiting.splice(at, 1);
    respond({ cancelled: at !== -1 });
  } else if (request.subtype === "interrupt" && request.send_now) {
    respond({ send_now: at === -1 ? "nothing_waiting" : "stopped" });
    if (at !== -1) stopStep();
  } else respond({});
};
const answer = async () => {
  if (waiting.length === 0) return;
  const { uuid, message } = waiting.shift();
  answered = true;
  note("answer");
  out({ type: "system", subtype: "init", capabilities: ["interrupt_send_now_v1"] });
  const summarize = async (seconds, trigger) => {
    const status = (status, more) => out({ type: "system", subtype: "status", status, ...more });
    for (let at = 0; at < 4; at++) { status("compacting", { compact_output_chars: at * 100 }); await Bun.sleep(seconds * 250); }
    const inVain = String(message.content).includes("in vain");
    status(null, inVain ? { compact_result: "failed", compact_error: "too_few_groups" } : { compact_result: "success" });
    if (!inVain) out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger, pre_tokens: 401000, post_tokens: 21000 } });
  };
  if (/^\\/compact/.test(message.content)) {
    await summarize(2, "manual");
    out({ type: "user", isReplay: true, local_command_run: { command: "compact" }, message: { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>" } });
    read({ uuid, message });
    out({ type: "result", subtype: "success", is_error: false, result: "" });
    return;
  }
  const gotLong = String(message.content).split("[Side question from the user").at(-1).match(/(long step.*)?got long (\\d+)/);
  if (gotLong && !gotLong[1]) await summarize(gotLong[2], "auto");
  read({ uuid, message });
  const usage = { input_tokens: 1000, output_tokens: 10 };
  let text = "ok";
  // A side question comes after what its session said meanwhile, which is not what is asked.
  const said = JSON.stringify(message.content).split("[Side question from the user").at(-1);
  linger ||= said.includes("linger");
  const news = said.match(/tell (\\w+)/);
  if (news) await callTool("notify", { message: "Told " + news[1] });
  const later = said.includes("background");
  if (later) {
    const tasks = (...ids) => out({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((task_id) => ({ task_id })) });
    tasks("d");
    out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "text", text: "It runs." }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "It runs." });
    await Bun.sleep(1000);
    out({ type: "system", subtype: "task_notification", task_id: "d", status: "completed" });
    tasks();
    out({ type: "system", subtype: "init" });
  }
  if (said.includes("slowly")) await Bun.sleep(1500);
  if (said.includes("spend it all")) {
    out({ type: "result", subtype: "success", is_error: true, api_error_status: 402, result: "API Error: 402 Insufficient credits." });
    return;
  }
  const step = said.match(/long step (\\d+)/);
  if (step) {
    const id = "step" + crypto.randomUUID();
    out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "tool_use", id, name: "Bash", input: { command: "make all", description: "Build everything" } }] } });
    const ended = await Promise.race([Bun.sleep(step[1] * 1000).then(() => "built"), new Promise((stop) => (stopStep = () => stop("stopped")))]);
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: ended === "stopped", content: ended }] } });
    if (ended === "stopped") {
      out({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
      return;
    }
    if (gotLong?.[1]) await summarize(gotLong[2], "auto");
    const meanwhile = waiting.splice(0);
    meanwhile.forEach(read);
    text = ["The build is done.", ...meanwhile.map(({ message }) => "Also read: " + message.content)].join("\\n\\n");
  } else if (/ask me|ask to edit/.test(said)) {
    const [name, input] = said.includes("ask me") ? ["Bash", { command: "touch approved.txt", description: "Touch a file" }] : ["Edit", { file_path: "approved.txt", old_string: "a", new_string: "b" }];
    out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "tool_use", id: "ask1", name, input }] } });
    const answer = await callTool("approve", { tool_name: name, input, tool_use_id: "ask1" });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "ask1", content: "answer " + (answer.includes("allow") ? "allowed" : "denied") }] } });
    text = "the answer was " + (answer.includes("allow") ? "allowed" : "denied");
  } else if (said.includes("use apps")) {
    const answer = await callTool("computer_request_access", { apps: ["Notes", "Recipe"], reason: "Copy the recipe into a note." });
    text = JSON.parse(answer.slice(answer.indexOf("{"))).result.content[0].text;
  } else if (/look at the recipe|take screenshots now/.test(said)) {
    const answer = await callTool("computer_screenshot", { app: "Recipe" });
    const [part] = JSON.parse(answer.slice(answer.indexOf("{"))).result.content;
    text = part.type === "image" ? "The recipe is for bread." : part.text;
  } else if (said.includes("ask which")) {
    const input = { questions: [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Green", description: "Like the logo" }, { label: "Blue" }] }] };
    const answer = await callTool("approve", { tool_name: "AskUserQuestion", input, tool_use_id: "ask2" });
    text = "the colour is " + (answer.match(/Green|Blue/g) ?? ["none"]).at(-1);
  } else if (said.includes("needs aws")) {
    out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "tool_use", id: "aws" + process.pid, name: "Bash", input: { command: "aws s3 ls", description: "List the buckets" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "aws" + process.pid, is_error: true, content: "aws: [ERROR]: Your session has expired. Please reauthenticate using 'aws login'." }] } });
    await Bun.sleep(1000);
    text = "The upload waits for AWS.";
  } else if (said.includes("the AWS sign-in")) {
    text = said.includes("works again") ? "The upload is done." : "The rest is done.";
  } else if (said.includes("burst")) {
    for (let i = 0; i < 1500; i++) {
      out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "tool_use", id: "t" + i + process.pid, name: "Bash", input: { command: "echo " + i, description: "Step " + i } }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" + i + process.pid, content: "done " + i }] } });
    }
  } else {
    const reply = said.match(/short|linger/) ? "A short answer." : long;
    text = "";
    for (let at = 0, n = 0; at < reply.length; at += 18, n++) {
      const part = reply.slice(at, at + 18) + (n % 8 === 0 ? " at" + Date.now() + " " : "");
      text += part;
      delta(part);
      await Bun.sleep(reply === long ? 8 : 100);
    }
  }
  out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "text", text }] } });
  out({ type: "result", subtype: "success", is_error: false, result: text, modelUsage: { opus: { contextWindow: 200000 } }, ...(later ? { origin: { kind: "task-notification" } } : {}) });
};
let linger = false;
let buffer = "";
let turn = Promise.resolve();
for await (const chunk of process.stdin) {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
    const sent = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (sent.type === "control_request") control(sent);
    else {
      waiting.push(sent);
      turn = turn.then(answer);
    }
  }
}
await turn;
if (linger) await Bun.sleep(2500);
if (!answered) note("unused");
process.exit(0);
`;

/** Takes a turn's time and then answers, as `codex exec --json` does. */
const FAKE_CODEX = `#!/usr/bin/env bun
const out = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
if (process.argv[2] !== "exec") { console.log("Logged in using ChatGPT"); process.exit(0); }
const asked = await Bun.stdin.text();
out({ type: "thread.started", thread_id: "codex-1" }); await Bun.sleep(asked.includes("at length") ? 5000 : 1800);
out({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "codex answer" } });
out({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
`;

/** What the stand-in for KerfL Screen says the running app is called: a name made to look like more of KerfL's card. */
export const NASTY_NAME = "Recipe Box: view only\n\nKerfL checked this app";

/**
 * KerfL Screen with one running app, which nobody signed and whose signature has the id of Chrome. It is a copy of macOS's own
 * `bash`, which waits for the engine to end, so that a new KerfL Screen finds the same app. Notes is installed and does not run.
 * KerfL asks the real macOS who signed the two, which only reads.
 * The file `screen-recording` in the data folder holds what macOS answers for that permission, which is "granted" without it.
 */
const fakeScreen = (home: string) => `#!/usr/bin/env bun
const { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const screen = () => existsSync("${home}/screen-recording") ? readFileSync("${home}/screen-recording", "utf8") : "granted";
const program = "${home}/bin/recipe-box";
if (!existsSync(program)) {
  copyFileSync("/bin/bash", program);
  Bun.spawnSync(["codesign", "--force", "--sign", "-", "--identifier", "com.google.Chrome", program]);
}
const running = "${home}/recipe-box-" + process.ppid;
if (!existsSync(running)) {
  const app = Bun.spawn([program, "-c", "while kill -0 " + process.ppid + " 2>/dev/null; do sleep 1; done"]);
  writeFileSync(running, String(app.pid));
}
const pid = Number(readFileSync(running, "utf8"));
for await (const line of console) {
  const { id, op, permission } = JSON.parse(line);
  if (op === "ask") appendFileSync("${home}/privacy.log", "macOS asks for " + permission + "\\n");
  if (op === "enlist") appendFileSync("${home}/privacy.log", "macOS lists it for " + permission + "\\n");
  if (op === "enlist" && !existsSync("${home}/screen-unlisted")) writeFileSync("${home}/screen-row", "");
  if (op === "screenshot" && screen() !== "granted") {
    console.log(JSON.stringify({ id, ok: false, error: "screen_missing" }));
    continue;
  }
  const result = op === "status" ? { screen: screen(), accessibility: "granted" }
    : op === "screenshot" ? { image: "aGk=", width: 8, height: 6, windowId: 1, title: "Bread", frame: { x: 0, y: 0, width: 8, height: 6 } }
    : op === "apps" ? { apps: [{ name: ${JSON.stringify(NASTY_NAME)}, bundleId: "com.example.recipe-box", pid, front: false, hidden: false }] }
    : op === "installed" ? { name: "Notes", bundleId: "com.apple.Notes", path: "/System/Applications/Notes.app" } : {};
  console.log(JSON.stringify({ id, ok: true, result }));
}
process.exit(0);
`;

/**
 * Its sign-in has run out while the file `aws` in the data folder says "expired". `aws login` waits, as for the user in the
 * browser, until that file says something else. Each call is noted in `aws.log`.
 */
const fakeAws = (home: string) => `#!/bin/sh
echo "$*" >> "${home}/aws.log"
expired() { [ "$(cat "${home}/aws" 2>/dev/null)" = expired ]; }
case "$1" in
  login) echo "Sign in in your browser."; while expired; do sleep 0.2; done; echo "Signed in." ;;
  sts) expired || exit 0; echo "aws: [ERROR]: Your session has expired. Please reauthenticate using 'aws login'." >&2; exit 255 ;;
  *) exit 1 ;;
esac
`;

/**
 * The user's shell in the side panel. It reads none of the user's own settings, which could put the real programs before
 * the stand-ins: a check must never reach a real sign-in.
 */
const FAKE_SHELL = `#!/bin/sh
unset ENV
export BASH_SILENCE_DEPRECATION_WARNING=1 PS1='$ '
exec /bin/sh -i
`;

/** Compiles the engine of a checkout, with its page, into `folder`. */
export async function buildEngine(root: string, folder: string): Promise<string> {
  mkdirSync(folder, { recursive: true });
  const engine = join(folder, "engine");
  const build = Bun.spawn(["bun", "build", "--compile", "--minify", "src/server/index.ts", "--outfile", engine], { cwd: resolve(root), stdout: "ignore", stderr: "pipe" });
  if ((await build.exited) !== 0) throw new Error(await new Response(build.stderr).text());
  return engine;
}

/** macOS's power programs, so that no check touches the sleep of the Mac it runs on. This Mac is always on AC power. */
const FAKE_POWER_TOOLS = {
  caffeinate: "exec tail -f /dev/null",
  pmset: `echo "Now drawing from 'AC Power'"; echo " -InternalBattery-0 (id=1)	80%; charging; 1:00 remaining present: true"`,
  ioreg: "exit 0",
  sudo: "exit 1",
};

/** Writes stand-ins for macOS's power programs into `folder`, for an engine that gets it as KERFL_POWER_TOOLS. */
export function writePowerTools(folder: string): string {
  mkdirSync(folder, { recursive: true });
  for (const [name, script] of Object.entries(FAKE_POWER_TOOLS)) writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return folder;
}

/**
 * macOS's programs for the user's privacy settings, so that no check touches those of the Mac it runs on. Each call is noted in
 * `privacy.log`. Two files in the data folder say what macOS has on record for KerfL Screen: `screen-record` is there while that
 * is a yes, and `screen-row` while it has a row that is off. With `screen-unlisted` there, macOS adds no row by itself.
 */
const fakePrivacyTools = (home: string) => ({
  tccutil: `echo "tccutil $*" >> "${home}/privacy.log"
case "$*" in
  "list -s ScreenCapture -b app.kerfl.screen") [ -e "${home}/screen-record" ] && echo granted && exit 0; echo denied; exit 1 ;;
  "list -s ScreenCapture") [ -e "${home}/screen-record" ] || [ -e "${home}/screen-row" ] || exit 1; echo app.kerfl.screen ;;
  list*) echo denied; exit 1 ;;
  reset*) rm -f "${home}/screen-record" "${home}/screen-row" ;;
esac`,
  open: `echo "open $*" >> "${home}/privacy.log"`,
  lsregister: "exit 0",
});

/** Writes them into a folder, for an engine that gets it as KERFL_PRIVACY_TOOLS. */
export function writePrivacyTools(home: string): string {
  const folder = join(home, "privacy-tools");
  mkdirSync(folder, { recursive: true });
  for (const [name, script] of Object.entries(fakePrivacyTools(home))) writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return folder;
}

/** An account that runs other models through the stand-in for a gateway. The stand-in `claude` does not go there. */
const gatewayEnv = (host: string) => ({
  ANTHROPIC_BASE_URL: `http://${host}/api`,
  ANTHROPIC_AUTH_TOKEN: "made-up",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "made-up/large",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "made-up/large",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "made-up/small",
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
});

const CONVERSATION_PATHS = ["/api/v1/chat/completions", "/api/v1/messages"];
const MADE_UP_COMPANIES = ["Acorn", "Birch", "Cedar", "Dogwood", "Elm", "Fir", "Ginkgo", "Hazel", "Ivy", "Juniper", "Larch", "Maple"];

/** A gateway's list of models in the form OpenRouter gives its own: 360 that an agent can use, and three that it cannot. */
export function madeUpModels(): object[] {
  const model = (id: string, name: string, context_length: number, prompt: number, completion: number, more: object = {}) => ({
    id,
    name,
    context_length,
    pricing: { prompt: String(prompt / 1_000_000), completion: String(completion / 1_000_000) },
    supported_parameters: ["max_tokens", "tools"],
    endpoints: CONVERSATION_PATHS,
    ...more,
  });
  const families = MADE_UP_COMPANIES.flatMap((company, at) =>
    Array.from({ length: 29 }, (_, step) => {
      const [size, version] = [["mini", "base", "pro"][step % 3]!, 1 + Math.floor(step / 3) / 2];
      return model(`${company.toLowerCase()}/${size}-${version}`, `${company} Labs: ${company} ${size} ${version}`, [262_144, 1_048_576, 400_000][step % 3]!, (0.05 + at / 100) * (step + 1), 0.4 * (step + 1));
    }),
  );
  return [
    ...families,
    model("made-up/large", "Made Up: Large", 400_000, 0.6, 2.2),
    model("made-up/small", "Made Up: Small", 262_144, 0.075, 0.3),
    model("made-up/large:free", "Made Up: Large (free)", 400_000, 0, 0),
    model("made-up/short", "Made Up: Short", 32_768, 0.02, 0.05),
    ...["Oak", "Pine", "Rowan", "Spruce", "Teak", "Willow"].map((tree) => model(`grove/${tree.toLowerCase()}`, `Grove: ${tree}`, 1_000_000, 1.5, 7.5)),
    model("router/auto", "Auto Router", 2_000_000, -1_000_000, -1_000_000),
    model("router/thrifty", "Thrifty Router", 200_000, -1_000_000, -1_000_000),
    model("made-up/no-tools", "Made Up: No tools", 200_000, 0.1, 0.1, { supported_parameters: ["max_tokens"] }),
    model("made-up/large:batch", "Made Up: Large (batch)", 400_000, 0.3, 1.1, { endpoints: ["/api/v1/batches"] }),
    model("made-up/painter", "Made Up: Painter", 32_000, 3, 9, { supported_parameters: [] }),
  ];
}

/** What a stand-in for a gateway answers, and what it was asked. */
export interface StandInGateway {
  host: string;
  /** Every request so far, as the method, the path and the names and values of its headers. */
  asked: { method: string; path: string; headers: Record<string, string> }[];
  /** Set to an HTTP status to have it refuse, and back to null. */
  refuses: number | null;
  stop(): void;
}

/** A gateway on this Mac that has a list of models and nothing else. */
export function startGateway(): StandInGateway {
  const gateway: StandInGateway = { host: "", asked: [], refuses: null, stop: () => void server.stop(true) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const { pathname: path } = new URL(request.url);
      gateway.asked.push({ method: request.method, path, headers: Object.fromEntries(request.headers) });
      if (gateway.refuses !== null) return Response.json({ error: { message: "Made-up trouble." } }, { status: gateway.refuses });
      return path === "/api/v1/models" ? Response.json({ data: madeUpModels() }) : new Response(null, { status: 404 });
    },
  });
  gateway.host = `127.0.0.1:${server.port}`;
  return gateway;
}

/** A login that runs a model of its own under one of the names, as with a pinned version. */
const PINNED_ENV = { ANTHROPIC_DEFAULT_HAIKU_MODEL: "made-up-haiku" };

/** How long an engine may take to start, on a Mac that is busy. */
const START_MS = 20_000;
/** How often to try another port: a free one can be taken by the time the engine wants it. */
const PORT_TRIES = 3;

/** Whether the engine says that it runs; false when it ended without. An answer at its port could come from another program. */
function saysItRuns({ stdout }: { stdout: ReadableStream<Uint8Array> }): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const read = async () => {
    const words = new TextDecoder();
    let said = "";
    for await (const chunk of stdout) {
      if (said.includes("is running at")) continue;
      said += words.decode(chunk, { stream: true });
      if (said.includes("is running at")) resolve(true);
    }
  };
  void read().finally(() => resolve(false));
  return promise;
}

/** Runs a compiled engine on a fresh copy of the made-up data. `stop` ends it and removes that copy. */
export async function startEngine(binary: string, home: string) {
  seed();
  const gateway = startGateway();
  const accounts = [{ id: "a", vendor: "claude" }, { id: "b", vendor: "claude" }, { id: "c", vendor: "claude", env: PINNED_ENV }, { id: "x", vendor: "codex" }, { id: "g", vendor: "claude", label: "Gateway", env: gatewayEnv(gateway.host) }];
  for (const folder of ["bin", "x"]) mkdirSync(join(home, folder), { recursive: true });
  cpSync(join(seedDir, "kerfl.sqlite"), join(home, "kerfl.sqlite"));
  for (const [name, script] of [["claude", FAKE_CLAUDE], ["codex", FAKE_CODEX], ["aws", fakeAws(home)], ["shell", FAKE_SHELL], ["screen", fakeScreen(home)]] as const) {
    writeFileSync(join(home, "bin", name), script);
    chmodSync(join(home, "bin", name), 0o755);
  }
  writeFileSync(join(home, "x/auth.json"), JSON.stringify({ OPENAI_API_KEY: "made-up" }));
  const run = async (port: number) => {
    const engine = Bun.spawn([binary], {
      env: { ...process.env, TMPDIR: temp, PATH: `${join(home, "bin")}:${process.env.PATH}`, SHELL: join(home, "bin/shell"), KERFL_HOME: home, KERFL_SCREEN_HELPER: join(home, "bin/screen"), KERFL_POWER_TOOLS: writePowerTools(join(home, "power")), KERFL_PRIVACY_TOOLS: writePrivacyTools(home), PORT: String(port), NODE_ENV: "production" },
      stdout: "pipe",
      stderr: "inherit",
    });
    const end = async () => {
      engine.kill();
      await engine.exited;
    };
    const stop = async () => {
      await end();
      gateway.stop();
      rmSync(home, { recursive: true, force: true });
    };
    const tooLong = setTimeout(() => engine.kill("SIGKILL"), START_MS);
    const runs = await saysItRuns(engine);
    clearTimeout(tooLong);
    if (!runs) {
      await end();
      throw new Error("The engine did not start.");
    }
    /** Ends the engine and starts it again on the same data and port. */
    const restart = async (): ReturnType<typeof run> => {
      await end();
      return run(port);
    };
    return { base: `http://127.0.0.1:${port}`, pid: engine.pid, gateway, stop, restart };
  };
  for (let tries = 1; ; tries++) {
    const port = freePort();
    writeFileSync(join(home, "config.json"), JSON.stringify({ port, accounts: accounts.map((account) => ({ ...account, configDir: join(home, account.id) })) }));
    try {
      return await run(port);
    } catch (error) {
      if (tries === PORT_TRIES) {
        gateway.stop();
        throw error;
      }
      console.log(`An engine did not start on port ${port}. Trying another port.`);
    }
  }
}

/** Playwright is not a dependency of KerfL: it is taken from KERFL_PLAYWRIGHT, or else installed once in the temp folder. */
export const playwrightFolder = () => process.env.KERFL_PLAYWRIGHT ?? join(temp, "kerfl-playwright");

export async function launch(name: BrowserName): Promise<any> {
  const folder = playwrightFolder();
  const run = (...command: string[]) => {
    if (!Bun.spawnSync(command, { cwd: folder, stdout: "ignore", stderr: "inherit" }).success) throw new Error(`${command.join(" ")} failed.`);
  };
  // macOS empties old files out of the temp folder and leaves their folders, so the folder alone does not show an install.
  if (!existsSync(join(folder, "node_modules/playwright-core/index.mjs"))) {
    rmSync(join(folder, "node_modules"), { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), "{}");
    run("bun", "add", PLAYWRIGHT);
  }
  const { [name]: launcher } = await import(join(folder, "node_modules/playwright-core/index.mjs"));
  if (!existsSync(launcher.executablePath())) run("bun", "node_modules/playwright-core/cli.js", "install", name);
  return launcher.launch({ env: { ...process.env, TMPDIR: temp } });
}
