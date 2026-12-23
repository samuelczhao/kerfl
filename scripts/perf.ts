/**
 * Measures how quick KerfL feels, against a stand-in `claude` and made-up data, so nothing real is read or used.
 *
 *   bun scripts/perf.ts [--browser webkit|chromium] [--root <checkout>] [--runs 5] [--json <file>]
 *
 * It compiles the engine of `--root` (this checkout by default), runs it on a spare port with a data folder of its
 * own in the temp folder, and drives the page with Playwright. The Mac app shows the page in WebKit, so that is the
 * default. Playwright is not a dependency of KerfL: install `playwright-core` anywhere and name that folder in
 * KERFL_PLAYWRIGHT. Times are medians in ms unless the name says otherwise.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/server/store.ts";

const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port!;
};
const option = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1]!;
};
const browserName = option("browser", "webkit") as "webkit" | "chromium";
const root = resolve(option("root", join(import.meta.dir, "..")));
const runs = Number(option("runs", "5"));
const port = Number(option("port", "0")) || freePort();
const seedDir = join(tmpdir(), "kerfl-perf-seed-1");
const home = join(tmpdir(), `kerfl-perf-${process.pid}`);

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

function seed(): void {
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

/** Answers as Claude Code does in stream-json. "short" gets a short reply, "burst" runs 1,500 steps at once, all else gets one long reply. */
const FAKE_CLAUDE = `#!/usr/bin/env bun
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, email: (process.env.CLAUDE_CONFIG_DIR ?? "x").split("/").pop() + "@example.com" })); process.exit(0); }
const out = (event) => process.stdout.write(JSON.stringify({ session_id: "native-1", ...event }) + "\\n");
if (process.argv.includes("json")) { await Bun.stdin.text(); out({ type: "result", subtype: "success", is_error: false, result: "{}" }); process.exit(0); }
const long = ${JSON.stringify(Array.from({ length: 7 }, (_, i) => reply(i * 6)).join("\n\n"))};
const delta = (text) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
const answer = async (line) => {
  const { uuid, message } = JSON.parse(line);
  out({ type: "system", subtype: "init" });
  out({ type: "user", isReplay: true, uuid, message });
  const usage = { input_tokens: 1000, output_tokens: 10 };
  let text = "ok";
  if (String(message.content).includes("burst")) {
    for (let i = 0; i < 1500; i++) {
      out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "tool_use", id: "t" + i + process.pid, name: "Bash", input: { command: "echo " + i, description: "Step " + i } }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" + i + process.pid, content: "done " + i }] } });
    }
  } else {
    const reply = String(message.content).includes("short") ? "A short answer." : long;
    text = "";
    for (let at = 0, n = 0; at < reply.length; at += 18, n++) {
      const part = reply.slice(at, at + 18) + (n % 8 === 0 ? " at" + Date.now() + " " : "");
      text += part;
      delta(part);
      await Bun.sleep(reply === long ? 8 : 100);
    }
  }
  out({ type: "assistant", message: { model: "opus", usage, content: [{ type: "text", text }] } });
  out({ type: "result", subtype: "success", is_error: false, result: text, modelUsage: { opus: { contextWindow: 200000 } } });
};
let buffer = "";
for await (const chunk of process.stdin) {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) { void answer(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
}
`;

const at = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))] ?? Number.NaN;
const results: Record<string, number> = {};
const record = (name: string, value: number) => {
  results[name] = Math.round(value * 10) / 10;
  console.log(`${name.padEnd(46)} ${results[name]}`);
};

/** What the page is given to measure itself with: frame gaps, key-to-paint times, and waiting for something to be painted. */
const PROBE = () => {
  const probe = {
    gaps: [] as number[],
    keys: [] as number[],
    lags: [] as number[],
    watching: false,
    painted: () => new Promise<number>((done) => requestAnimationFrame(() => setTimeout(() => done(performance.now())))),
    async until(check: () => unknown) {
      for (const from = performance.now(); !check(); await new Promise(requestAnimationFrame)) if (performance.now() - from > 20_000) throw new Error(`Never came: ${check}`);
      return probe.painted();
    },
    watch() {
      Object.assign(probe, { gaps: [], keys: [], lags: [], watching: true });
      let last = performance.now();
      let seen = "";
      const frame = () => {
        if (!probe.watching) return;
        const now = performance.now();
        probe.gaps.push(now - last);
        last = now;
        const mark = document.querySelector(".draft")?.textContent?.match(/ at(\d{13}) (?!.* at\d{13} )/s)?.[1];
        if (mark && mark !== seen) probe.lags.push(Date.now() - Number((seen = mark)));
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    },
  };
  addEventListener("keydown", () => { const from = performance.now(); if (probe.watching) void probe.painted().then((to) => probe.keys.push(to - from)); }, true);
  Object.assign(window, { probe });
};

seed();
mkdirSync(join(home, "bin"), { recursive: true });
cpSync(join(seedDir, "kerfl.sqlite"), join(home, "kerfl.sqlite"));
writeFileSync(join(home, "bin/claude"), FAKE_CLAUDE);
chmodSync(join(home, "bin/claude"), 0o755);
writeFileSync(join(home, "config.json"), JSON.stringify({ port, accounts: ["a", "b", "c"].map((id) => ({ id, vendor: "claude", configDir: join(home, id) })) }));
const built = Bun.spawnSync(["bun", "build", "--compile", "--minify", "src/server/index.ts", "--outfile", join(home, "engine")], { cwd: root, stderr: "pipe" });
if (!built.success) throw new Error(String(built.stderr));
const engine = Bun.spawn([join(home, "engine")], {
  env: { ...process.env, PATH: `${join(home, "bin")}:${process.env.PATH}`, KERFL_HOME: home, PORT: String(port), NODE_ENV: "production" },
  stdout: "ignore",
  stderr: "inherit",
});
const { [browserName]: launcher } = await import(join(process.env.KERFL_PLAYWRIGHT ?? root, "node_modules/playwright-core/index.mjs"));
const browser = await launcher.launch();
const base = `http://127.0.0.1:${port}`;
const cpu = () => {
  const [minutes = 0, seconds = 0] = Bun.spawnSync(["ps", "-o", "cputime=", "-p", String(engine.pid)]).stdout.toString().trim().split(":").map(Number);
  return (minutes * 60 + seconds) * 1000;
};

try {
  for (let tries = 0; !(await fetch(`${base}/api/state`).then((r) => r.ok, () => false)); tries++) {
    if (tries > 100) throw new Error("The engine did not start.");
    await Bun.sleep(50);
  }
  const sessions = ((await (await fetch(`${base}/api/state`)).json()) as { sessions: { id: string; title: string }[] }).sessions;
  const idOf = (title: string) => sessions.find((session) => session.title === title)!.id;
  console.log(`${browserName}, ${root}, load ${require("node:os").loadavg()[0]!.toFixed(1)}`);

  const opened: number[] = [];
  let page: any;
  for (let run = 0; run < runs; run++) {
    await page?.context().close();
    page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.addInitScript(PROBE);
    await page.goto(base, { waitUntil: "commit" });
    opened.push(await page.evaluate(() => (window as any).probe.until(() => document.querySelector("#transcript")?.textContent?.includes("end-of-Medium"))));
  }
  record("open the app, to the conversation drawn", at(opened, 0.5));

  const switchTo = (title: string): Promise<number> =>
    page.evaluate((title: string) => {
      const item = [...document.querySelectorAll<HTMLElement>(".session-item")].find((node) => node.querySelector(".title")?.textContent === title)!;
      const from = performance.now();
      item.click();
      return (window as any).probe.until(() => document.querySelector("#transcript")?.textContent?.includes(`end-of-${title}`)).then((to: number) => to - from);
    }, title);
  const switches: Record<string, number[]> = { Small: [], Medium: [], Big: [] };
  for (let run = 0; run < runs; run++) for (const title of ["Small", "Medium", "Big"]) switches[title]!.push(await switchTo(title));
  for (const [title, times] of Object.entries(switches)) record(`switch to a ${title.toLowerCase()} session`, at(times, 0.5));

  const folders: number[] = [];
  for (let run = 0; run < runs; run++) {
    await page.reload({ waitUntil: "commit" });
    const from: number = await page.evaluate(() => (window as any).probe.until(() => document.querySelector("#transcript")?.textContent?.includes("end-of-Medium")));
    folders.push((await page.evaluate(() => (window as any).probe.until(() => document.querySelector(".env-line .changes")))) - from);
  }
  record("folder status, after the conversation", at(folders, 0.5));
  for (const title of ["Small", "Medium", "Big"]) await switchTo(title);

  const watch = () => page.evaluate(() => (window as any).probe.watch());
  const read = (): Promise<{ gaps: number[]; keys: number[]; lags: number[] }> =>
    page.evaluate(() => {
      const { probe } = window as any;
      probe.watching = false;
      return { gaps: probe.gaps, keys: probe.keys, lags: probe.lags };
    });
  const type = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await page.keyboard.press("abcdefgh "[i % 9]!);
      await Bun.sleep(25);
    }
  };
  await page.click("#prompt");
  await watch();
  await type(50);
  const idle = await read();
  record("key to paint, big session, idle", at(idle.keys, 0.5));
  record("key to paint, big session, idle, p95", at(idle.keys, 0.95));

  const send = (text: string): Promise<{ shown: number; text: number }> =>
    page.evaluate(async (text: string) => {
      const { probe } = window as any;
      document.querySelector<HTMLTextAreaElement>("#prompt")!.value = text;
      const count = document.querySelectorAll(".msg.user").length;
      const from = performance.now();
      document.querySelector<HTMLFormElement>("#composer")!.requestSubmit();
      const shown = (await probe.until(() => document.querySelectorAll(".msg.user").length > count)) - from;
      return { shown, text: (await probe.until(() => document.querySelector(".draft")?.textContent)) - from };
    }, text);
  const idleAgain = () => page.waitForFunction(() => !document.querySelector(".working"), undefined, { timeout: 60_000 });
  const sends: { shown: number; text: number }[] = [];
  for (let run = 0; run < runs * 2; run++) {
    sends.push(await send("short"));
    await idleAgain();
    await Bun.sleep(400); // The folder is read again after a turn, which would slow the next start of the stand-in.
  }
  record("send to own message shown", at(sends.map((sent) => sent.shown), 0.5));
  record("send to first text (stand-in claude)", at(sends.map((sent) => sent.text), 0.5));
  await send("stream it");
  await watch();
  await page.click("#prompt");
  await type(110);
  const busy = await read();
  record("key to paint while text streams", at(busy.keys, 0.5));
  record("key to paint while text streams, p95", at(busy.keys, 0.95));
  record("frame gap while text streams, p95", at(busy.gaps, 0.95));
  record("frame gap while text streams, worst", at(busy.gaps, 1));
  record("claude writes text to page shows it", at(busy.lags, 0.5));
  await idleAgain();
  await page.fill("#prompt", "");

  const other = idOf(sessions.find((session) => session.title.startsWith("Session 81"))!.title);
  const updates: number[] = [];
  for (let run = 0; run < runs * 2; run++) {
    await watch();
    await fetch(`${base}/api/sessions/${other}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `Renamed ${run}` }) });
    await page.waitForFunction((title: string) => document.querySelector("#session-list")?.textContent?.includes(title), `Renamed ${run}`);
    updates.push(at((await read()).gaps, 1));
  }
  record("worst frame when another session changes", at(updates, 0.5));

  const scrolled = await page.evaluate(async () => {
    const { probe } = window as any;
    const scroller = document.querySelector("#scroll")!;
    probe.watch();
    for (let i = 0; i < 150; i++) {
      scroller.scrollTop -= 700;
      await new Promise(requestAnimationFrame);
    }
    probe.watching = false;
    return probe.gaps as number[];
  });
  record("frame gap while scrolling, p95", at(scrolled, 0.95));

  const click = (selector: string, ready: string): Promise<number> =>
    page.evaluate(
      async ([selector, ready]: [string, string]) => {
        await (window as any).probe.until(() => document.querySelector(selector));
        const from = performance.now();
        document.querySelector<HTMLElement>(selector)!.click();
        return (window as any).probe.until(() => document.querySelector(ready)).then((to: number) => to - from);
      },
      [selector, ready],
    );
  record("open the diff tab, branch view", await click(".env-line .changes:last-child", ".diff-file"));
  record("open a file in the panel", await click(".diff-open", ".file-body .codeblock"));
  const found = await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>("#find-input")!;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }));
    input.value = "session";
    const from = performance.now();
    input.dispatchEvent(new Event("input"));
    return (window as any).probe.painted().then((to: number) => to - from);
  });
  record("find a word in the big session", found);

  const small = idOf("Small");
  const stored = new Store(join(home, "kerfl.sqlite"));
  const before = { cpu: cpu(), messages: stored.listMessages(small).length };
  const from = performance.now();
  await fetch(`${base}/api/sessions/${small}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "burst" }) });
  while (stored.listMessages(small).length < before.messages + 2) await Bun.sleep(2);
  record("1,500 steps at once, start to end", performance.now() - from);
  record("1,500 steps at once, engine CPU", cpu() - before.cpu);

  for (const [name, path] of [["state", "/api/state"], ["big session", `/api/sessions/${idOf("Big")}`]] as const) {
    const times: number[] = [];
    for (let run = 0; run < runs * 2; run++) {
      const start = performance.now();
      await (await fetch(base + path)).arrayBuffer();
      times.push(performance.now() - start);
    }
    record(`engine answers: ${name}`, at(times, 0.5));
  }
} finally {
  await browser.close();
  engine.kill();
  await engine.exited;
  rmSync(home, { recursive: true, force: true });
}
const file = option("json", "");
if (file) writeFileSync(file, JSON.stringify(results));
