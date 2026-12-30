/**
 * Draws the README's picture of KerfL, `assets/screenshot.png`, from the made-up sessions below and a stand-in `claude`,
 * so nothing real is read or used.
 *
 *   bun scripts/screenshot.ts [--out <file>] [--browser webkit|chromium]
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/server/store.ts";
import type { Session } from "../src/server/types.ts";
import { buildEngine, launch, option, startEngine, type BrowserName } from "./stand-in.ts";

const out = resolve(option("out", join(import.meta.dir, "../assets/screenshot.png")));
const folder = join(tmpdir(), `kerfl-screenshot-${process.pid}`);
/** The home folder the engine is given, so that it sees no real one. */
const userHome = join(folder, "robin");
const repo = join(userHome, "recipe-box");
const home = join(userHome, ".kerfl");
const MINUTE = 60_000;
const now = Date.now();

const git = (...args: string[]) => {
  const run = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Robin", "-c", "user.email=robin@example.com", ...args]);
  if (!run.success) throw new Error(`git ${args[0]}: ${run.stderr}`);
};

/** A small repository with two commits on a branch and one edit that is not committed yet. */
function makeRepo(): void {
  mkdirSync(join(repo, "src"), { recursive: true });
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);
  git("init", "-q", "-b", "main");
  write("src/recipes.ts", "export const recipes = [];\n");
  write("src/sort.ts", "export const byName = (a: Recipe, b: Recipe) => a.name.localeCompare(b.name);\n");
  git("add", ".");
  git("commit", "-qm", "Start the recipe box");
  git("checkout", "-q", "-b", "cooking-times");
  write("src/time.ts", "export const minutes = (text: string) => Number.parseInt(text, 10);\n");
  git("add", ".");
  git("commit", "-qm", "Read cooking times");
  write("src/time.test.ts", 'test("reads hours and minutes", () => {});\n');
  git("add", ".");
  git("commit", "-qm", "Test cooking times");
  write("src/sort.ts", "export const byName = (a: Recipe, b: Recipe) => a.name.localeCompare(b.name);\nexport const byTime = (a: Recipe, b: Recipe) => minutes(a.time) - minutes(b.time);\n");
}

/** Replaces the sessions in the stand-in's data with the few that the picture shows. */
function writeSessions(store: Store): void {
  for (const table of ["tool_calls", "session_items", "messages", "sessions"]) store["db"].run(`DELETE FROM ${table}`);
  const add = (title: string, minutesAgo: number, more: Partial<Session> = {}) =>
    store.createSession({ title, cwd: repo, vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "ask", createdAt: now - minutesAgo * MINUTE, ...more });
  const say = (session: Session, role: "user" | "assistant" | "note", text: string, minutesAgo: number) => {
    const agent = role === "assistant" ? { vendor: session.vendor, accountId: session.accountId } : { vendor: null, accountId: null };
    store.appendMessage(session.id, { role, ...agent, text, createdAt: now - minutesAgo * MINUTE });
  };

  const garden = add("Plan the vegetable garden", 400);
  say(garden, "user", "Which vegetables can go in the ground in March?", 400);
  say(garden, "assistant", "Peas, spinach and radishes do well from early March.", 398);
  const invoice = add("Fix the date on the invoice", 200, { vendor: "codex", accountId: "x", model: null, effort: null });
  say(invoice, "user", "The invoice prints yesterday's date. Can you look?", 200);
  say(invoice, "assistant", "Fixed: it used the time in UTC. The date is now taken in local time.", 190);

  const lead = add("Sort recipes by cooking time", 60);
  const parser = add("Read cooking times", 40, { parentId: lead.id, branch: "cooking-times" });
  say(parser, "user", 'Write a function that turns "1 h 20 min" into minutes, with tests.', 40);
  say(parser, "assistant", "Done: it reads hours, minutes and both together. 14 tests pass.", 28);
  const page = add("Add the sort button", 26, { parentId: lead.id });
  say(page, "user", "Add a button to the recipe list that sorts it by cooking time.", 26);
  say(page, "assistant", "The button is in the list's header and remembers the last choice.", 9);

  say(lead, "user", "I want to sort my recipes by cooking time. The times are free text, like \"1 h 20 min\" or \"45 minutes\".", 60);
  let call = 0;
  const step = (name: string, summary: string, title: string | null, result: string, change: string | null = null) =>
    store.appendToolCall(lead.id, { callId: `step-${call++}`, parentCallId: null, name, summary, title, change, result, ok: true, createdAt: now - 58 * MINUTE + call });
  step("Read", join(repo, "src/recipes.ts"), null, "export const recipes = [];");
  step("Bash", "rg -o '\"time\": \".*\"' recipes.json | sort | uniq -c", "Look at how the times are written", '31 "time": "45 minutes"\n12 "time": "1 h 20 min"');
  say(
    lead,
    "assistant",
    "The times come in four forms, and all of them can be read as minutes. I split the work in two:\n\n" +
      "- **Read cooking times** turns the text into minutes.\n- **Add the sort button** puts a button in the list's header.\n\nI join the two when both are done.",
    57,
  );
  step("Edit", join(repo, "src/sort.ts"), null, "The file was updated.", "+export const byTime = (a: Recipe, b: Recipe) => minutes(a.time) - minutes(b.time);");
  step("Bash", "bun test", "Run the tests", "21 pass\n0 fail");
  say(
    lead,
    "assistant",
    "The list now sorts by cooking time, shortest first:\n\n```ts\nexport const byTime = (a: Recipe, b: Recipe) => minutes(a.time) - minutes(b.time);\n```\n\n" +
      "| Written as | Read as |\n|---|---|\n| 45 minutes | 45 |\n| 1 h 20 min | 80 |\n| 2 hours | 120 |\n\nTwo recipes have no time. They come last.",
    2,
  );
  store.setTodos(lead.id, [
    { text: "Read the times as minutes", status: "done" },
    { text: "Add the sort button", status: "done" },
    { text: "Join both and run the tests", status: "done" },
    { text: "Look up the two missing times", status: "needs_user", detail: "The bean stew and the plum cake name no cooking time. Tell me both and I add them; until then they come last." },
    { text: "Sort by rating as well", status: "later" },
  ]);
  store.addItem(lead.id, {
    kind: "next_step",
    recap: "Recipes sort by cooking time, and all 21 tests pass. Nothing is committed yet.",
    ask: "Commit it on this branch?",
    actions: ["Commit it", "Show me the diff"],
  });

  const resetsAt = Math.floor(now / 1000) + 3 * 86_400;
  for (const [accountId, utilization] of [["a", 0.46], ["b", 0.12], ["c", 0.03]] as const)
    store.setAccountState({ accountId, limitedUntil: null, loggedOut: false, usage: { window: "seven_day", utilization, resetsAt, checkedAt: now - 2 * MINUTE } });
}

const realHome = process.env.HOME;
let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
let browser: Awaited<ReturnType<typeof launch>> | undefined;
try {
  makeRepo();
  const binary = await buildEngine(join(import.meta.dir, ".."), folder);
  process.env.HOME = userHome;
  engine = await startEngine(binary, home);
  writeSessions(new Store(join(home, "kerfl.sqlite")));
  engine = await engine.restart();
  process.env.HOME = realHome;
  browser = await launch(option("browser", "webkit") as BrowserName);
  const context = await browser.newContext({ viewport: { width: 1400, height: 880 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await context.newPage();
  // The picture is drawn in the system's typeface, not the one KerfL reads from the Claude app.
  await page.route("**/fonts/*", (route: any) => route.abort());
  await page.goto(engine.base);
  await page.locator(".session-item", { hasText: "Sort recipes by cooking time" }).first().click();
  await page.locator("#transcript", { hasText: "They come last." }).waitFor();
  await page.locator(".env-line", { hasText: "ahead" }).waitFor();
  await page.waitForTimeout(1000);
  // The page writes only a home folder under /Users as "~", and this one is in the temp folder.
  await page.evaluate((real: string) => {
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) texts.currentNode.nodeValue = texts.currentNode.nodeValue!.replaceAll(real, "~");
  }, userHome);
  await page.screenshot({ path: out });
  console.log(`Wrote ${out}`);
} finally {
  await browser?.close();
  await engine?.stop();
  rmSync(folder, { recursive: true, force: true });
}
