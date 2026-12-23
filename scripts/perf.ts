/**
 * Measures how quick KerfL feels, against a stand-in `claude` and made-up data, so nothing real is read or used.
 *
 *   bun scripts/perf.ts [--browser webkit|chromium] [--root <checkout>] [--runs 5] [--only <parts>] [--json <file>]
 *
 * It compiles the engine of `--root` (this checkout by default), runs it on a spare port with a data folder of its
 * own in the temp folder, and drives the page with Playwright. The Mac app shows the page in WebKit, so that is the
 * default. Times are medians in ms unless the name says otherwise, and end when the browser has painted the change.
 * `--only` takes one or more of open, switch, folder, type, send, stream, look and engine, separated by commas.
 */
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/server/store.ts";
import { buildEngine, launch, option, startEngine, type BrowserName } from "./stand-in.ts";

const browserName = option("browser", "webkit") as BrowserName;
const root = resolve(option("root", join(import.meta.dir, "..")));
const runs = Number(option("runs", "5"));
const only = option("only", "").split(",").filter(Boolean);
const wants = (part: string) => only.length === 0 || only.includes(part);
const home = join(tmpdir(), `kerfl-perf-${process.pid}`);

const at = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))] ?? Number.NaN;
const results: Record<string, number> = {};
const record = (name: string, value: number) => {
  results[name] = Math.round(value * 10) / 10;
  console.log(`${name.padEnd(46)} ${results[name]}`);
};

/** What the page is given to measure itself with: frame gaps, key-to-paint times, and waiting for something to be painted. */
const PROBE = () => {
  const now = () => performance.now();
  /** The frame being made: when its callbacks began, or 0 between frames. */
  let frameAt = 0;
  const probe = {
    gaps: [] as number[],
    work: [] as number[],
    keys: [] as number[],
    keyWork: [] as number[],
    lags: [] as number[],
    watching: false,
    /** When what is in the document now has been painted. */
    painted: () => new Promise<number>((done) => (frameAt ? setTimeout(() => done(now())) : requestAnimationFrame(() => setTimeout(() => done(now()))))),
    async until(check: () => unknown) {
      const from = now();
      while (!check()) {
        if (now() - from > 20_000) throw new Error(`Never came: ${check}`);
        await new Promise<void>((done) => requestAnimationFrame(() => (startFrame(), done())));
      }
      return probe.painted();
    },
    watch() {
      Object.assign(probe, { gaps: [], work: [], keys: [], keyWork: [], lags: [], watching: true });
      let last = now();
      const frame = () => {
        if (!probe.watching) return;
        const from = startFrame();
        probe.gaps.push(from - last);
        last = from;
        setTimeout(() => probe.work.push(now() - from));
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    },
  };
  const startFrame = () => {
    if (!frameAt) setTimeout(() => (frameAt = 0));
    return (frameAt ||= now());
  };
  let seen = "";
  new MutationObserver(() => {
    if (!probe.watching) return;
    const mark = document.querySelector(".draft")?.textContent?.match(/ at(\d{13}) (?!.* at\d{13} )/s)?.[1];
    if (!mark || mark === seen) return;
    seen = mark;
    void probe.painted().then(() => probe.lags.push(Date.now() - Number(mark)));
  }).observe(document, { childList: true, subtree: true, characterData: true });
  addEventListener("keydown", () => { const from = now(); if (probe.watching) void probe.painted().then((to) => probe.keys.push(to - from)); }, true);
  let inputAt = 0;
  addEventListener("input", () => (inputAt = now()), true);
  addEventListener("input", () => { if (probe.watching) probe.keyWork.push(now() - inputAt); });
  Object.assign(window, { probe });
};

const engine = await startEngine(await buildEngine(root, home), home);
const browser = await launch(browserName);
const { base } = engine;
const cpu = () => {
  const [minutes = 0, seconds = 0] = Bun.spawnSync(["ps", "-o", "cputime=", "-p", String(engine.pid)]).stdout.toString().trim().split(":").map(Number);
  return (minutes * 60 + seconds) * 1000;
};

try {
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
  if (wants("switch")) {
    const switches: Record<string, number[]> = { Small: [], Medium: [], Big: [] };
    for (let run = 0; run < runs; run++) for (const title of ["Small", "Medium", "Big"]) switches[title]!.push(await switchTo(title));
    for (const [title, times] of Object.entries(switches)) record(`switch to a ${title.toLowerCase()} session`, at(times, 0.5));

  }

  if (wants("folder")) {
    const folders: number[] = [];
    for (let run = 0; run < runs; run++) {
      await page.reload({ waitUntil: "commit" });
      const from: number = await page.evaluate(() => (window as any).probe.until(() => document.querySelector("#transcript")?.textContent?.includes("end-of-Medium")));
      folders.push((await page.evaluate(() => (window as any).probe.until(() => document.querySelector(".env-line .changes")))) - from);
    }
    record("folder status, after the conversation", at(folders, 0.5));
  }
  for (const title of ["Small", "Medium", "Big"]) await switchTo(title);

  const watch = () => page.evaluate(() => (window as any).probe.watch());
  const read = (): Promise<Record<"gaps" | "work" | "keys" | "keyWork" | "lags", number[]>> =>
    page.evaluate(() => {
      const { probe } = window as any;
      probe.watching = false;
      const { gaps, work, keys, keyWork, lags } = probe;
      return { gaps, work, keys, keyWork, lags };
    });
  const type = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await page.keyboard.press("abcdefgh "[i % 9]!);
      await Bun.sleep(25);
    }
  };
  if (wants("type")) {
    await page.click("#prompt");
    await watch();
    await type(50);
    const idle = await read();
    record("key to paint, big session, idle", at(idle.keys, 0.5));
    record("key to paint, big session, idle, p95", at(idle.keys, 0.95));
    record("handling one key, idle", at(idle.keyWork, 0.5));
  }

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
  if (wants("send")) {
    const sends: { shown: number; text: number }[] = [];
    for (let run = 0; run < runs * 2; run++) {
      sends.push(await send("short"));
      await idleAgain();
      await Bun.sleep(400); // The folder is read again after a turn, which would slow the next start of the stand-in.
    }
    record("send to own message shown", at(sends.map((sent) => sent.shown), 0.5));
    record("send to first text (stand-in claude)", at(sends.map((sent) => sent.text), 0.5));
  }
  if (wants("stream")) {
    await send("stream it");
    await watch();
    await page.click("#prompt");
    await type(110);
    const busy = await read();
    record("key to paint while text streams", at(busy.keys, 0.5));
    record("key to paint while text streams, p95", at(busy.keys, 0.95));
    record("frame gap while text streams, p95", at(busy.gaps, 0.95));
    record("frame gap while text streams, worst", at(busy.gaps, 1));
    record("work in one frame while text streams", at(busy.work, 0.5));
    record("work in one frame while text streams, p95", at(busy.work, 0.95));
    record("handling one key while text streams", at(busy.keyWork, 0.5));
    record("claude writes text to page shows it", at(busy.lags, 0.5));
    await idleAgain();
    await page.fill("#prompt", "");
  }

  if (wants("look")) {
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
    const finds: number[] = [];
    for (let run = 0; run < runs; run++) {
      finds.push(
        await page.evaluate(() => {
          const input = document.querySelector<HTMLInputElement>("#find-input")!;
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }));
          input.value = "session";
          const from = performance.now();
          input.dispatchEvent(new Event("input"));
          return (window as any).probe.painted().then((to: number) => to - from);
        }),
      );
      await page.keyboard.press("Escape");
    }
    record("find a word in the big session", at(finds, 0.5));
  }

  if (wants("engine")) {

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
  }
} finally {
  await browser.close();
  await engine.stop();
}
const file = option("json", "");
if (file) writeFileSync(file, JSON.stringify(results));
