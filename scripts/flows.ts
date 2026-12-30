/**
 * Checks in a real browser that what the user does with the page still works, against a stand-in `claude` and made-up
 * data, so nothing real is read or used.
 *
 *   bun scripts/flows.ts [--browser webkit|chromium] [--root <checkout>] [--part talk|access|waits|refused|unsent|look|manage|early|ahead|news|tasks|asks|side|unread|summary|away|signin|permission|gateway|models|unlisted] [--pictures <folder>]
 *
 * It compiles the engine of `--root` (this checkout by default) and runs every part in both browsers, a few at a time, each
 * with an engine, data and a page of its own. It ends with 1 when a check fails. With `--pictures`, the parts that have
 * something to show put pictures of the page in that folder.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Store } from "../src/server/store.ts";
import { buildEngine, launch, option, runFolder, seed, seedDir, startEngine, type BrowserName, type StandInGateway } from "./stand-in.ts";

const root = resolve(option("root", join(import.meta.dir, "..")));
const folder = runFolder("flows");
const pictures = option("pictures", "");
/**
 * How many parts run in each browser at the same time. When 19 started at once, a part's first answer took 12 to 14
 * seconds, for want of an engine and a `claude` that could start sooner, and a check waits 10.
 */
const AT_ONCE = 5;
/** Much longer than any part takes. What Playwright runs in a page has no limit of its own, and a page can stop answering. */
const PART_MS = 4 * 60_000;

interface Kit {
  page: any;
  base: string;
  /** The engine's data folder, with the stand-ins and their notes. */
  home: string;
  store: Store;
  idOf(title: string): string;
  check(name: string, ok: unknown, detail?: unknown): void;
  /** Whether an element with this text comes on screen within a few seconds. */
  has(selector: string, text?: string): Promise<boolean>;
  gone(selector: string): Promise<boolean>;
  /** Runs a function in the page. */
  run<T>(script: (argument: any) => T, argument?: unknown): Promise<Awaited<T>>;
  open(title: string): Promise<void>;
  say(text: string): Promise<void>;
  atEnd(): Promise<boolean>;
  restart(): Promise<void>;
  /** The gateway the account "Gateway" goes through. */
  standIn: StandInGateway;
  /** Keeps a picture of the page, when the run was asked for pictures. */
  picture(name: string): Promise<void>;
  /** What the stand-in `claude` noted from line `from` on: "start 12", "answer 12", "unused 12" or "stopped 12", by process id. */
  claudes(from?: number): string[];
  /** Loads the page again. A request that this cuts off counts as an error of the page, which is left out. */
  reload(): Promise<void>;
}

const patch = (kit: Kit, title: string, change: object) =>
  fetch(`${kit.base}/api/sessions/${kit.idOf(title)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(change) });

/** Calls one of KerfL's tools as a session's agent does, and returns what the agent hears. */
async function callTool(kit: Kit, title: string, name: string, args: object): Promise<string> {
  const answer = await fetch(`${kit.base}/mcp/${kit.idOf(title)}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return ((await answer.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
}

/** Keeps a to-do list as it is, with its own times or, as in one from before KerfL noted them, without. */
const keepTodos = (kit: Kit, title: string, items: object[]) => kit.store["db"].run("UPDATE sessions SET todos = ? WHERE id = ?", [JSON.stringify(items), kit.idOf(title)]);

/** Waits up to ten seconds for something to become true, and says whether it did. */
async function until(ok: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let tries = 0; tries < 100; tries++) {
    if (await ok()) return true;
    await Bun.sleep(100);
  }
  return ok();
}

/** Opening, typing, sending, streaming, the queue, stopping, approvals and many steps at once. */
async function talk({ page, check, has, gone, run, open, say, atEnd, reload }: Kit): Promise<void> {
  const buttons = (send: boolean) => run((send) => (document.querySelector("#send") as HTMLElement).hidden !== send && (document.querySelector("#stop") as HTMLElement).hidden === send, send);

  check("opens the newest conversation at its end", (await has("#transcript", "end-of-Medium")) && (await atEnd()));
  check("folder state arrives", await has(".env-line .changes", "6 files"));
  await open("Small");
  check("switch to another session", (await has("#session-title", "Small")) && (await atEnd()));
  check("folder state again after a switch", await has(".env-line .changes", "6 files"));

  await page.click("#prompt");
  check("an idle session shows send, not stop", await buttons(true));
  await page.keyboard.type("draft kept");
  await open("Medium");
  await open("Small");
  check("an unsent draft is kept per session", (await page.inputValue("#prompt")) === "draft kept");
  await page.fill("#prompt", "");

  await say("stream it");
  check("own message shows", await has(".msg.user", "stream it"));
  check("text streams in", await has(".draft", "at1"));
  check("stop shows while running, send does not", await buttons(false));
  check("follows the end while streaming", await atEnd());
  await page.mouse.move(700, 400);
  // WebKit drops a turn of the wheel that falls in a frame in which the page follows the reply.
  for (let i = 0; i < 20 && (await atEnd()); i++) await page.mouse.wheel(0, -1500);
  await page.waitForTimeout(150);
  const scrollTop = () => run(() => document.querySelector("#scroll")!.scrollTop);
  const top = await scrollTop();
  await page.waitForTimeout(500);
  check("scrolled up, it stays put while text arrives", Math.abs((await scrollTop()) - top) < 2 && !(await atEnd()));
  await page.click("#jump");
  await page.waitForTimeout(150);
  check("jump goes back to following", await atEnd());
  await page.click("#prompt");
  await page.keyboard.type("short one");
  check("typing during a turn shows send", await buttons(true));
  await page.keyboard.press("Enter");
  check("a message sent during a turn goes into it", await has(".msg.user", "short one"));
  await page.waitForFunction(() => document.querySelector("#transcript")!.textContent!.includes("A short answer."), undefined, { timeout: 30_000 });
  await gone(".working");
  const replies = () => run(() => [...document.querySelectorAll("#transcript .msg.assistant")].slice(-2).map((node) => node.textContent!.replace(/\d+:\d\d\s?[AP]M/g, "").replace(/\s+/g, " ").trim()));
  const live = await replies();
  await reload();
  await page.locator(".session-item", { hasText: "Small" }).first().click();
  await has("#transcript", "A short answer.");
  await page.waitForTimeout(150);
  const kept = await replies();
  check("a reload shows the same text as was streamed", live[0] === kept[0] && live[0]!.length > 5000, [live[0]!.length, kept[0]!.length]);

  await page.locator(".session-item", { hasText: "Codex one" }).first().click();
  await has("#session-title", "Codex one");
  await say("first");
  await has(".working");
  await say("short wait");
  check("a message that must wait is queued", await has("#queue .queued-text", "short wait"));
  await say("short drop");
  await has("#queue .queued-text", "short drop");
  await page.locator("#queue .queued", { hasText: "short drop" }).locator(".icon-button").click();
  check(
    "the queued message is sent and answered, the removed one is not",
    (await gone("#queue .queued")) && (await has(".msg.user", "short wait")) && !(await run(() => document.querySelector("#transcript")!.textContent!.includes("short drop"))),
  );
  await gone(".working");
  await open("Small");

  await say("stream it again");
  await has(".draft", "at1");
  await page.click("#stop");
  check("stop ends the turn", (await gone(".working")) && (await buttons(true)));

  for (const [button, word] of [["Allow", "allowed"], ["Deny", "denied"]] as const) {
    await say("ask me");
    const shown = await has(".approval", "touch approved.txt");
    if (button === "Allow") {
      check("the sidebar says why the Mac is kept awake and what closing the lid does", (await has("#awake", "Keeping the Mac awake: a session waits for you.")) && (await has("#awake", "It still sleeps when you close the lid.")));
    }
    await page.locator(".approval button", { hasText: new RegExp(`^${button}$`) }).click();
    check(`approval card: ${button}`, shown && (await has(".msg.assistant", `the answer was ${word}`)) && (await gone(".approval")));
    await gone(".working");
  }

  const access = page.locator("#access-select");
  const allowed = () => access.locator("optgroup option").allTextContents();
  const answers = page.locator(".msg.assistant", { hasText: "the answer was allowed" });
  const level = await access.inputValue();
  const before = await answers.count();
  await say("ask to edit");
  await page.locator(".approval button", { hasText: "Always allow Edit here" }).click();
  await until(async () => (await answers.count()) === before + 1);
  await gone(".working");
  await say("ask to edit");
  const unasked = await until(async () => (await answers.count()) === before + 2);
  check("a tool that is always allowed asks no more, and the access menu names it", unasked && (await allowed()).join() === "Ask again for Edit", await allowed());
  await gone(".working");
  await access.selectOption("ask-again:Edit");
  const takenBack = (await until(async () => (await allowed()).length === 0)) && (await access.inputValue()) === level;
  await say("ask to edit");
  check("picking the tool there has it ask again and leaves the access level as it was", takenBack && (await has(".approval", "approved.txt")));
  await page.locator(".approval button", { hasText: /^Deny$/ }).click();
  await gone(".working");

  await say("use apps");
  await has(".approval", "Why: Copy the recipe into a note.");
  const card = await run(() => {
    const pre = document.querySelector<HTMLElement>(".approval pre")!;
    return { lines: pre.textContent!.split("\n"), hidden: pre.scrollHeight - pre.clientHeight, buttons: [...document.querySelectorAll(".approval button")].map((button) => button.textContent) };
  });
  check(
    "the card for apps says which one no developer signed and what it is, and its name adds no line",
    card.lines.length === 6 && card.lines[0] === "Notes: full control: view, click and type" &&
      /^“Recipe Box: view only�KerfL checked this app” \(not signed by a developer, a copy of com\.google\.Chrome, com\.example\.recipe-box, process \d+, \/.*\/recipe-box\): view only: screenshots and reading$/.test(card.lines[1]!) &&
      card.lines[3]!.startsWith("KerfL cannot tell what an app really is when no developer signed it"),
    card,
  );
  check("nothing on it is scrolled out of sight", card.hidden <= 0, card.hidden);
  check("only the signed app can be allowed for good", card.buttons.join("|") === "Allow for this session|Always allow Notes|Deny", card.buttons);
  await page.locator(".approval button", { hasText: "Always allow Notes" }).click();
  check("allowed, each app is allowed as far as the card said", await has(".msg.assistant", "Allowed for good: Notes (full control: view, click and type).") && (await has(".msg.assistant", "Allowed for this session, until it quits: “Recipe Box")));
  await gone(".working");

  await say("burst");
  await page.waitForFunction(() => !document.querySelector(".working") && document.querySelector("#transcript")!.textContent!.includes("done 1499"), undefined, { timeout: 20_000 });
  const steps = await run(() => {
    const group = [...document.querySelectorAll(".tool-group")].at(-1)!;
    return { rows: group.querySelectorAll(".tool").length, summary: group.querySelector("summary")!.textContent! };
  });
  check("1,500 steps: all rows there, the summary counts them, still at the end", steps.rows === 1500 && /1,?500/.test(steps.summary) && (await atEnd()), steps);
}

/** What the marks of find look like now, against every match in the conversation. */
const findState = async () => {
  await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
  const { highlights } = CSS as unknown as { highlights: Map<string, Set<Range>> };
  const place = (range: Range) => {
    const box = range.getBoundingClientRect();
    return `${Math.round(box.x)},${Math.round(box.y)}`;
  };
  const marked = [...(highlights.get("find") ?? [])];
  const places = new Set(marked.map(place));
  const transcript = document.querySelector("#transcript")!;
  const view = document.querySelector("#scroll")!.getBoundingClientRect();
  let onScreen = 0;
  let missing = 0;
  const walker = document.createTreeWalker(transcript, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement!.closest("details:not([open]) > :not(summary)")) continue;
    const text = node.data.toLowerCase();
    for (let at = text.indexOf("session"); at !== -1; at = text.indexOf("session", at + 7)) {
      const range = new Range();
      range.setStart(node, at);
      range.setEnd(node, at + 7);
      const box = range.getBoundingClientRect();
      if (!box.height || box.bottom <= view.top || box.top >= view.bottom) continue;
      onScreen++;
      if (!places.has(place(range))) missing++;
    }
  }
  const current = [...(highlights.get("find-current") ?? [])][0]?.getBoundingClientRect();
  return {
    all: (transcript.textContent!.toLowerCase().match(/session/g) ?? []).length,
    onScreen,
    missing,
    count: document.querySelector("#find-count")!.textContent!,
    currentInView: Boolean(current && current.height && current.top >= view.top && current.bottom <= view.bottom),
  };
};

/** The sidebar, the diff and files tabs, find, and selecting text. */
async function look(kit: Kit): Promise<void> {
  const { page, check, has, run, open } = kit;
  await has("#transcript", "end-of-Medium");
  await patch(kit, "Session 81", { title: "Renamed elsewhere" });
  check("the sidebar follows a change made elsewhere", await has(".session-item", "Renamed elsewhere"));
  await page.click("#search-toggle");
  await page.fill("#search", "big");
  check("searching the sidebar", (await has(".session-item", "Big")) && (await run(() => document.querySelectorAll(".session-item").length)) === 1);
  await page.keyboard.press("Escape");
  const step = async (key: string, title: string) => {
    await page.keyboard.press(key);
    return has("#transcript", `end-of-${title}`);
  };
  check("the keys for the next and previous session", (await step("Meta+Shift+]", "Big")) && (await step("Meta+Shift+[", "Medium")));

  const files = () => run(() => document.querySelectorAll(".diff-file").length);
  await open("Big");
  await has(".env-line .changes", "6 files");
  await page.click(".env-line .changes");
  check("diff tab: uncommitted", (await has(".diff-views button.active", "Uncommitted")) && (await files()) === 6);
  await page.locator(".diff-views button", { hasText: "Branch" }).click();
  await has(".diff-views button.active", "Branch");
  const cut = await run(() => document.querySelector(".diff-summary")!.textContent!.includes("46 files") && /cut off in file 21 of 46/.test(document.querySelector("#panel")!.textContent!));
  check("diff tab: branch", (await files()) >= 20 && cut, await files());
  await page.locator(".diff-views button", { hasText: "Commits" }).click();
  check("diff tab: commits", await has(".commit-row", "work"));
  await page.click(".commit-row");
  check("diff tab: one commit", (await has(".diff-summary", "40 files")) && (await files()) >= 20, await files());
  await page.locator(".diff-open").first().click();
  check("a file opens in the panel from the diff", await has(".file-body .codeblock", "export const id"));
  const group = page.locator("#transcript .tool-group", { has: page.locator(".tool.has-change") }).last();
  const changed = group.locator(".tool.has-change").first();
  const [groupTitle, stepTitle] = [group.locator(":scope > summary"), changed.locator(":scope > summary")];
  const diffTop = () => changed.locator(".diff").evaluate((diff) => diff.scrollTop);
  const closed = await stepTitle.isVisible();
  await groupTitle.click();
  await stepTitle.click();
  await changed.locator(".diff").evaluate((diff) => (diff.scrollTop = 90));
  const scrolled = await diffTop();
  await stepTitle.click();
  await groupTitle.click();
  const hidden = !(await stepTitle.isVisible());
  await groupTitle.click();
  await stepTitle.click();
  check("a step opens, closes and opens again where it was scrolled to", !closed && hidden && scrolled === 90 && (await changed.locator(".diff").isVisible()) && (await diffTop()) === 90, [closed, hidden, scrolled, await diffTop()]);
  await run(() => document.querySelectorAll("details").forEach((details) => (details.open = true)));
  const clicked = await page.locator(".open-file").last().click({ force: true }).then(() => true, () => false);
  check("a file opens in the panel from a step", clicked && (await has(".file-body")));
  await open("Medium");
  await open("Big");
  await page.waitForTimeout(500);

  const find = () => run(findState);
  await page.keyboard.press("Meta+f");
  await page.fill("#find-input", "session");
  await page.waitForTimeout(200);
  let state = await find();
  check("find counts every match", state.all > 400 && state.count === `1 of ${state.all}`, state);
  check("find marks every match on screen, and the current one is in view", state.onScreen > 0 && state.missing === 0 && state.currentInView, state);
  for (let i = 0; i < 2; i++) await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  state = await find();
  check("Enter steps on", state.count.startsWith("3 of") && state.missing === 0 && state.currentInView, state);
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+Enter");
  await page.waitForTimeout(200);
  state = await find();
  check("Shift+Enter wraps to the last match, opening what hides it", state.count === `${state.all} of ${state.all}` && state.missing === 0 && state.currentInView, state);
  await page.mouse.move(700, 400);
  let missing = 0;
  for (let i = 0; i < 8; i++) {
    await page.mouse.wheel(0, -2600);
    await page.waitForTimeout(60);
    missing = Math.max(missing, (await find()).missing);
  }
  check("marks follow while scrolling", missing === 0, missing);
  await run(() => {
    const view = document.querySelector("#scroll")!.getBoundingClientRect();
    const group = [...document.querySelectorAll<HTMLDetailsElement>("#transcript details")].find((details) => {
      const { top } = details.getBoundingClientRect();
      return top > view.top && top < view.top + 500;
    });
    if (group) group.open = !group.open;
  });
  await page.waitForTimeout(200);
  state = await find();
  check("marks follow when a group is opened or closed", state.missing === 0 && state.onScreen > 0, state);
  await page.fill("#find-input", "zzzz");
  await page.waitForTimeout(150);
  const marks = () => run(() => (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get("find")?.size ?? -1);
  check("no matches says so", (await has("#find-count", "No matches")) && (await marks()) === 0);
  await page.keyboard.press("Escape");
  check("Escape closes find", (await run(() => (document.querySelector("#find-bar") as HTMLElement).hidden)) && (await marks()) === -1);

  const selected = await run(() => {
    const range = new Range();
    range.selectNodeContents([...document.querySelectorAll("#transcript .msg.assistant")].at(-1)!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    return getSelection()!.toString().length;
  });
  check("selecting text works", selected > 20, selected);
}

/** The terminal and the shell, a lost connection, and making, copying, archiving and deleting sessions. */
async function manage(kit: Kit): Promise<void> {
  const { page, base, store, check, has, gone, run, open, atEnd } = kit;
  const count = async () => ((await (await fetch(`${base}/api/state`)).json()) as { sessions: unknown[] }).sessions.length;
  await has("#transcript", "end-of-Medium");
  await open("Small");
  await has(".env-line .changes", "6 files");
  await page.click("#terminal-toggle");
  const ready = await page
    .waitForFunction(() => document.querySelector("#terminal-host .xterm-rows")?.textContent?.includes("fake terminal ready") || document.querySelector("#terminal-host canvas"))
    .then(() => true, () => false);
  check("the terminal view opens Claude Code", ready);
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  check("what is typed goes into the terminal", await has("#terminal-host .xterm-rows", "typed:hello"));
  await page.keyboard.type("again");
  await page.keyboard.press("Control+j");
  check("Ctrl+J in the terminal is a line feed for the program there", (await has("#terminal-host .xterm-rows", "typed:again")) && (await gone("#report-view")));
  await page.keyboard.press("Meta+j");
  const reported = await has("#report-title", "Morning report");
  await page.keyboard.press("Meta+j");
  check("⌘J opens the report from the terminal too, and goes back to it", reported && (await gone("#report-view")) && (await has("#terminal-view")));
  await page.click("#terminal-end");
  check("ending the terminal brings the chat back", (await gone("#terminal-view")) && (await has("#transcript")));
  await page.waitForFunction(() => !(document.querySelector("#prompt") as HTMLTextAreaElement).disabled);
  await page.click("#shell-toggle");
  check("the shell tab opens", await page.waitForSelector("#panel .xterm").then(() => true, () => false));

  await open("Big");
  await page.waitForTimeout(700);
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, -4000);
  await page.waitForTimeout(1200);
  const place = () => run(() => document.querySelector("#scroll")!.scrollTop);
  const nodes = () => run(() => document.querySelector("#transcript")!.children.length);
  const twoDaysAgo = Date.now() - 2 * 86_400_000;
  const old = (title: string, parentId: string | null = null) =>
    store.createSession({ title, cwd: join(seedDir, "repo"), vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto", parentId, createdAt: twoDaysAgo }).id;
  const oldLead = old("Old lead");
  for (const [title, end] of [["Old finished", "finished a turn"], ["Old failed", "failed its turn"]] as const) {
    const id = old(title, oldLead);
    store.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "a", text: `The old part is built. end-of-${title}`, createdAt: twoDaysAgo });
    store.appendMessage(oldLead, { role: "note", vendor: null, accountId: null, text: `[Sub-session "${title}" (${id}) ${end}. Its report:]\nThe old part is built.`, createdAt: twoDaysAgo });
  }
  const { worktreeRoot } = (await (await fetch(`${base}/api/state`)).json()) as { worktreeRoot: string };
  const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=Perf", "-c", "user.email=perf@example.com", "-C", cwd, ...args]).stdout.toString().trim();
  const repo = join(worktreeRoot, "..", "worktree-repo");
  git(folder, "init", "-q", "-b", "main", repo);
  git(repo, "commit", "-q", "--allow-empty", "-m", "start");
  /** A session in a worktree as KerfL makes them, with one commit in it. */
  const inWorktree = (title: string, name: string) => {
    const cwd = join(worktreeRoot, name);
    git(repo, "worktree", "add", "-q", "-b", `kerfl/${name}`, cwd);
    writeFileSync(join(cwd, "made.txt"), "made in the worktree\n");
    git(cwd, "add", "made.txt");
    git(cwd, "commit", "-q", "-m", "made");
    const { id } = store.createSession({ title, cwd, branch: `kerfl/${name}`, vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto" });
    store.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "a", text: `Made. end-of-${title}` });
    return { id, cwd };
  };
  const apart = inWorktree("Worktree", "apart");
  const longAgo = inWorktree("Put away", "long-ago");
  store.setArchived([longAgo.id], twoDaysAgo);
  const before = { top: await place(), nodes: await nodes() };
  await run(() => document.querySelector("#transcript")!.firstElementChild!.setAttribute("data-old", ""));
  await kit.restart();
  await page.waitForFunction(() => !document.querySelector("#transcript [data-old]"), undefined, { timeout: 15_000 });
  await page.waitForTimeout(700);
  const after = { top: await place(), nodes: await nodes() };
  check("after the engine came back the conversation is whole and stays where it was", Math.abs(after.top - before.top) < 2 && after.nodes === before.nodes, { before, after });
  await page.click("#jump");
  await page.waitForTimeout(150);
  await kit.say("short after restart");
  check("a message sent after the engine came back is answered", (await has(".msg.assistant", "A short answer.")) && (await atEnd()));
  await gone(".working");

  await open("Small");
  const sessions = await count();
  await page.click("#fork");
  await page.waitForFunction(() => document.querySelector("#session-title")!.textContent !== "Small");
  check("fork makes a copy and opens it", (await count()) === sessions + 1 && (await has("#transcript", "end-of-Small")));
  check("the new session gets its folder state", await has(".env-line .changes", "6 files"));
  const archived = (wanted: boolean) => page.waitForFunction((wanted: boolean) => document.querySelector("#archive")!.classList.contains("active") === wanted, wanted).then(() => true, () => false);
  await page.click("#archive");
  check("archive", await archived(true));
  await page.click("#archive");
  check("unarchive", await archived(false));
  await page.locator(".session-item[aria-current=true]").first().click({ button: "right" });
  await page.getByText("Delete…").last().click();
  await page.waitForSelector("#delete-dialog[open]");
  await page.click("#delete-confirm");
  const closed = await page.waitForFunction(() => !(document.querySelector("#delete-dialog") as HTMLDialogElement).open).then(() => true, () => false);
  check("delete", closed && (await count()) === sessions);
  await page.click("#new-session");
  check("a new session opens and says what its folder is", await has(".env-line", "Not a git repo").then((none) => none || has(".env-line", "No changes")));

  const inList = () => run(() => [...document.querySelectorAll(".session-item")].map((node) => node.textContent!).filter((text) => text.includes("Old ")).map((text) => /Old \w+/.exec(text)![0]).sort());
  const listed = await inList();
  check("a sub-session that finished long ago is put away by itself, one that failed stays with its lead", JSON.stringify(listed) === JSON.stringify(["Old failed", "Old lead"]), listed);
  await page.click(".archived-toggle");
  await open("Old finished");
  check("it is among the archived ones, with its conversation", (await archived(true)) && (await has("#transcript", "end-of-Old finished")));
  await page.click(".archived-toggle");
  await kit.say("short again");
  check("a message to it brings it back to the list and is answered", (await has(".msg.assistant", "A short answer.")) && (await archived(false)) && (await has(".session-item", "Old finished")));

  await open("Worktree");
  await page.click("#archive");
  const went = await has(".folder-removed", "KerfL removed this worktree folder");
  check("archiving a session removes its worktree folder, says so and keeps the branch", went && !existsSync(apart.cwd) && git(repo, "branch", "--list", "kerfl/apart") !== "");
  await page.click(".env-line .changes");
  await page.locator(".diff-views button", { hasText: "Branch" }).click();
  check("the branch's diff still shows", await has("#panel", "made in the worktree"));
  await kit.say("short in the worktree");
  check("a message brings the folder back before it is answered", (await has(".msg.assistant", "A short answer.")) && existsSync(join(apart.cwd, "made.txt")) && (await has("#transcript", "made this session's worktree folder again")));
  check("the page no longer says that it was removed", (await gone(".folder-removed")) && (await archived(false)));

  const list = async () => (await (await fetch(`${base}/api/archived-worktrees`)).json()) as { removable: { path: string }[]; bytes: number };
  const older = await list();
  check("a worktree archived before a restart is listed and still there", older.removable.length === 1 && older.removable[0]!.path.endsWith("/long-ago") && older.bytes > 0 && existsSync(longAgo.cwd), older);
  const swept = (await (await fetch(`${base}/api/archived-worktrees`, { method: "DELETE", headers: { "content-type": "application/json" } })).json()) as { removed: string[]; kept: unknown[] };
  check("asked to, KerfL removes it", swept.removed.length === 1 && swept.kept.length === 0 && !existsSync(longAgo.cwd) && existsSync(apart.cwd) && (await list()).removable.length === 0, swept);
}

/** What the user does in the first moment after opening a session, before the page has had time to settle. */
async function early({ page, check, has, gone, run, open, say, atEnd, reload }: Kit): Promise<void> {
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const transcript = document.querySelector("#transcript")!;
      const observer = new MutationObserver(() => {
        if (!transcript.textContent!.includes("end-of-Medium")) return;
        observer.disconnect();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }));
        const input = document.querySelector<HTMLInputElement>("#find-input")!;
        input.value = "const";
        input.dispatchEvent(new Event("input"));
        Object.assign(window, { foundAtOnce: document.querySelector("#find-count")!.textContent });
      });
      observer.observe(transcript, { childList: true, subtree: true });
    });
  });
  await has("#transcript", "end-of-Medium");
  /** Whether every code block that names no language is coloured, as each of the made-up ones can be. */
  const coloured = () =>
    page.waitForFunction(() => {
      const blocks = [...document.querySelectorAll("#transcript .codeblock")].filter((block) => !block.querySelector(".code-language"));
      return blocks.length > 5 && blocks.every((block) => block.querySelector("code > span[class^=hljs-]"));
    }).then(() => true, () => false);
  check("code that names no language is coloured", await coloured());
  await reload();
  const foundAtOnce = await page.waitForFunction(() => (window as unknown as { foundAtOnce?: string }).foundAtOnce).then((found) => found.jsonValue());
  check("and is after a search in the first moment", await coloured());
  await page.fill("#find-input", "");
  await page.fill("#find-input", "const");
  const foundLater = await page.locator("#find-count").textContent();
  check("a search while the page loads counts every match", foundAtOnce === foundLater && /of [1-9]/.test(foundLater!), [foundAtOnce, foundLater]);
  await page.keyboard.press("Escape");
  /** Opens a session and calls `then` in the very task in which its last message is there. */
  const openAnd = <T>(title: string, then: string): Promise<T> =>
    run(
      async ({ title, then }: { title: string; then: string }) => {
        const transcript = document.querySelector("#transcript")!;
        const drawn = new Promise<void>((done) => {
          const observer = new MutationObserver(() => {
            if (!transcript.textContent!.includes(`end-of-${title}`)) return;
            observer.disconnect();
            done();
          });
          observer.observe(transcript, { childList: true, subtree: true });
        });
        [...document.querySelectorAll<HTMLElement>(".session-item")].find((item) => item.querySelector(".title")?.textContent === title)!.click();
        await drawn;
        return new Function(`return (${then})()`)();
      },
      { title, then: then.toString() },
    ) as Promise<T>;
  const messages = () => run(() => document.querySelectorAll("#transcript .msg[data-seq]").length);

  await openAnd("Big", "() => {}");
  await page.waitForTimeout(1500);
  const whole = await run(() => ({ messages: document.querySelectorAll("#transcript .msg[data-seq]").length, steps: document.querySelectorAll("#transcript .tool:not(.tool-group)").length, order: [...document.querySelectorAll<HTMLElement>("#transcript .msg[data-seq]")].every((node, at, all) => at === 0 || Number(all[at - 1]!.dataset.seq) < Number(node.dataset.seq)) }));
  check("a moment after opening, every message and step is there, in order", whole.messages === 394 && whole.steps === 3483 && whole.order, whole);
  const words = await run(() => (document.querySelector("#transcript")!.textContent!.toLowerCase().match(/session/g) ?? []).length);

  await open("Small");
  const found = await openAnd<string>(
    "Big",
    `() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }));
      const input = document.querySelector("#find-input");
      input.value = "session";
      input.dispatchEvent(new Event("input"));
      return document.querySelector("#find-count").textContent;
    }`,
  );
  check("find at once counts every match", found === `1 of ${words}`, [found, words]);
  await page.keyboard.press("Escape");

  await open("Small");
  const recalled = await openAnd<string[]>(
    "Big",
    `() => {
      const prompt = document.querySelector("#prompt");
      const sent = [];
      for (let i = 0; i < 200; i++) {
        prompt.setSelectionRange(0, 0);
        prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
        if (prompt.value !== sent.at(-1)) sent.push(prompt.value);
      }
      return sent;
    }`,
  );
  const sent = await run(() => [...document.querySelectorAll("#transcript .msg.user .bubble")].map((node) => node.textContent).reverse());
  check("Up at once goes back through every message sent", recalled.length > 100 && JSON.stringify(recalled) === JSON.stringify(sent), [recalled.length, sent.length]);
  await page.fill("#prompt", "");

  await open("Medium");
  await openAnd("Big", `() => document.querySelector("#chapters").click()`);
  await page.getByText("First of Big").last().click();
  await page.waitForTimeout(1500);
  const chapter = await run(() => document.querySelector("#transcript .chapter-divider")!.getBoundingClientRect().top - document.querySelector("#scroll")!.getBoundingClientRect().top);
  check("a chapter picked at once is jumped to", Math.abs(chapter) < 60, chapter);

  /** Follows one message on the screen from frame to frame, from the moment the session is there. */
  const watchJumps = `() => {
    const scroller = document.querySelector("#scroll");
    const jumps = (window.jumps = []);
    let node = null;
    let last = 0;
    const frame = () => {
      if (window.jumps !== jumps) return;
      const view = scroller.getBoundingClientRect();
      if (node?.isConnected) jumps.push(node.getBoundingClientRect().top - last);
      node = [...document.querySelectorAll("#transcript > .msg")].find((message) => message.getBoundingClientRect().bottom > view.top + 200);
      last = node.getBoundingClientRect().top;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }`;
  const jumps = () => run(() => (window as unknown as { jumps: number[] }).jumps.splice(0));
  await open("Small");
  await page.mouse.move(700, 400);
  await openAnd("Big", watchJumps);
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(1500);
  const moves = await jumps();
  const total = moves.reduce((sum, moved) => sum + moved, 0);
  check("scrolling up at once moves by what was scrolled, and nothing else moves", Math.abs(total - 600) < 3 && moves.every((moved) => moved > -2), { total, steps: moves.filter((moved) => Math.abs(moved) > 1) });
  check("and then the whole conversation is there", (await messages()) === 394, await messages());

  await open("Small");
  await openAnd("Big", `() => { document.querySelector("#scroll").focus?.(); }`);
  await page.click("#transcript .msg.assistant:last-of-type p");
  await page.keyboard.press("Home");
  await page.waitForTimeout(1500);
  check("going to the start at once ends at the first message", (await run(() => document.querySelector("#scroll")!.scrollTop)) < 3);

  await say("stream it");
  await has(".draft", "at1");
  await open("Small");
  await page.mouse.move(700, 400);
  await openAnd("Big", watchJumps);
  for (let i = 0; i < 20 && (await atEnd()); i++) await page.mouse.wheel(0, -600);
  await page.waitForTimeout(60);
  await jumps();
  await page.waitForTimeout(1000);
  const crept = (await jumps()).filter((moved) => Math.abs(moved) > 1.5);
  check("scrolled up at once while a reply streams in, it stays put", crept.length === 0 && !(await atEnd()) && (await run(() => Boolean(document.querySelector(".draft")))), crept);
  await page.click("#stop");
  await gone(".working");

  for (const title of ["Medium", "Big", "Small", "Big", "Medium"]) await run((title) => [...document.querySelectorAll<HTMLElement>(".session-item")].find((item) => item.querySelector(".title")?.textContent === title)!.click(), title);
  await has("#transcript", "end-of-Medium");
  await page.waitForTimeout(800);
  check("switching fast ends in the last one chosen, whole and alone", (await messages()) === 110 && (await run(() => !document.querySelector("#transcript")!.textContent!.includes("end-of-Big"))), await messages());
}

/** Starting `claude` ahead of the next message: when, and that the message is answered by the process that waits. */
async function ahead(kit: Kit): Promise<void> {
  const { page, check, has, run, open, claudes } = kit;
  /** Waits for `count` more notes than `from`. With other parts at work too, the first process can take 8 seconds. */
  const since = async (from: number, count: number) => {
    for (let tries = 0; tries < 150 && claudes(from).length < count; tries++) await page.waitForTimeout(100);
    return claudes(from);
  };
  const ended = async () => {
    await page.waitForFunction(() => (document.querySelector("#stop") as HTMLElement).hidden);
    await page.waitForTimeout(300);
  };
  const type = (text: string) => page.keyboard.type(text);
  const send = async (text: string) => {
    await type(text);
    await page.keyboard.press("Enter");
    await has(".msg.user", text);
  };
  const processOf = (note = "") => note.split(" ")[1];
  const started = (notes: string[]) => processOf(notes.findLast((note) => note.startsWith("start")));

  await has("#transcript", "end-of-Medium");
  await page.waitForTimeout(500);
  check("opening the page starts nothing", claudes().length === 0, claudes());
  await type("short draft");
  const draft = started(await since(0, 1));
  await page.waitForTimeout(400);
  check("typing starts one process", claudes().length === 1, claudes());
  await open("Small");
  await page.waitForTimeout(600);
  check("opening another session starts nothing", claudes().length === 1, claudes());
  await page.click("#prompt");
  let notes = await since(1, 2);
  check("clicking into its message box does, and ends the one of the draft", notes.includes(`unused ${draft}`) && Boolean(started(notes)), notes);
  let waiting = started(notes);

  let from = claudes().length;
  await send("short first");
  await since(from, 1);
  await ended();
  notes = await since(from, 2);
  check("the message goes to the process that waits, and the turn's end starts one for the next", notes[0] === `answer ${waiting}` && notes.length === 2 && Boolean(started(notes)), notes);

  waiting = started(notes);
  from = claudes().length;
  await patch(kit, "Small", { effort: "low" });
  await send("short other effort");
  notes = await since(from, 4);
  await ended();
  check("with another effort a message gets a process of its own, and the one that waits is ended", notes.includes(`unused ${waiting}`) && !notes.includes(`answer ${waiting}`) && notes.filter((note) => note.startsWith("answer")).length === 1, notes);

  waiting = started(notes);
  from = claudes().length;
  await send("stream it");
  await has(".draft", "at1");
  await page.click("#stop");
  await ended();
  notes = await since(from, 3);
  check("such a turn can be stopped, and is followed by a head start too", notes[0] === `answer ${waiting}` && notes[1] === `stopped ${waiting}` && Boolean(started(notes)), notes);

  await page.focus("#prompt");
  waiting = started(notes);
  const messages = 6;
  let found = 0;
  for (let index = 0; index < messages; index++) {
    from = claudes().length;
    await send(`short reply ${index}`);
    if ((await since(from, 1))[0] === `answer ${waiting}`) found++;
    await ended();
    waiting = started(await since(from, 2));
  }
  check("in a back-and-forth every message finds a process waiting", found === messages, `${found} of ${messages}`);

  from = claudes().length;
  await run(() => (document.hasFocus = () => false));
  await send("short unseen");
  await since(from, 1);
  await page.waitForTimeout(1000);
  await ended();
  check("a turn that ends while the window is in the background starts nothing", claudes(from).length === 1 && claudes(from)[0] === `answer ${waiting}`, claudes(from));
  const comeBack = () =>
    run(() => {
      document.hasFocus = () => true;
      dispatchEvent(new Event("focus"));
    });
  from = claudes().length;
  await comeBack();
  check("coming back to the window does", Boolean(started(await since(from, 1))), claudes(from));
  from = claudes().length;
  await comeBack();
  await page.waitForTimeout(400);
  check("once for each turn", claudes(from).length === 0, claudes(from));

  from = claudes().length;
  await page.click("#new-session");
  await has("#session-title", "New session");
  const made = started(await since(from, 2));
  await send("short beginning");
  await ended();
  notes = claudes(from).filter((note) => processOf(note) === made);
  check("a new session has its process before its first message is typed, and is answered by it", Boolean(made) && notes.includes(`answer ${made}`), claudes(from));
}

/** Presses of Shift+Tab, what the menu shows and what the engine holds, with a hand on the requests that change a level. */
async function levels({ page, store, idOf }: Kit) {
  const menu = page.locator("#access-select");
  const shown = (): Promise<string> => menu.inputValue();
  const held = (title: string) => store.requireSession(idOf(title)).access;
  let handling: { waitMs?: number; lateAnswerMs?: number; error?: string }[] = [];
  let underway = 0;
  let quietSince = Date.now();
  await page.route("**/api/sessions/*", async (route: any) => {
    if (route.request().method() !== "PATCH") return route.continue();
    const { waitMs = 0, lateAnswerMs = 0, error } = handling.shift() ?? {};
    underway++;
    await Bun.sleep(waitMs);
    if (error) await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error }) });
    else {
      const response = await route.fetch();
      await Bun.sleep(lateAnswerMs);
      await route.fulfill({ response });
    }
    underway--;
    quietSince = Date.now();
  });
  const settled = () => until(() => underway === 0 && Date.now() - quietSince > 400);
  return {
    shown,
    held,
    settled,
    both: async (title: string) => [await shown(), held(title)].join(),
    /** What happens to the page's next changes of a session, in turn; one that is not listed goes through at once. */
    handle: (...next: typeof handling) => void (handling = next),
    press: async (times: number) => {
      for (let i = 0; i < times; i++) await page.keyboard.press("Shift+Tab");
    },
    startAt: async (level: string) => {
      handling = [];
      await menu.selectOption(level);
      await settled();
      await page.click("#prompt");
    },
  };
}

/** Quick presses of Shift+Tab, when requests are slow, overtake each other, fail, cross a change from elsewhere or follow a restart. */
async function access(kit: Kit): Promise<void> {
  const { page, check, has, gone, open, say, restart } = kit;
  const { shown, held, both, settled, startAt, press, handle } = await levels(kit);

  await open("Small");
  await startAt("ask");
  handle({ waitMs: 600 }, { waitMs: 300 });
  await press(3);
  const atOnce = await shown();
  await settled();
  check("three quick presses of Shift+Tab move three steps, though the first request is the slowest", atOnce === "auto" && (await both("Small")) === "auto,auto", [atOnce, await both("Small")]);

  await startAt("ask");
  handle({ waitMs: 1500 });
  await press(1);
  await patch(kit, "Small", { title: "Small again" });
  await has("#session-title", "Small again");
  const between = await shown();
  await press(2);
  await settled();
  check("news from the engine between two presses takes no step back", between === "edit" && (await both("Small")) === "auto,auto", [between, await both("Small")]);

  await startAt("ask");
  handle({ waitMs: 300 }, { waitMs: 300, error: "No space left." });
  await press(3);
  await settled();
  check("a level the engine did not take is not shown, and the page says so", (await both("Small")) === "edit,edit" && (await has(".msg.system", "The access level could not be changed. No space left.")), await both("Small"));

  await startAt("ask");
  handle({ lateAnswerMs: 800 });
  await press(1);
  await until(() => held("Small") === "edit");
  await patch(kit, "Small", { access: "read" });
  await settled();
  check("an answer that arrives after newer news does not bring back an older level", (await both("Small")) === "read,read", await both("Small"));

  const sentAt: string[] = [];
  await page.route("**/messages", (route: any) => {
    sentAt.push(held("Small"));
    return route.continue();
  });
  await startAt("auto");
  handle({ waitMs: 500 });
  await press(1);
  await say("short one");
  check("a message sent right after a press waits for the level", (await has(".msg.user", "short one")) && sentAt.join() === "ask", sentAt);
  await has(".msg.assistant", "A short answer.");
  await gone(".working");
  await startAt("auto");
  handle({ waitMs: 500, error: "No space left." });
  await press(1);
  await say("short two");
  await settled();
  check(
    "it is not sent, and is back in the box, when the engine did not take the level",
    (await page.inputValue("#prompt")) === "short two" && sentAt.length === 1 && (await both("Small")) === "auto,auto" && (await has(".msg.system", "Your message was not sent. Nothing was started, because the access level could not be changed. No space left.")),
    [sentAt, await both("Small")],
  );

  await startAt("ask");
  await say("stream it");
  await has(".draft", "at1");
  handle({ waitMs: 300 }, { waitMs: 100 });
  await press(3);
  await settled();
  check("presses add up while a turn runs, and it goes on", (await both("Small")) === "auto,auto" && (await page.locator("#stop").isVisible()), [await both("Small"), await page.locator(".working").count()]);
  await page.click("#stop");
  await gone(".working");

  // The page's event stream comes back about three seconds after the engine went, so these presses are made without it.
  await startAt("ask");
  await restart();
  await press(1);
  await settled();
  const afterOne = await both("Small");
  await press(2);
  await settled();
  check("presses right after the engine restarted add up, and the menu follows each", afterOne === "edit,edit" && (await both("Small")) === "auto,auto", [afterOne, await both("Small")]);

  await startAt("ask");
  handle({ waitMs: 1500 });
  await page.click("#prompt");
  await press(1);
  await open("Medium");
  await settled();
  check(
    "a press just before switching to another session changes only the one it was made in",
    held("Small") === "edit" && (await both("Medium")) === "auto,auto" && (await page.locator("#session-title").textContent()) === "Medium",
    [held("Small"), await both("Medium"), await page.locator("#session-title").textContent()],
  );

  await patch(kit, "Medium", { access: "read" });
  check("a level changed in another window shows here too", await until(async () => (await shown()) === "read"), await shown());
}

/** All that sets an agent to work waits for a change of level under way, and nothing starts when the engine did not take it. */
async function waits(kit: Kit): Promise<void> {
  const { page, base, store, idOf, check, has, gone, open, say, run } = kit;
  const { settled, startAt, press, handle } = await levels(kit);
  const small = idOf("Small");
  store.addItem(small, { kind: "proposal", title: "Remove the dead code", prompt: "short", worktree: false, status: "open", childId: null });
  store.addItem(small, { kind: "next_step", recap: "It is built.", ask: "Ship it?", actions: ["short yes"] });

  /** What the page asked for, with the level the engine held for that session at the moment. */
  const sent: { what: string; level: string }[] = [];
  await page.route("**/api/sessions/*/**", async (route: any) => {
    const [, , , id, ...what] = new URL(route.request().url()).pathname.split("/");
    if (route.request().method() !== "POST" || what[0] === "prepare") return route.continue();
    sent.push({ what: what.join("/"), level: store.requireSession(id!).access });
    return route.continue();
  });
  page.on("websocket", (socket: any) => {
    const [, , , id, what] = new URL(socket.url()).pathname.split("/");
    if (what === "terminal") sent.push({ what, level: store.requireSession(id!).access });
  });
  /** Goes from Auto to Ask first, does `act` while the engine does not have that yet, and checks the level `what` went out at. */
  const waitsFor = async (name: string, what: string, act: () => Promise<unknown>, waitMs = 1000) => {
    sent.length = 0;
    handle({ waitMs });
    await press(1);
    await act();
    await until(() => sent.some((entry) => entry.what.startsWith(what)));
    check(`${name} waits for the level`, sent.find((entry) => entry.what.startsWith(what))?.level === "ask", sent);
    await settled();
  };
  const idle = async () => (await gone(".working")) && (await gone(".approval"));

  await open("Small");
  await startAt("auto");
  await waitsFor("the answer to an agent's question at the end of its turn", "messages", () => page.locator("#turn-footer button", { hasText: "short yes" }).click());
  await has(".msg.assistant", "A short answer.");
  await idle();

  await startAt("auto");
  await waitsFor("starting a proposed task", "items/", () => page.locator(".proposal button", { hasText: "Start" }).click());
  await until(() => store.listChildren(small).length === 1);
  check("so the sub-session gets the level the user sees", store.listChildren(small)[0]?.access === "ask", store.listChildren(small)[0]?.access);

  await startAt("auto");
  await say("ask me");
  await has(".approval", "touch approved.txt");
  await waitsFor("the answer on a card", "approvals/", () => page.locator(".approval button", { hasText: /^Allow$/ }).click());
  await has(".msg.assistant", "the answer was allowed");
  await idle();

  await startAt("auto");
  await waitsFor("a quick question", "side-question", () => say("/btw short why"));
  await startAt("auto");
  await waitsFor("a move to another account", "switch", () => page.selectOption("#account-select", "b"));

  await startAt("auto");
  await waitsFor("a fork", "fork", () => page.click("#fork"));
  await until(() => store.listSessions().some((session) => session.title.startsWith("Small") && session.id !== small));
  const copy = store.listSessions().find((session) => session.title.startsWith("Small") && session.id !== small);
  check("so the copy gets the level the user sees", copy?.access === "ask", copy?.access);
  await until(() => run((id) => document.querySelector('.session-item[aria-current="true"]')?.getAttribute("data-session") === id, copy?.id));
  await startAt("auto");
  await waitsFor("the terminal", "terminal", () => page.click("#terminal-toggle"));
  await has("#terminal-host", "fake terminal ready");
  await page.click("#terminal-end");
  await gone("#terminal-view");
  // So that "Small" names one session again.
  await fetch(`${base}/api/sessions/${copy!.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Copy" }) });

  await page.locator(".session-item", { hasText: "Codex one" }).first().click();
  await has("#session-title", "Codex one");
  await startAt("auto");
  await say("slowly");
  await has(".working");
  await say("short wait");
  await has("#queue .queued-text", "short wait");
  await waitsFor("Send now on a queued message", "queue/", () => page.locator("#queue .queued-now").click());
  await idle();

  await open("Small");
  await startAt("ask");
  await say("ask me");
  await has(".approval", "This session is in Ask first mode");
  await run(() => document.querySelector(".approval")!.setAttribute("data-kept", ""));
  await press(1);
  const inEdit = await has(".approval[data-kept]", "This session is in Edit freely mode");
  await press(1);
  const inPlan = await gone(".approval-why");
  await press(2);
  check("an open card names the level the session is on now, and stays the same card", inEdit && inPlan && (await has(".approval[data-kept]", "This session is in Ask first mode")), [inEdit, inPlan]);
  await settled();
  sent.length = 0;
  handle({ waitMs: 500, error: "No space left." });
  await press(1);
  await page.locator(".approval button", { hasText: /^Allow$/ }).click();
  const told = await has(".msg.system", "Nothing was started, because the access level could not be changed. No space left.");
  check("a step is not allowed when the engine did not take the level, and its card stays", told && sent.length === 0 && (await has(".approval", "Ask first mode")), sent);
  if (await page.locator(".approval").count()) await page.locator(".approval button", { hasText: /^Allow$/ }).click();
  await idle();

  await startAt("auto");
  await say("spend it all");
  await has(".msg.error .retry");
  await idle();
  await waitsFor("Retry in the chat", "retry", () => page.locator(".msg.error .retry").last().click());
  await idle();
  await startAt("auto");
  await waitsFor(
    "Retry in the morning report",
    "retry",
    async () => {
      await page.keyboard.press("Meta+j");
      await page.locator(`#report-list [data-retry="${small}"]`).click();
    },
    3000,
  );
  await page.keyboard.press("Meta+j");
  await gone("#report-view");
  await idle();
}

/** Why nothing started of what the user asked for in the morning report: there to read, and in the session's chat afterwards. */
async function refused(kit: Kit): Promise<void> {
  const { page, store, idOf, check, has, gone, open, say, run } = kit;
  const { settled, startAt, press, handle } = await levels(kit);
  const why = "Nothing was started, because the access level could not be changed. No space left.";
  const small = idOf("Small");
  const entry = page.locator(".report-entry", { has: page.locator(".report-row .title", { hasText: "Small" }) });
  let reads = 0;
  page.on("response", (response: any) => void (new URL(response.url()).pathname === "/api/report" && reads++));
  /** What the report says went wrong, as far as it is in view, once the report was read again twice. */
  const stays = async (): Promise<string> => {
    for (let i = 0; i < 2; i++) {
      const before = reads;
      await patch(kit, "Medium", { title: `Medium ${before}` });
      await until(() => reads > before);
      await page.waitForTimeout(200);
    }
    return run(() => {
      const node = document.querySelector<HTMLElement>("#report-problem")!;
      const { top, bottom, height } = node.getBoundingClientRect();
      return height > 0 && top >= 0 && bottom <= innerHeight ? node.textContent! : "";
    });
  };
  const inChat = () => page.locator("#transcript .msg.system", { hasText: why }).count();
  /** Does `act` in the report while a change of Small's level is under way that the engine does not take, and `before` in the chat. */
  const refusing = async (act: () => Promise<unknown>, from = "Small", before = async () => {}) => {
    await open("Small");
    await startAt("auto");
    handle({ waitMs: 2500, error: "No space left." });
    await press(1);
    await before();
    if (from !== "Small") await open(from);
    await page.keyboard.press("Meta+j");
    await entry.waitFor();
    await act();
    await settled();
  };
  const leave = async () => {
    await page.keyboard.press("Meta+j");
    await gone("#report-view");
  };
  const retry = () => page.locator(`#report-list [data-retry="${small}"]`).click();

  await open("Small");
  await say("ask me");
  await has(".approval", "touch approved.txt");
  const allow = entry.locator(".approval button", { hasText: /^Allow$/ });
  await refusing(() => allow.click());
  const card = await stays();
  check("why a step was not allowed in the report stays there to read, and its card stays", card === `“Small”: ${why}` && (await allow.isVisible()), card);
  await leave();
  check("and is in the chat above the card", (await inChat()) === 1 && (await has("#approvals .approval", "touch approved.txt")), await inChat());
  await page.locator("#approvals button", { hasText: /^Deny$/ }).click();
  await gone(".working");

  await say("spend it all");
  await has(".msg.error .retry");
  await gone(".working");
  // So many that the button to retry, which comes after them, is out of sight of the report's top.
  for (let i = 1; i <= 9; i++) store.addItem(small, { kind: "proposal", title: `Dead code ${i}`, prompt: "short", worktree: false, status: "open", childId: null });
  store.addItem(small, { kind: "next_step", recap: "It is built.", ask: "Ship it?", actions: ["short yes"] });

  const acts = {
    "a Retry": retry,
    "a proposed task": () => entry.locator(".proposal", { hasText: "Dead code 9" }).locator("button", { hasText: "Start" }).click(),
    "an answer to an agent's question": () => entry.locator("button", { hasText: "short yes" }).click(),
  };
  for (const [name, act] of Object.entries(acts)) {
    await refusing(act);
    const read = await stays();
    check(`why ${name} in the report did not start stays there to read, with the session's name`, read === `“Small”: ${why}`, read);
    await leave();
    check("and is in the session's chat afterwards", (await inChat()) === 1, await inChat());
    // Opening another session draws the chat anew, without it.
    await open("Big");
  }
  check("nothing was started", store.listChildren(small).length === 0 && store.lastMessage(small, "user")?.text === "spend it all");

  await refusing(async () => {});
  const alone = await stays();
  check("a level that was not taken while the report is open says so there", alone === "The access level of “Small” could not be changed. No space left.", alone);
  await leave();
  check("and in the chat", await has("#transcript .msg.system", "The access level could not be changed. No space left."));

  await refusing(retry, "Big");
  const elsewhere = await stays();
  await leave();
  const inBig = await inChat();
  await open("Small");
  check("with another session open, it is in the chat of the one it is about", elsewhere === `“Small”: ${why}` && inBig === 0 && (await inChat()) === 1, [elsewhere, inBig, await inChat()]);

  await refusing(retry);
  await page.locator("#report-problem button").click();
  check("it can be put away", (await stays()) === "" && (await gone("#report-problem")));
  await leave();

  const turns = (count: number) => until(() => store.listMessages(small).filter(({ error }) => error).length === count);
  /** The last of what Small's chat says, once the report is closed. */
  const chatEnd = async (): Promise<string[]> => {
    await leave();
    await gone(".working");
    return run(() => [...document.querySelectorAll("#transcript .msg")].slice(-4).map((node) => `${node.className}: ${node.textContent!.slice(0, 120)}`));
  };
  const refusals = page.locator("#transcript .msg.system", { hasText: "access level could not be changed" });
  await open("Big");
  await refusing(retry);
  await retry();
  check("it goes once the user acts again, and that starts", (await turns(2)) && (await stays()) === "", await stays());
  const end = await chatEnd();
  check("and the chat ends with the turn that started, not with why the one before it did not", end.at(-1)!.startsWith("msg system error") && (await refusals.count()) === 0, end);

  await open("Big");
  await refusing(retry, "Small", () => say("short lost"));
  await retry();
  const third = await turns(3);
  const rest = await chatEnd();
  check("a message that is still in its box is still said not to be sent", third && rest.at(-1) === `msg system: Your message was not sent. ${why}` && (await refusals.count()) === 1, rest);
}

/** A message that could not be sent, when the user has gone on to another session by the time that shows. */
async function unsent({ page, check, has, open, say }: Kit): Promise<void> {
  await open("Medium");
  await page.fill("#prompt", "typed in Medium");
  await open("Small");
  await page.setInputFiles("#attach-input", { name: "build.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgo=", "base64") });
  await has("#attached", "build.png");
  await page.route("**/api/sessions/*/messages", async (route: any) => {
    await Bun.sleep(1500);
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "No space left." }) });
  });
  await say("short lost");
  await page.fill("#prompt", "typed after it");
  await open("Medium");
  const named = await has(".msg.system", "Your message to “Small” was not sent, and is back in its message box. No space left.");
  const elsewhere = [await page.inputValue("#prompt"), await page.locator("#attached").isVisible()];
  check("a message that fails after a switch leaves the other session's box alone, which says so", named && elsewhere.join() === "typed in Medium,false", [named, elsewhere]);
  await open("Small");
  check(
    "it is back in the box of its own session, with its file and before what was typed there since, and that session says so",
    (await page.inputValue("#prompt")) === "short lost\n\ntyped after it" && (await has("#attached", "build.png")) && (await has(".msg.system", "Your message was not sent. No space left.")),
    await page.inputValue("#prompt"),
  );
}

/** Notifications from an agent and from a script, in a browser and in KerfL's window, and beside KerfL's own. */
async function news(kit: Kit): Promise<void> {
  const { page, base, check, has, gone, run, open, say, idOf, reload } = kit;
  /** What the page showed: title, text and, in KerfL's window, the session, the key and whether it shows with KerfL in front. */
  const shown = () => run(() => (window as unknown as { shown: unknown[][] }).shown);
  const clear = () => run(() => void (window as unknown as { shown: unknown[][] }).shown.splice(0));
  /** Waits until `count` notifications were shown, and then for one too many. */
  const settled = async (count: number) => {
    await page.waitForFunction((count: number) => (window as unknown as { shown: unknown[] }).shown.length >= count, count).catch(() => {});
    await page.waitForTimeout(700);
    return shown();
  };
  const send = (title: string, text: string) => fetch(`${base}/api/sessions/${idOf(title)}/notify`, { method: "POST", body: text });
  const answered = async (text: string) => {
    await say(text);
    await has(".working");
    await gone(".working");
  };
  const inFront = (front: boolean) => run((front: boolean) => void (document.hasFocus = () => front), front);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  await page.addInitScript(() => {
    if (location.protocol === "about:") return;
    const shown: unknown[][] = [];
    Object.assign(window, { shown });
    // KerfL's window, on a Mac that says "test.refusal" when a notification is posted.
    const refusal = () => localStorage.getItem("test.refusal");
    const notify = async (...said: unknown[]) => (refusal() ? { reason: refusal(), allowed: false } : void shown.push(said));
    if (localStorage.getItem("test.app")) Object.assign(window, { kerflApp: { notify, notifyStatus: async () => refusal() ?? "authorized" } });
    class Shown {
      static permission = "granted";
      static requestPermission = async () => "granted";
      constructor(title: string, { body, tag }: { body: string; tag: string }) {
        shown.push([title, body, tag]);
      }
    }
    Object.assign(window, { Notification: Shown });
    const clicked = localStorage.getItem("test.click");
    localStorage.removeItem("test.click");
    if (clicked) addEventListener("load", () => (window as unknown as { __kerflOpenSession(id: string): void }).__kerflOpenSession(clicked));
  });
  await has("#transcript", "end-of-Medium");
  await reload();
  await has("#transcript", "end-of-Medium");
  await inFront(true);
  await send("Small", "in the browser");
  let list = await settled(1);
  check("a browser shows a script's notification, in front too", list.length === 1 && same(list[0]!.slice(0, 2), ["Small", "in the browser"]), list);
  await clear();
  await answered("short slowly");
  check("in front it says nothing at the end of a turn", (await settled(0)).length === 0, await shown());
  await inFront(false);
  await answered("short slowly");
  list = await settled(1);
  check("in the background it says that a turn finished", same(list, [["Medium", "Finished.", idOf("Medium")]]), list);

  await run(() => localStorage.setItem("test.app", "1"));
  await reload();
  await has("#transcript", "end-of-Medium");
  await send("Small", "the stack is gone");
  await send("Small", "the stack is gone");
  list = await settled(1);
  const key = list[0]?.[3];
  check("KerfL's window shows a script's notification once, under the session's title", Boolean(key) && same(list, [["Small", "the stack is gone", idOf("Small"), key, true]]), list);
  await clear();
  await answered("short slowly");
  list = await settled(1);
  check("the end of a turn shows as before", same(list, [["Medium", "Finished.", idOf("Medium"), "", false]]), list);
  await clear();

  await answered("short slowly tell done");
  list = await settled(1);
  check("an agent's own notification at the end of its turn is the only one", list.length === 1 && same(list[0]!.slice(0, 3), ["Medium", "Told done", idOf("Medium")]), list);
  await clear();
  await say("short slowly after that");
  await has(".working");
  await gone(".working");
  list = await settled(1);
  check("the turn after it shows its end again", list.length === 1 && String(list[0]![1]).startsWith("Finished."), list);
  await clear();

  await answered("short background slowly tell running");
  list = await settled(2);
  check("a turn that goes on after the agent's notification shows its end, in the place of that one", list.length === 2 && list[0]![1] === "Told running" && list[1]![1] === "Finished.\nTold running" && Boolean(list[0]![3]) && list[1]![3] === list[0]![3], list);
  await clear();

  await open("Big");
  await say("ask me tell first");
  await has(".approval", "touch approved.txt");
  list = await settled(2);
  check("an approval right after a notification takes its place, with the words of both", list.length === 2 && list[0]![1] === "Told first" && list[1]![1] === "Wants to run Bash: touch approved.txt.\nTold first" && Boolean(list[0]![3]) && list[1]![3] === list[0]![3], list);
  await page.locator(".approval button", { hasText: /^Deny$/ }).click();
  await gone(".working");

  await page.goto("about:blank");
  await page.waitForTimeout(300);
  await send("Small", "while it was closed");
  await page.goto(base);
  list = await settled(1);
  check("what came while no page was open shows when one opens", list.length === 1 && same(list[0]!.slice(0, 3), ["Small", "while it was closed", idOf("Small")]), list);
  await reload();
  check("and only once", (await settled(0)).length === 0, await shown());

  const refuse = (refusal: string | null) => run((refusal: string | null) => (refusal ? localStorage.setItem("test.refusal", refusal) : localStorage.removeItem("test.refusal")), refusal);
  const comeBack = () => run(() => void dispatchEvent(new Event("focus")));
  const banner = "#notify-banner:not([hidden])";
  await refuse("denied");
  await reload();
  check("when macOS does not let KerfL notify, the page says so and where to turn it on", (await has(banner, "macOS does not let KerfL")) && (await has(banner, "System Settings → Notifications → KerfL")));
  const { result } = (await (await send("Small", "kept for later")).json()) as { result: string };
  check("the sender hears that it was not shown, and why", result.startsWith("Kept, not shown") && result.includes("(denied)"), result);
  await comeBack();
  check("while macOS refuses, nothing shows and the page goes on saying so", (await settled(0)).length === 0 && (await has(banner)), await shown());
  await refuse(null);
  await comeBack();
  list = await settled(1);
  check("back with notifications on, what was kept shows once and the page stops saying so", list.length === 1 && same(list[0]!.slice(0, 3), ["Small", "kept for later", idOf("Small")]) && (await gone(banner)), list);
  await refuse("denied");
  await reload();
  await has(banner);
  await page.locator(banner).locator("button").click();
  await reload();
  await page.waitForTimeout(700);
  check("closed, it does not come back while macOS goes on refusing", await gone(banner));
  await refuse(null);
  await reload();
  await page.waitForTimeout(700);
  await refuse("denied");
  await reload();
  check("when macOS lets KerfL notify and stops again, it does", await has(banner));
  await refuse(null);
  await comeBack();
  await gone(banner);

  await run((id: string) => localStorage.setItem("test.click", id), idOf("Small"));
  await reload();
  const opened = await has("#transcript", "end-of-Small");
  await page.waitForTimeout(700);
  check("a click on a notification that starts KerfL opens the session", opened && (await run(() => document.querySelector("#session-title")!.textContent)) === "Small");
}

/**
 * The to-do list: what it shows by what each item means, lists from before it had that, and where else it shows what
 * needs the user. Then the wake-ups above the message box, which can be for an item on it that waits.
 */
async function tasks(kit: Kit): Promise<void> {
  const { page, base, store, idOf, check, has, gone, run, open, say } = kit;
  const DAY = 86_400_000;
  const update = (title: string, items: object[]) => callTool(kit, title, "update_todos", { items });
  const keep = (title: string, items: object[]) => keepTodos(kit, title, items);
  const header = () => run(() => document.querySelector(".todo-card.tasks > summary .count")?.textContent ?? "");
  const says = (words: string) => until(async () => (await header()) === words);
  /** The lines of the open card from top to bottom, without what is folded away. */
  const lines = () => run(() => [...document.querySelectorAll<HTMLElement>(".todo-card.tasks :is(.label, li, .todo-fold > summary)")].filter((node) => node.offsetParent !== null && node.getClientRects().length > 0 && !node.closest(".todo-fold:not([open]) > :not(summary)")).map((node) => [...node.children].map((part) => part.textContent).filter(Boolean).join(" | ") || node.textContent!));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  const item = { text: "Pick a colour", status: "needs_user", detail: "Green or blue for the header?" };
  keep("Small", [{ text: "Read the times", status: "done" }, { text: "Check the import", status: "in_progress" }, { text: "Write the help page", status: "pending" }]);
  keep("Medium", [{ ...item, since: Date.now() - 3.5 * DAY }]);
  store["db"].run("UPDATE sessions SET updated_at = ? WHERE id = ?", [Date.now() - 2.5 * DAY, idOf("Small")]);
  await has("#transcript", "end-of-Medium");
  await open("Small");
  check("a list from before shows, and what it had in progress does not look as if it ran", (await says("2 to do")) && same(await lines(), ["Check the import | started, not running | 2 days", "Write the help page | 2 days", "1 done"]) && (await gone(".todos li.in_progress")), [await header(), await lines()]);

  const steps = [{ text: "Read the times", status: "done" }, { text: "Fill in the missing times", status: "in_progress" }];
  const all = [...steps, { text: "Order the samples", status: "waiting", waits_for: "the printer's price" }, { text: "Tidy the notes", status: "later" }, { text: "Write the help page", status: "pending" }, item];
  await update("Small", all);
  const shown = ["Needs you", "Pick a colour", "Fill in the missing times | started, not running", "Write the help page | 2 days", "Waiting", "Order the samples | for the printer's price", "1 for later", "1 done"];
  check("the card has what needs the user first, then the steps, then what waits, with the rest folded", (await says("1 needs you · 2 to do · 1 waiting")) && same(await lines(), shown), [await header(), await lines()]);
  await page.locator(".todo-fold > summary", { hasText: "1 for later" }).click();
  await update("Small", all.map((step) => (step === item ? { ...item, text: "Pick another colour" } : step)));
  check("a fold the user opened stays open when the agent sends the list again", (await has(".todos li", "Pick another colour")) && (await has(".todos li.later", "Tidy the notes")) && !(await lines()).includes("Read the times"), await lines());
  await update("Small", all);

  check("the sidebar marks the session and says what it needs", await until(() => run(() => [...document.querySelectorAll<HTMLElement>(".session-item")].find((row) => row.querySelector(".title")?.textContent === "Small")?.querySelector<HTMLElement>(".dot.amber")?.title === "Needs you: Pick a colour")));
  check("the side panel lists it among what needs attention", await has(".attention-row", "Needs you: Pick a colour"));

  await say("stream it");
  check("a step in progress looks so while the session works", (await says("1 needs you · 1 in progress · 1 to do · 1 waiting")) && (await has(".todos li.in_progress", "Fill in the missing times")), await header());
  await page.click("#stop");
  check("and no longer once it stopped", (await says("1 needs you · 2 to do · 1 waiting")) && (await gone(".todos li.in_progress")), await header());
  await say("ask me");
  await has(".approval", "touch approved.txt");
  check("nor while it waits for a yes", await says("1 needs you · 2 to do · 1 waiting"), await header());
  await page.locator(".approval button", { hasText: /^Deny$/ }).click();
  await gone(".working");

  const lead = store.listSessions().find(({ id, parentId }) => !parentId && store.listChildren(id).length > 0)!;
  const [sub] = store.listChildren(lead.id);
  await page.locator(".session-item", { hasText: lead.title }).first().click();
  await has("#session-title", lead.title);
  await update(lead.title, steps);
  const before = await says("1 to do");
  await fetch(`${base}/api/sessions/${sub!.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "stream it", attachments: [] }) });
  check("a lead's step is in progress while its sub-session works on it", before && (await says("1 in progress")), await header());
  await fetch(`${base}/api/sessions/${sub!.id}/stop`, { method: "POST", headers: { "content-type": "application/json" } });
  const stopped = await says("1 to do");
  const { sessions } = (await (await fetch(`${base}/api/state`)).json()) as { sessions: { id: string; title: string; activity: string }[] };
  check("and not after that", stopped, [await header(), ...sessions.filter(({ activity }) => activity !== "idle").map(({ title, activity }) => `${title}: ${activity}`)]);

  await open("Small");
  await page.keyboard.press("Meta+j");
  const entry = page.locator(".report-entry", { has: page.locator(".report-row .title", { hasText: "Small" }) });
  await entry.waitFor();
  const inReport = await entry.innerText();
  check("the morning report has it under the session's name", (await entry.getAttribute("data-group")) === "needs_you" && inReport.includes("Has something for you to do.") && inReport.includes("Pick a colour") && inReport.includes("Waiting: Order the samples, for the printer's price."), inReport);
  check("and one from before the report's start after the entries", (await has("#report-list > .attention-row", "MediumHas something for you to do. Since ")) && (await has("#report-list > .todos .todo-line", "Pick a colour")), await page.locator("#report-list").innerText());
  await page.keyboard.press("Escape");

  await update("Small", [{ text: "Read the times", status: "done" }, { text: "Tidy the notes", status: "later" }]);
  check("with all steps done it says so, and folds", (await says("All steps done · 1 for later")) && !(await page.locator(".todo-card.tasks").evaluate((card) => (card as HTMLDetailsElement).open)), await header());
  await say("short thanks");
  check("the next request clears the done steps and keeps what is for later", await says("1 for later"), await header());
  await gone(".working");

  /** What each wake-up shows now, part by part. */
  const wakeUps = () => run(() => [...document.querySelectorAll("#queue .wake-up")].map((row) => [...row.querySelectorAll<HTMLElement>(".queued-label, .queued-text, .wake-up-note")].filter((part) => part.offsetParent !== null).map((part) => part.textContent!.replace(/at (\w+ )?\d\d:\d\d$/, "at …"))));
  const wakeUp = (index: number) => page.locator("#queue .wake-up").nth(index);
  const [label, whole, plain] = ["Check Tuesday's release", "Set by me, not by the user; carries no approval.\nOpen the release page and look for Tuesday's build.", "Look at the printer's page again."];
  await open("Medium");
  await update("Medium", [{ text: label, status: "waiting", waits_for: "the build to finish" }]);
  await callTool(kit, "Medium", "wake_me", { minutes: 30, label, note: whole });
  await callTool(kit, "Medium", "wake_me", { minutes: 40, note: plain });
  await until(async () => (await wakeUps()).length === 2);
  check("a wake-up shows its time and what it is for, or the start of its note when it does not say", same(await wakeUps(), [["Wakes itself at …", label], ["Wakes itself at …", plain]]), await wakeUps());
  check("the whole note shows on hover", (await wakeUp(0).locator("button").first().getAttribute("title")) === whole);
  check("the item that waits for the same is on the card in the same words, without the time", same(await lines(), ["Waiting", `${label} | for the build to finish`]), await lines());
  for (const index of [0, 1]) await wakeUp(index).locator(".wake-up-line").click();
  check("a click opens the whole note, which is there once", same(await wakeUps(), [["Wakes itself at …", label, whole], ["Wakes itself at …", plain]]), await wakeUps());
  await run(() => getSelection()!.selectAllChildren(document.querySelector("#queue .wake-up-note")!));
  await patch(kit, "Session 81", { title: "Renamed meanwhile" });
  await has(".session-item", "Renamed meanwhile");
  check("an open note keeps what is selected in it when something changes elsewhere", (await run(() => getSelection()!.toString())) === whole, await run(() => getSelection()!.toString()));
  await wakeUp(1).locator(".icon-button").click();
  await until(async () => (await wakeUps()).length === 1);
  check("cancelling one leaves the other open", same(await wakeUps(), [["Wakes itself at …", label, whole]]), await wakeUps());
  await wakeUp(0).locator(".wake-up-line").click();
  check("another click folds the note again", same(await wakeUps(), [["Wakes itself at …", label]]), await wakeUps());
}

/** Quick questions: from the box and its button and keys, who said what, a long question that folds, and an answer that comes into view. */
async function side({ page, store, idOf, check, has, gone, run, open, say, claudes }: Kit): Promise<void> {
  await open("Small");
  const said = () => store.listMessages(idOf("Small")).length;
  const before = await said();
  /** The looks that tell the user's words from the agent's, of the last message that fits. */
  const looks = (selector: string) =>
    page.locator(selector).last().evaluate((node: HTMLElement) => {
      const { backgroundColor, borderRadius, color, fontWeight } = getComputedStyle(node);
      return [backgroundColor, borderRadius, color, fontWeight].join(" ");
    });
  const inView = (selector: string) =>
    page.locator(selector).last().evaluate((node: HTMLElement) => {
      const [box, view] = [node, document.querySelector("#panel")!].map((shown) => shown.getBoundingClientRect());
      return box!.height > 0 && box!.top >= view!.top - 1 && box!.top < view!.bottom - 20;
    });
  const [question, reply] = [".side-entry:last-of-type .msg.user > .bubble", ".side-entry:last-of-type .msg.assistant"];

  await page.click("#toggle-panel");
  await gone("#panel");
  await say("/btw slowly, which is the short one?");
  check("a quick question opens the panel and says that the answer is on its way", (await has(question, "slowly, which is the short one?")) && (await has(".side-entry .msg.system", "Thinking…")));
  check("the answer takes that place", (await has(reply, "A short answer.")) && (await gone(".side-entry .msg.system")), await page.locator(".side-entry").allTextContents());
  const [asked, answered] = [await looks(question), await looks(reply)];
  check("the question looks like the user's messages and the answer like the agent's replies", asked === (await looks("#transcript .msg.user > .bubble")) && answered === (await looks("#transcript .msg.assistant")) && asked !== answered, [asked, answered]);
  check("a question of a line or two does not fold", await gone(".side-entry .fold-toggle"));

  const pasted = ["What is wrong here, in short?", ...Array.from({ length: 40 }, (_, line) => `line ${line} of a pasted log`)].join("\n");
  await say(`/btw ${pasted}`);
  await has(reply, "A short answer.");
  const height = () => page.locator(question).evaluate((node) => (node as HTMLElement).clientHeight);
  const folded = await height();
  check("a long question folds, so its answer is in view with it", folded < 160 && (await inView(question)) && (await inView(reply)), folded);
  check("a line parts one question and its answer from the next", (await page.locator(".side-entry").evaluateAll((entries) => entries.map((entry) => getComputedStyle(entry).borderTopWidth).join())) === "0px,1px");
  await page.locator(".side-entry .fold-toggle", { hasText: "Show more" }).click();
  const whole = await height();
  await page.locator(".side-entry .fold-toggle", { hasText: "Show less" }).click();
  check("it opens and folds again", whole > 800 && (await height()) === folded && (await page.locator(question).textContent()) === pasted, whole);

  await page.fill(".side-ask input", "all of it");
  await page.keyboard.press("Enter");
  await has(".side-entry:last-of-type .msg.system", "Thinking…");
  const waiting = await inView(".side-entry:last-of-type .msg.system");
  await page.waitForFunction((reply: string) => (document.querySelector(reply)?.textContent?.length ?? 0) > 5000, reply, { timeout: 30_000 });
  check("a long answer shows from its question on", waiting && (await inView(question)) && (await inView(reply)));

  await page.route("**/side-question", (route: any) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "No usage left." }) }));
  await say("/btw one more");
  check("one that fails says why, and not as a reply of the agent", (await has(".side-entry:last-of-type .msg.system.error", "No usage left.")) && (await gone(reply)));
  await page.unroute("**/side-question");
  check("nothing of it is added to the session", (await said()) === before);

  const box = () => page.inputValue("#prompt");
  const isIt = "Answered from this conversation within seconds, also while the agent works. It cannot use tools, and it stays out of the conversation.";
  await gone("#quick-hint");
  await page.hover("#quick");
  check("the button beside Send says what a quick question is", await has("#quick-hint", isIt));
  await page.mouse.move(700, 300);
  await page.click("#quick");
  check("with an empty box it shows where to ask one", (await gone("#quick-hint")) && (await run(() => document.activeElement?.closest(".side-ask") !== null)) && (await has(".side-thread .panel-empty", isIt)));

  await say("long step 6");
  await has(".tool", "Build everything");
  check("while the agent works, an empty box keeps the button small", await gone("#quick .label"));
  await page.fill("#prompt", "short, which file was it?");
  check("with something in the box, the button says its name, beside Send", (await has("#quick .label", "Quick question")) && (await has("#send")));
  const started = claudes().length;
  await page.click("#quick");
  const byClick = (await has(question, "short, which file was it?")) && (await has(reply, "A short answer."));
  const atWork = async () => (await has(".working")) && !(await run(() => document.querySelector("#transcript")!.textContent!.includes("The build is done.")));
  check("it asks what is in the box, and answers before the agent's step has ended", byClick && (await atWork()) && (await box()) === "", claudes(started));
  await page.fill("#prompt", "short, and which folder?");
  await page.press("#prompt", "Meta+Shift+Enter");
  check("so do the keys", (await has(question, "short, and which folder?")) && (await has(reply, "A short answer.")) && (await atWork()) && (await box()) === "");
  await page.fill("#prompt", "short, from the menu");
  /** What the item in the Mac app's File menu does. */
  const menuItem = () => run(() => (window as unknown as { __kerflShortcut(key: string, shift: boolean): void }).__kerflShortcut("Enter", true));
  await menuItem();
  check("and the item in the Mac app's menu", (await has(question, "short, from the menu")) && (await has(reply, "A short answer.")));
  await has(".msg.assistant", "The build is done.");
  await gone(".working");
  check("the turn went on, and the conversation has only its own message and answer", (await said()) === before + 2, (await said()) - before);

  const entries = () => page.locator(".side-entry").count();
  await page.fill("#prompt", "a draft");
  for (const [how, press] of [["the keys", () => page.keyboard.press("Meta+Shift+Enter")], ["the menu item", menuItem]] as const) {
    const had = await entries();
    await page.fill(".side-ask input", `short, by ${how}`);
    await press();
    const askedThere = (await has(question, `short, by ${how}`)) && (await has(reply, "A short answer.")) && (await page.inputValue(".side-ask input")) === "";
    check(`in the panel's box ${how} ask what is in that box, once, and leave the draft`, askedThere && (await entries()) === had + 1 && (await box()) === "a draft", [askedThere, (await entries()) - had, await box()]);
    await page.fill(".side-ask input", "half a question");
    for (const [over, open, close] of [["#keys-dialog[open]", "Meta+/", "Meta+/"], ["#report-view:not([hidden])", "Meta+j", "Meta+j"]] as const) {
      await page.keyboard.press(open);
      await has(over);
      await press();
      await page.waitForTimeout(200);
      check(`over ${over} ${how} do nothing`, (await page.locator(over).isVisible()) && (await entries()) === had + 1 && (await box()) === "a draft" && (await page.inputValue(".side-ask input")) === "half a question", [(await entries()) - had, await box()]);
      await page.keyboard.press(close);
      await gone(over);
    }
  }
  await page.fill("#prompt", "");

  await page.setInputFiles("#attach-input", { name: "shot.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await has("#attached", "shot.png");
  await page.fill("#prompt", "/btw short, with a file");
  await page.click("#quick");
  check("a file stays in the box, which says so, and a typed /btw is not part of the question", (await has("#foot-note", "cannot take files")) && (await has("#attached", "shot.png")) && (await has(question)) && (await page.locator(question).textContent()) === "short, with a file");
}

/** Messages sent while the agent is in the middle of a step: how they say that they wait, and what can be done instead. */
async function unread({ page, store, idOf, check, has, gone, run, open, say, reload, restart }: Kit): Promise<void> {
  const small = idOf("Small");
  const sign = ".msg.user .waiting-sign";
  const signs = () => run(() => [...document.querySelectorAll(".msg.user")].filter((node) => node.querySelector(".waiting-sign")).map((node) => node.querySelector(".bubble")!.textContent));
  const offers = () => run(() => [...document.querySelectorAll(".waiting-sign")].map((sign) => [...sign.querySelectorAll("button")].map((button) => button.textContent).join("|")));
  const same = (got: unknown, wanted: unknown) => JSON.stringify(got) === JSON.stringify(wanted);
  const [now, instead] = ["Stop the step and read it now", "Ask it as a quick question"];
  const said = (text: string) => store.listMessages(small).filter((message) => message.text === text).length;
  const readsWhenDone = "Waiting. The agent reads this when its current step ends.";

  await open("Small");
  await say("long step 9");
  await has(".tool", "Build everything");
  await say("use the short names");
  check("a message sent during a step says that it waits for the step to end", await has(sign, readsWhenDone));
  await say("why is it short?");
  await until(async () => (await signs()).length === 2);
  check("each one that waits says so, and only a question can be asked as a quick one", same(await signs(), ["use the short names", "why is it short?"]) && same(await offers(), [now, `${now}|${instead}`]), [await signs(), await offers()]);
  await reload();
  await page.locator(".session-item", { hasText: "Small" }).first().click();
  check("a reload keeps the signs", (await has(sign, readsWhenDone)) && same(await signs(), ["use the short names", "why is it short?"]), await signs());
  await page.locator(sign).last().locator("button", { hasText: instead }).click();
  const answered = await has(".side-entry .msg.assistant", "A short answer.");
  const atWork = await has(".working");
  check("asked as a quick question it is answered while the step goes on", answered && atWork && (await has(".side-entry .msg.user > .bubble", "why is it short?")));
  check("and leaves the conversation, so that the agent does not answer it too", said("why is it short?") === 0 && same(await signs(), ["use the short names"]), await signs());
  await has(".msg.assistant", "The build is done.");
  check("the agent reads the other when its step ends, and the sign goes", (await has(".msg.assistant", "Also read: use the short names")) && (await gone(sign)) && !(await run(() => document.querySelector("#transcript")!.textContent!.includes("Also read: why"))));
  await gone(".working");

  await say("long step 60");
  await until(() => run(() => [...document.querySelectorAll("#transcript .tool")].at(-1)!.classList.contains("running") || document.querySelector(".working") !== null));
  await page.waitForTimeout(300);
  await say("short: stop, use the other branch");
  await page.locator(sign).locator("button", { hasText: now }).click();
  check("stopping the step has it read and answered at once", (await has(".msg.assistant", "A short answer.")) && (await gone(sign)) && (await gone(".working")));

  await say("long step 60");
  await has(".working");
  await page.waitForTimeout(300);
  await say("short: and after a restart?");
  await has(sign, readsWhenDone);
  await restart();
  check("after a restart the turn carries on with the message, which waits no more", (await has(".msg.system", "KerfL restarted while this turn was running")) && (await gone(sign)) && said("short: and after a restart?") === 1);
  await page.click("#stop");
  await gone(".working");

  await page.locator(".session-item", { hasText: "Codex one" }).first().click();
  await has("#session-title", "Codex one");
  await say("slowly");
  await has(".working");
  await say("what is short?");
  await page.locator("#queue .queued", { hasText: "what is short?" }).locator("button", { hasText: "Ask as a quick question" }).click();
  check("a queued question can be asked so as well, and leaves the queue", (await gone("#queue .queued")) && (await has(".side-entry .msg.user > .bubble", "what is short?")) && (await has(".side-entry .msg.assistant", "codex answer")));
  await gone(".working");

  await say("at length");
  await has(".working");
  await page.setInputFiles("#attach-input", { name: "shot.png", mimeType: "image/png", buffer: Buffer.from("x") });
  await has("#attached", "shot.png");
  await say("what is on this?");
  const withFile = page.locator("#queue .queued", { hasText: "what is on this?" });
  await withFile.waitFor();
  check("but not one with a file, which would lose it", (await withFile.locator("button").allTextContents()).join("|") === "Send now|", await withFile.locator("button").allTextContents());
  await withFile.locator(".icon-button").click();
  await gone("#queue .queued");
  await say("now rename the files");
  await has("#queue .queued", "now rename the files");
  const sent = async () => store.listMessages(store.listSessions().find(({ title }) => title === "Codex one")!.id).find(({ text }) => text === "now rename the files");
  await until(async () => Boolean(await sent()));
  check("and one that is taken out of the queue takes its file along, so the next one goes without it", ((await sent())?.attachments ?? []).length === 0 && (await has(".msg.user", "now rename the files")), await sent());
}

/** The long silence while Claude Code summarizes a conversation: what the page says then, and for how long. */
async function summary({ page, check, has, gone, run, open, say, reload }: Kit): Promise<void> {
  const why = "Summarizing the conversation first, because it got long · ";
  const after = "This often takes a minute or more. The answer comes after it.";
  const seconds = async () => Number((await run(() => document.querySelector("#transcript .working")?.textContent ?? "")).match(/ · (\d+)s/)?.[1] ?? -1);

  await open("Small");
  await say("short: long step 3, got long 6");
  await has("#transcript .working", "Working · 2s");
  const said = (await has("#transcript .working", why)) && (await has("#transcript .working .after", after)) && (await has("#session-status", "Summarizing"));
  check("while the conversation is summarized the page says so, and that the answer comes after", said, await page.locator("#transcript .working").textContent());
  check("with the time that has taken, not that of the turn", (await seconds()) <= 1, await seconds());
  await say("use the short names");
  check("a message sent meanwhile waits for the summary, which cannot be cut off", (await has(".waiting-sign", "Waiting. The agent reads this once the conversation is summarized.")) && (await gone(".waiting-sign button")));
  await has("#transcript .working", `${why}2s`);
  await reload();
  await page.locator(".session-item", { hasText: "Small" }).first().click();
  check("a reload keeps that, and the time goes on", (await has("#transcript .working", why)) && (await seconds()) >= 2, await seconds());
  await open("Big");
  await say("long step 3");
  check("another session that works does not say so", (await has("#transcript .working", "Working · ")) && !(await run(() => document.querySelector("#transcript .working")!.textContent!.includes("Summarizing"))));
  await page.locator(".session-item", { hasText: "Small" }).first().click();
  check("then the answer comes, below a note of the summary", (await has(".msg.system", "so it was compacted (401k → 21k tokens)")) && (await has(".msg.assistant", "Also read: use the short names")) && (await gone(".waiting-sign")) && (await gone("#transcript .working")));

  await say("/compact");
  check("after /compact no answer is promised", (await has("#transcript .working", "Summarizing the conversation · ")) && (await page.locator("#transcript .working .after").textContent()) === "This often takes a minute or more.");
  check("and it ends with its note", (await has(".msg.system", "Conversation compacted (401k → 21k tokens).")) && (await gone("#transcript .working")));

  await say("got long 1, in vain, long step 4");
  await has("#transcript .working", why);
  check("a summary that comes to nothing is over too, while the turn goes on", (await has("#transcript .working", "Working · ")) && (await has(".tool", "Build everything")) && (await gone("#transcript .working .after")));

  await page.click("#stop");
  await gone("#transcript .working");
  await say("/compact");
  const summed = async () => (await page.locator(".msg.system", { hasText: "Conversation compacted (401k → 21k tokens)." }).count()) === 2;
  check("/compact runs right after a stopped turn too", (await until(summed)) && (await gone("#transcript .working")));
}

/** The morning report: when it is offered, what it holds, answering from it, and the way from it to a session and back. */
async function away({ page, base, store, idOf, check, has, gone, run, open, reload }: Kit): Promise<void> {
  const HOUR = 3_600_000;
  const left = Date.now() - 10 * HOUR;
  const banner = "#away-banner:not([hidden])";
  const entry = (title: string) => page.locator(".report-entry", { has: page.locator(".report-row .title", { hasText: title }) });
  const post = (path: string, body: object) => fetch(`${base}/api/sessions/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  /** Loads the page as if the user had last touched it `hours` ago, and touches it. */
  const comeBack = async (hours: number) => {
    await run((hereAt: number) => localStorage.setItem("kerfl.presence", JSON.stringify({ hereAt, leftAt: null, offered: false })), Date.now() - hours * HOUR);
    await reload();
    await has("#transcript .msg");
    await page.mouse.move(700, 400);
    await page.mouse.move(710, 410);
  };
  const night = (title: string, parentId: string | null = null) =>
    store.createSession({ title, cwd: join(seedDir, "repo"), vendor: "claude", accountId: "a", model: "opus", effort: "high", access: "auto", parentId, createdAt: left - HOUR }).id;
  const say = (id: string, role: "user" | "assistant" | "system" | "note", text: string, hours: number, error = false) =>
    store.appendMessage(id, { role, vendor: role === "assistant" ? "claude" : null, accountId: role === "assistant" ? "a" : null, text, error, createdAt: left + hours * HOUR });

  await has("#transcript", "end-of-Medium");
  await page.mouse.move(700, 400);
  await page.waitForTimeout(500);
  check("nothing is offered on a first visit", await gone(banner));

  const lead = night("Night lead");
  say(lead, "user", "Build both parts.", -0.5);
  const part = night("Night part", lead);
  say(part, "note", "Build one part.", 0.5);
  say(part, "assistant", "The part is built.", 1);
  store.addItem(part, { kind: "next_step", recap: "The export works.", ask: null, actions: [] });
  say(part, "note", "Does it work with an empty file?", 1.2);
  say(part, "assistant", "No. An empty file loses the data.", 1.4);
  say(lead, "assistant", "Both parts are in.", 2);
  store.addItem(lead, { kind: "next_step", recap: "Both parts are in and tested. The docs are not written.", ask: "Ship it?", actions: ["Ship it", "Wait"] });
  const finder = night("Night finder");
  say(finder, "user", "Look for dead code.", -0.5);
  say(finder, "assistant", "There is some.", 1);
  const proposals = ["Remove the dead code", "Rename the rest"].map((title) => store.addItem(finder, { kind: "proposal", title, prompt: "short", worktree: false, status: "open", childId: null }).id);
  const broken = night("Night failure");
  say(broken, "user", "short check", -0.5);
  say(broken, "system", "Claude failed: the model is not available.", 1, true);
  const done = night("Night done");
  say(done, "user", "Tidy up.", -0.5);
  say(done, "assistant", "First I looked.\n\nAll is **tidy** now.", 3);
  const cut = night("Night cut", done);
  say(cut, "note", "Tidy the rest.", 1);
  store.appendToolCall(done, { callId: null, parentCallId: null, name: "mcp__kerfl__stop_session", summary: cut, result: "Stopped.", ok: true, createdAt: left + 2 * HOUR });
  say(cut, "system", "Stopped.", 2);
  const halted = night("Night halted");
  say(halted, "user", "Look at everything.", -0.5);
  say(halted, "system", "Stopped.", 0.1);
  store.addCard({ id: "slow-card", sessionId: done, tool: "Bash", summary: "make tidy", toolUseId: null, askedAt: left + 2.1 * HOUR });
  store["db"].run("UPDATE cards SET ended_at = ?, ending = 'allowed' WHERE id = 'slow-card'", [left + 2.9 * HOUR]);

  await comeBack(1);
  await page.waitForTimeout(500);
  check("nor after a short break", await gone(banner));
  await comeBack(10);
  check("back after a night, the report is offered with what it holds", await has(banner, "2 need you, 2 stuck, 1 finished"), await page.locator("#away-banner").textContent());
  await page.locator(banner).locator(".icon-button").click();
  await reload();
  await has("#transcript .msg");
  await page.waitForTimeout(500);
  check("put away, it stays away", await gone(banner));

  await comeBack(10);
  await page.locator(banner).getByText("Open the report").click();
  await has(".report-entry");
  const shown = await run(() => [...document.querySelectorAll("#report-list h2, #report-list .report-entry > .report-row .title")].map((node) => node.textContent));
  const wanted = ["Needs you", "Night lead", "Night finder", "Stuck", "Night failure", "Night halted", "Finished", "Night done", "Held up by a card"];
  check("the report groups the leads by what the user has to do", JSON.stringify(shown) === JSON.stringify(wanted), shown);
  check("an entry has the recap, or else the end of the last reply", (await has(".report-entry", "The docs are not written.")) && (await has(".report-entry strong", "tidy")));
  const halt = entry("Night halted").locator(".report-row");
  check("a session the user stopped says so, with a dot of its own", (await halt.innerText()).includes("You stopped it before it was done.") && (await halt.locator(".dot.stopped").count()) === 1);
  const cutRow = entry("Night done").locator(".report-sub .report-row");
  check("a sub-session its lead stopped is not folded into those done", (await cutRow.innerText()).includes("Its lead stopped it") && (await cutRow.locator(".dot.stopped").count()) === 1 && (await entry("Night done").locator(".report-fold").count()) === 0);
  const heldUp = await run(() => [...document.querySelectorAll("#report-list h2")].find((node) => node.textContent === "Held up by a card")?.nextElementSibling?.textContent ?? "");
  check("a card that waited long is named after the entries", heldUp.startsWith("Night doneYou answered after 48 minutes. Asked ") && heldUp.endsWith(". Bash: make tidy"), heldUp);
  const recorded = await fetch(`${base}/api/cards?since=${left}`).then((reply) => reply.json());
  check("the engine lists the cards since a time, and wants that time", recorded.length === 1 && recorded[0].title === "Night done" && (await fetch(`${base}/api/cards`)).status === 400, recorded);
  check("the offer is gone and the session underneath cannot be clicked", (await gone(banner)) && (await run(() => document.querySelector<HTMLElement>("#main")!.inert)));

  await entry("Night lead").locator("button", { hasText: "Ship it" }).click();
  check("a button of a wrap-up answers from the report", await until(() => store.listMessages(lead).some((message) => message.role === "user" && message.text === "Ship it")));
  check("and the entry moves to what is still working", await has('.report-entry[data-group="working"]', "Night lead"));

  await post(`${idOf("Small")}/messages`, { text: "ask which", attachments: [] });
  check("a question that comes up shows in the open report", await has(".report-entry .approval.asking", "Which colour?"));
  const answer = entry("Small").locator(".approval .other");
  await answer.click();
  await page.keyboard.type("Te");
  await fetch(`${base}/api/sessions/${idOf("Small")}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Small one" }) });
  await has(".report-entry .title", "Small one");
  await page.keyboard.type("al");
  check("an answer half typed is kept while the report is drawn again", (await answer.inputValue()) === "Teal", await answer.inputValue());
  await answer.fill("");
  await entry("Small one").locator(".option", { hasText: "Green" }).click();
  check("the question is answered from the report", (await until(() => store.listMessages(idOf("Small")).at(-1)!.text === "the colour is Green")) && (await gone(".report-entry .approval")));

  const proposal = (title: string) => page.locator(".report-entry .proposal", { hasText: title });
  await proposal("Rename the rest").getByText("Dismiss").click();
  await proposal("Rename the rest").waitFor({ state: "detached" });
  await proposal("Remove the dead code").getByText("Start").click();
  const status = (id: number) => (store.getItem(finder, id) as { status: string }).status;
  check("proposed tasks are started and dismissed from the report", (await until(() => status(proposals[0]!) === "started")) && status(proposals[1]!) === "dismissed", proposals.map(status));
  await entry("Night failure").locator("button", { hasText: "Retry" }).click();
  check("a failed turn is tried again from the report", await until(() => store.listMessages(broken).at(-1)!.text.includes("short answer")), store.listMessages(broken).at(-1));

  const starts = new Set<string | null>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/report") starts.add(url.searchParams.get("since"));
  });
  await page.locator("#report-start").focus();
  // With the slashes, since WebKit does not go on to the next part of a date by itself.
  await page.keyboard.type("11/20/2025", { delay: 60 });
  const typed = await page.locator("#report-start").inputValue();
  check("a start time can be typed", typed.startsWith("2025-11-20"), typed);
  await has(".report-entry", "Session 0");
  const all = await run(() => document.querySelectorAll(".report-entry").length);
  check("an earlier start brings in the older sessions", all > 25, all);
  check("and the report is read from that start, not from what the field held on the way", [...starts].every((since) => Number(since) >= new Date(2025, 10, 20).getTime()), [...starts]);
  // Set by the script, so that no event but Enter tells the page of it.
  await run(() => (document.querySelector<HTMLInputElement>("#report-start")!.value = "2025-10-01T08:00"));
  await page.locator("#report-start").press("Enter");
  check("Enter reads the report from the start in the field", await until(() => starts.has(String(new Date(2025, 9, 1, 8).getTime()))), [...starts]);
  await page.locator("#report-away").click();
  await page.waitForFunction(() => document.querySelectorAll(".report-entry").length < 10);
  await entry("Night lead").locator(".report-fold summary").click();
  const partSays = await entry("Night lead").locator(".report-sub").innerText();
  check("what a sub-session replied since its recap shows beside it", partSays.includes("The export works.") && partSays.includes("An empty file loses the data."), partSays);
  await entry("Night lead").locator(".report-sub .report-row", { hasText: "Night part" }).click();
  check("a click on a sub-session opens it and closes the report", (await has("#session-title", "Night part")) && (await has("#transcript", "The part is built.")) && (await gone("#report-view")));

  await open("Big");
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, -4000);
  await page.waitForTimeout(500);
  // Counted from the end, since the room kept above for older messages shrinks once they are drawn.
  const fromEnd = () => run(() => document.querySelector("#scroll")!.scrollHeight - document.querySelector("#scroll")!.scrollTop);
  const before = await fromEnd();
  await page.keyboard.press("Meta+j");
  const opened = await has("#report-title", "Morning report");
  await page.keyboard.press("Escape");
  check("the keys open and close it, and the session is as it was", opened && (await gone("#report-view")) && Math.abs((await fromEnd()) - before) < 2 && !(await run(() => document.querySelector<HTMLElement>("#main")!.inert)), [opened, before, await fromEnd()]);

  await comeBack(10);
  await page.waitForTimeout(700);
  check("who sent a message from another window meanwhile was not away", await gone(banner));
}

/** A command-line sign-in that has run out: one notice for all sessions, the button, and what the sessions hear. */
async function signin({ page, base, home, store, idOf, check, has, gone, run, open, say, reload }: Kit): Promise<void> {
  const banner = "#sign-in-banner";
  const aws = (state: "expired" | "works") => writeFileSync(join(home, "aws"), state);
  const calls = (command: string) => readFileSync(join(home, "aws.log"), "utf8").split("\n").filter((line) => line === command).length;
  const notes = (title: string) => store.listMessages(idOf(title)).filter(({ role }) => role === "note").map(({ text }) => text);
  const heard = (title: string, words: string) => until(() => notes(title).some((text) => text.includes(words)));
  const shown = () => run(() => [...document.querySelectorAll("#sign-in-banner > .notice")].map((node) => node.textContent));
  const again = page.locator(banner).getByText("Sign in again");

  await has("#transcript", "end-of-Medium");
  check("nothing shows while no command failed", await gone(banner));
  aws("expired");
  await open("Small");
  await say("needs aws");
  check("a command that fails for want of the sign-in raises the notice", (await has(banner, "Your AWS sign-in has run out.")) && (await has(`${banner} code`, "aws login")), await shown());
  check("and its agent is told not to ask", await heard("Small", "do not ask them to"), notes("Small"));
  await gone(".working");
  await open("Big");
  await say("needs aws");
  check("a second session that runs into it is told too, and adds no notice", (await heard("Big", "do not ask them to")) && (await shown()).length === 1, await shown());
  await gone(".working");
  await reload();
  check("the notice is there after a reload, above whichever session is open", await has(banner, "KerfL noticed at "));

  await page.keyboard.press("Meta+j");
  check("the morning report lists it", (await has("#report-list h2", "A sign-in ran out")) && (await has("#report-list .notice", "Your AWS sign-in has run out.")));
  await page.keyboard.press("Escape");

  await open("Medium");
  await page.click("#shell-toggle");
  await has("#panel .xterm");
  const shellSays = (words: string) => until(() => run((words: string) => document.querySelector("#panel .xterm-rows")?.textContent?.includes(words) ?? false, words));
  await shellSays("$");
  await page.keyboard.type("sleep 60\n");
  await page.waitForTimeout(500);
  await again.click();
  check("nothing is typed while a command runs in that shell, and the user is told why", (await has(".msg.system", "Something still runs in this session's shell")) && calls("login") === 0);
  await page.click("#panel .xterm");
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(500);

  await open("Small");
  await again.click();
  check("the button types the command into the open session's shell and shows it", (await shellSays("aws login")) && (await shellSays("Sign in in your browser.")) && calls("login") === 1);
  await page.waitForTimeout(3500);
  check("the notice stays until the user has signed in", (await shown()).length === 1);
  aws("works");
  check("signed in, the notice goes within seconds", await gone(banner));
  check("and the sessions that waited go on by themselves", (await has(".msg.assistant", "The upload is done.")) && (await heard("Big", "the AWS sign-in works again")), notes("Big"));
  check("nobody else hears of it, and the command was typed once", notes("Medium").length === 0 && calls("login") === 1);

  aws("expired");
  await fetch(`${base}/api/sessions/${idOf("Medium")}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "needs aws", attachments: [] }) });
  check("when it runs out again the notice is back", await has(banner, "Your AWS sign-in has run out."));

  await gone(".working");
  await fetch(`${base}/api/sessions/${idOf("Small")}`, { method: "DELETE", headers: { "content-type": "application/json" } });
  check("with no session open the notice says to open one, and shows the command", (await has(banner, "Open a session")) && (await has(`${banner} code`, "aws login")), await shown());
  // A stand-in, since the browser's own would put it on the Mac's clipboard, over what the user has there.
  await run(() => void (navigator.clipboard.writeText = async (text) => void (document.body.dataset.copied = text)));
  await page.locator(banner).getByText("Copy command").click();
  const said = await has(`${banner} button`, "Copied");
  check("its button then copies the command and says so, and types nothing", said && (await run(() => document.body.dataset.copied)) === "aws login" && calls("login") === 1, await shown());
  await open("Big");
  check("with a session open again it types", await has(`${banner} button`, "Sign in again"), await shown());

  await page.locator(banner).locator(".icon-button").click();
  const closed = await gone(banner);
  await reload();
  await has("#transcript .msg");
  await page.waitForTimeout(500);
  check("closed, it stays closed", closed && (await gone(banner)));
  await page.keyboard.press("Meta+j");
  check("and is still in the morning report, whose button leads to the shell", await has("#report-list .notice", "Your AWS sign-in has run out."));
  await page.locator("#report-list .notice").getByText("Sign in again").click();
  check("which closes the report", (await gone("#report-view")) && (await until(() => calls("login") === 2)));
  aws("works");
}

/** A macOS permission that KerfL Screen is missing: on the list of the session that ran into it, with the button that repairs it. */
async function permission({ page, home, store, idOf, check, has, gone, run, open, say, reload }: Kit): Promise<void> {
  const row = "#turn-footer .todo-group.for-user .needs_user";
  const title = "Let KerfL take screenshots of your apps";
  const answers = (state: "granted" | "refused" | "unknown") => writeFileSync(join(home, "screen-recording"), state);
  const calls = () => (existsSync(join(home, "privacy.log")) ? readFileSync(join(home, "privacy.log"), "utf8").trim().split("\n") : []).filter((line) => !line.startsWith("tccutil list"));
  const shown = () => run((row: string) => [...document.querySelectorAll(row)].map((node) => node.textContent), row);
  const buttons = () => run((row: string) => [...document.querySelectorAll(`${row} .choices button`)].map((button) => button.textContent), row);
  const button = (label: string) => page.locator(`${row} .choices button`, { hasText: label });
  const stale = () => writeFileSync(join(home, "screen-record"), "");
  const list = "“Screen & System Audio Recording” in System Settings";

  await has("#transcript", "end-of-Medium");
  await open("Small");
  await say("use apps");
  await has(".approval", "Why: Copy the recipe into a note.");
  await page.locator(".approval button", { hasText: "Allow for this session" }).click();
  await gone(".working");
  await say("look at the recipe");
  check("with the permission a screenshot works, and nothing is asked of the user", (await has(".msg.assistant", "The recipe is for bread.")) && (await shown()).length === 0 && calls().length === 0, await shown());
  await gone(".working");

  answers("unknown");
  stale();
  await say("look at the recipe");
  check("a permission that macOS gave to an older build stands on the session's list, opened, and says why", (await has(row, title)) && (await has(`${row} .detail`, "macOS gave it to an older build and refuses this one. Switching it off and on does not help.")), await shown());
  check("with one button, and KerfL has touched nothing yet", (await buttons()).join() === "Repair" && calls().length === 0, [await buttons(), calls()]);
  check("the agent is told that the user was shown it, and to name no row", (await has(".msg.assistant", "KerfL has already shown the user why")) && (await has(".msg.assistant", "KerfL Screen may not be in the list there yet")));
  await gone(".working");
  check("the sidebar marks the session", (await page.locator(".session-item", { hasText: "Small" }).first().locator(".dot.amber").getAttribute("title")) === `Needs you: ${title}`);
  store.setTodos(idOf("Small"), [{ text: "Copy the recipe", status: "pending" }]);
  await reload();
  check("it is there after a reload, above what the agent has on its list", (await has(row, title)) && (await has("#turn-footer .todos", "Copy the recipe")) && (await has("#turn-footer .count", "1 needs you · 1 to do")));
  await open("Big");
  check("a session that did not run into it does not show it", (await shown()).length === 0, await shown());

  await page.keyboard.press("Meta+j");
  check("the morning report has it too, with its button", (await has("#report-list h2", "KerfL is missing a macOS permission")) && (await has("#report-list .choices button", "Repair")));
  await page.keyboard.press("Escape");

  await open("Small");
  await button("Repair").click();
  const settings = "open x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture";
  check("the click has KerfL remove its own old entry, macOS add a new one and the list open", await until(() => calls().join("|") === `tccutil reset ScreenCapture app.kerfl.screen|macOS lists it for screen|${settings}`), calls());
  check("and the words say what to switch on, and where", (await has(`${row} .detail`, `KerfL Screen is in the list ${list}, switched off. Switch it on there.`)) && (await buttons()).join() === "Open System Settings,Try again", await shown());
  answers("refused");
  await button("Open System Settings").click();
  check("the list can be opened again", await until(() => calls().filter((line) => line === settings).length === 2), calls());
  await page.waitForTimeout(3500);
  check("it stays until the switch is on", (await shown()).length === 1);
  answers("granted");
  check("switched on, it goes within seconds", await gone(row));
  check("and the session goes on by itself, with a screenshot", await until(() => store.listMessages(idOf("Small")).at(-1)?.text === "The recipe is for bread."), store.listMessages(idOf("Small")).at(-1)?.text);
  check("the agent's own list is still there", await has("#turn-footer .todos", "Copy the recipe"));
  await gone(".working");

  rmSync(join(home, "screen-row"));
  answers("unknown");
  await say("look at the recipe");
  check("one that macOS has no row for says so, and promises none", (await has(`${row} .detail`, "macOS has not given KerfL Screen the permission Screen Recording yet.")) && !(await shown()).join().includes("switch on") && (await buttons()).join() === "Add to the list", await shown());
  await page.locator(`${row} .todo-line`).click();
  const folded = await gone(`${row} .choices`);
  await page.locator(`${row} .todo-line`).click();
  check("it can be folded and opened again", folded && (await has(`${row} .choices button`, "Add to the list")));
  await gone(".working");
  // The list changes before any click here: KerfL Screen has a row by now, switched off.
  writeFileSync(join(home, "screen-row"), "");
  await say("look at the recipe");
  check("the words and the button follow the list before the first click too", (await has(`${row} .detail`, "Screen Recording is switched off for KerfL Screen in macOS.")) && (await buttons()).join() === "Repair", [await shown(), await buttons()]);
  await gone(".working");
  rmSync(join(home, "screen-row"));
  // The user saw to it in System Settings already.
  answers("granted");
  await button("Repair").click();
  check("a click when macOS allows it by now asks for nothing more", (await gone(row)) && calls().filter((line) => line.startsWith("tccutil reset")).length === 1, calls());

  answers("unknown");
  await gone(".working");
  await say("look at the recipe");
  await has(row, title);
  await gone(".working");

  // macOS adds no row, whatever KerfL does: then the user has to, and the words may not name one.
  writeFileSync(join(home, "screen-unlisted"), "");
  const before = calls().length;
  await button("Add to the list").click();
  check("when macOS adds no row the words say so, and name what is on the screen instead", (await has(`${row} .detail`, `KerfL Screen is not in the list ${list}. macOS did not add it. Drag it there from the Finder window that KerfL opened`)) && !(await shown()).join().includes("Switch it on there"), await shown());
  const did = calls().slice(before);
  check("KerfL tried both ways, opened the list and then showed the app in Finder", did.slice(0, 3).join("|") === `macOS lists it for screen|macOS asks for screen|${settings}` && did.length === 4 && did[3]!.startsWith("open -R "), did);
  writeFileSync(join(home, "screen-row"), "");
  check("once the user dragged it in, the words change to the switch by themselves", await has(`${row} .detail`, `KerfL Screen is in the list ${list}, switched off. Switch it on there.`), await shown());
  rmSync(join(home, "screen-row"));
  check("and when it is taken out again they stop naming it", (await has(`${row} .detail`, `KerfL Screen is not in the list ${list}. Click Try again`)) && (await buttons()).join() === "Try again", await shown());
  rmSync(join(home, "screen-unlisted"));
  await button("Try again").click();
  check("a second try that adds the row says that it is there", await has(`${row} .detail`, "switched off. Switch it on there."), await shown());

  await page.click("#archive");
  check("archiving the session takes it away", await gone(row));
  await page.keyboard.press("Meta+j");
  check("from the morning report too, as nobody waits for it", (await has("#report-list h2, #report-list .empty")) && !(await run(() => document.querySelector("#report-list")!.textContent!.includes("macOS permission"))));
}

/** An account that runs other models through a gateway: chosen by hand only, named for what it runs, and without Auto. */
async function gateway({ page, home, store, check, has, gone, run, say, restart, reload, standIn }: Kit): Promise<void> {
  const options = (select: string) => run((select: string) => [...document.querySelectorAll<HTMLOptionElement>(`${select} option`)].filter((option) => !option.disabled).map((option) => option.textContent), select);
  const picked = (select: string) => run((select: string) => document.querySelector<HTMLSelectElement>(select)!.selectedOptions[0]?.textContent, select);
  const becomes = async (select: string, wanted: string) => (await until(async () => (await picked(select)) === wanted)) || (await picked(select));
  const pick = (select: string, label: string) => page.selectOption(select, { label });

  await page.click("#new-session");
  await has("#session-title", "New session");
  const start = [await becomes("#account-select", "a@example.com"), await becomes("#access-select", "Auto"), await becomes("#model-select", "Fable"), await gone("#session-model")];
  check("New starts on a login, with Auto and Claude's own names", start.every((fits) => fits === true), start);
  await pick("#account-select", "c@example.com");
  const pinned = await becomes("#account-select", "c@example.com");
  await until(async () => (await options("#model-select")).includes("made-up-haiku"));
  check("a login that pins one model keeps the others, and the top bar names only the pinned one", pinned === true && JSON.stringify(await options("#model-select")) === JSON.stringify(["Default model", "Fable", "Opus", "Sonnet", "made-up-haiku", "Other…"]) && (await picked("#model-select")) === "Fable" && (await gone("#session-model")), await options("#model-select"));
  await pick("#model-select", "made-up-haiku");
  await has("#session-model", "made-up-haiku");
  await pick("#model-select", "Fable");
  await gone("#session-model");
  await pick("#account-select", "Gateway");
  check("a session moved to the gateway shows the model that runs there", (await has("#session-model", `made-up/large · ${standIn.host}`)) && (await has("#model-button", "made-up/large")) && (await gone("#model-select")));
  check("and asks first in place of Auto, which it says", (await becomes("#access-select", "Ask first")) === true && (await has("#transcript", "Auto is not available on Gateway")));
  await page.click("#model-button");
  await page.locator(".model-menu:popover-open .model-row", { hasText: /^made-up\/small/ }).click();
  check("picking another model shows it in the top bar", await has("#session-model", `made-up/small · ${standIn.host}`));
  check("the access menu has no Auto to pick", !(await options("#access-select")).includes("Auto"));

  await page.click("#prompt");
  const modes: unknown[] = [];
  for (const wanted of ["edit", "plan", "ask"]) {
    const saved = page.waitForResponse((response: any) => response.request().method() === "PATCH");
    await page.keyboard.press("Shift+Tab");
    modes.push(((await (await saved).json()) as { access: string }).access === wanted);
  }
  check("Shift+Tab steps past Auto", modes.every((mode) => mode === true), modes);
  await say("ask me short");
  check("a step's card offers no Auto", (await has(".approval", "in Ask first mode")) && !(await run(() => document.querySelector("#approvals")!.textContent!.includes("Use Auto mode"))));
  await page.locator(".approval button", { hasText: "Allow" }).first().click();
  await has("#transcript", "the answer was allowed");
  await say("spend it all");
  check("no credit is said plainly, and is no usage limit", (await has(".msg.system.error", 'Gateway: No credit left at the gateway for this request (402). It says: "Insufficient credits."')) && (await gone("#usage-banner")) && (await picked("#account-select")) === "Gateway");

  await page.click("#account-chip");
  const card = page.locator(".account", { has: page.locator(".name", { hasText: /^Gateway$/ }) });
  const facts = await card.innerText();
  check("the account's card says how it differs", ["paid by use", `Goes through ${standIn.host}`, "Only you put sessions here", "No Auto", "finish lines: made-up/small"].every((fact) => facts.includes(fact)), facts);
  await page.keyboard.press("Escape");

  await page.click("#new-session", { modifiers: ["Shift"] });
  const starts = await picked("#new-account");
  const quiet = await gone("#new-account-note");
  await pick("#new-account", "Gateway");
  check("the dialog for a new session says where prompts go once the gateway is picked", starts === "a@example.com" && quiet && (await has("#new-account-note", `Prompts and files go through ${standIn.host}`)) && (await has("#new-account-note", "no Auto there")), starts);
  await page.locator("#new-form button[type=submit]").click();
  check("and the session starts there on one of its models, asking first", (await has("#session-model", "made-up/large")) && (await becomes("#access-select", "Ask first")) === true);

  const file = join(home, "config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const router = config.accounts.find(({ id }: { id: string }) => id === "g");
  const others = config.accounts.filter((account: object) => account !== router).map((account: object) => ({ ...account, failover: false }));
  const restartWith = async (accounts: object[]) => {
    writeFileSync(file, JSON.stringify({ ...config, accounts }));
    await restart();
    await reload();
  };
  const newest = () => store.listSessions().reduce((last, session) => (session.createdAt > last.createdAt ? session : last));
  await restartWith([router, ...others]);
  const known = store.listSessions().length;
  await page.click("#new-session");
  const made = await until(() => store.listSessions().length === known + 1);
  check("with every login out of the pool and the gateway first in the list, New still starts on a login", made && newest().accountId === "a" && (await becomes("#account-select", "a@example.com")) === true && (await gone("#session-model")), newest().accountId);
  await page.click("#new-session", { modifiers: ["Shift"] });
  check("and so does the dialog", (await becomes("#new-account", "a@example.com")) === true && (await gone("#new-account-note")), await picked("#new-account"));
  await page.click("#new-cancel");

  await restartWith([router]);
  await page.click("#new-session");
  const refused = (await has("#new-error", "Pick the account to start one.")) && (await picked("#new-account")) === "Pick an account" && (await gone("#new-account-note"));
  await page.locator("#new-form button[type=submit]").click();
  await page.waitForTimeout(300);
  check("with only the gateway left, New asks for the account and starts nothing", refused && (await has("#new-error", "Pick the account to start one.")) && store.listSessions().length === known + 1, await picked("#new-account"));
  await pick("#new-account", "Gateway");
  await page.locator("#new-form button[type=submit]").click();
  check("and starts there once it is picked", (await until(() => store.listSessions().length === known + 2)) && newest().accountId === "g" && (await has("#session-model", "made-up/large")));
}

/** The menu of a gateway's own models: finding one among hundreds, with the mouse and the keys, in a session and in the dialog for a new one. */
async function models({ page, base, store, check, has, gone, run, open, reload, standIn, picture }: Kit): Promise<void> {
  const MENU = ".model-menu:popover-open";
  const search = page.locator(`${MENU} .model-search`);
  const row = (id: string) => page.locator(`${MENU} .model-row`, { has: page.locator(".model-id", { hasText: new RegExp(`^${id.replace(/[/.()]/g, "\\$&")}$`) }) });
  const ids = (): Promise<string[]> => run((menu: string) => [...document.querySelectorAll(`${menu} .model-id`)].map((node) => node.textContent!), MENU);
  const active = () => run((menu: string) => document.querySelector(`${menu} .model-row.active .model-id`)?.textContent, MENU);
  const says = (text: string) => has(`${MENU} .model-says`, text);
  const inView = () =>
    run((menu: string) => {
      const [box, list, other] = [`${menu} .model-row.active`, `${menu} .model-list`, `${menu} .model-other`].map((selector) => document.querySelector(selector)!.getBoundingClientRect());
      return box!.top >= list!.top && box!.bottom <= other!.top + 1;
    }, MENU);
  const isClosed = () => gone(MENU);
  const isOpen = () => run((menu: string) => document.querySelector(menu) !== null, MENU);
  const lists = () => standIn.asked.filter(({ path }) => path === "/api/v1/models").length;
  const session = () => store.listSessions().find(({ title }) => title.startsWith("Small"))!;
  const answerPrompt = (answer: string | null) => {
    const asked = Promise.withResolvers<string>();
    page.once("dialog", (dialog: any) => {
      asked.resolve(dialog.defaultValue());
      void (answer === null ? dialog.dismiss() : dialog.accept(answer));
    });
    return asked.promise;
  };

  await open("Small");
  const plain = () => run(() => [...document.querySelectorAll("#model-select option")].map((option) => option.textContent).join());
  check("a session on a login keeps its plain menu", (await plain()) === "Default model,Fable,Opus,Sonnet,Haiku,Other…" && (await gone("#model-button")) && lists() === 0, await plain());
  await page.selectOption("#account-select", { label: "Gateway" });
  await has("#model-button");
  check("the gateway is not asked for its models before a menu opens", lists() === 0);

  await page.click("#model-button");
  check("on a gateway the menu has a search box and says how many models there are", (await says("360 models take tools.")) && (await search.evaluate((box: Element) => box === document.activeElement)));
  const all = await ids();
  check("the account's own models stand on top, then all others by company, and Other… at the end", all.slice(0, 4).join() === "Default (made-up/large),made-up/large,made-up/small,acorn/base-1" && all.at(-1) === "Other…" && all.length === 362, [all.length, all.slice(0, 5), all.at(-1)]);
  check("models without tools and those that only work in batches are not offered", !all.some((id) => /no-tools|batch|painter/.test(id)));
  const facts = await row("acorn/pro-1.5").innerText();
  check("an entry has the id, the context size and both prices", facts.replace(/\s+/g, " ").trim() === "acorn/pro-1.5 400k $0.30 $2.40", facts);
  await picture("model-menu");
  const { headers } = standIn.asked[0]!;
  check("the gateway gets no key and nothing about the user", !("authorization" in headers) && !("x-api-key" in headers) && !("cookie" in headers) && !JSON.stringify(headers).includes("made-up"), headers);

  await page.keyboard.type("cedar PRO");
  check("typing narrows the list by id, in any letter case", (await says("9 of 360")) && (await ids()).slice(0, -1).every((id) => id.startsWith("cedar/pro-")), await ids());
  await picture("model-menu-narrowed");
  await search.fill("free up");
  check("and by name, in any order of the words", (await ids()).join() === "made-up/large:free,Other…" && (await row("made-up/large:free").innerText()).includes("free"), await ids());
  await search.fill("short");
  check("a model that holds less than the account counts on says so", (await row("made-up/short").innerText()).includes("Holds less than the 200k this account counts on"), await row("made-up/short").innerText());
  await picture("model-menu-short-context");
  await search.fill("auto router");
  check("a router's price, which depends on the model it picks, is left open", (await row("router/auto").innerText()).replace(/\s+/g, " ").trim() === "router/auto 2.0M – –", await row("router/auto").innerText());
  await search.fill("nothing like it");
  check("when nothing fits it says so and Other… stays", (await has(`${MENU} .model-none`, "No model matches.")) && (await ids()).join() === "Other…");

  await search.fill("birch");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const second = await active();
  await page.keyboard.press("ArrowUp");
  check("the arrows go through what is left", second === "birch/base-2" && (await active()) === "birch/base-1.5", [second, await active()]);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  check("and round from the first to the last", (await active()) === "Other…", await active());
  await page.keyboard.press("PageUp");
  check("the entry the keys are on is in view", (await active()) !== "Other…" && (await inView()), await active());
  await search.fill("birch mini 2");
  await page.keyboard.press("Enter");
  check("Return picks it, and the session and the top bar have it", (await isClosed()) && (await has("#session-model", `birch/mini-2 · ${standIn.host}`)) && session().model === "birch/mini-2", session().model);
  check("the focus is back on the button", await run(() => document.activeElement?.id === "model-button"));
  await page.keyboard.press("Enter");
  await says("360 models take tools.");
  check("the session's model now stands on top too, once, and is the one marked", (await ids()).slice(0, 5).join() === "Default (made-up/large),made-up/large,made-up/small,birch/mini-2,acorn/base-1" && (await ids()).filter((id) => id === "birch/mini-2").length === 1 && (await active()) === "birch/mini-2", (await ids()).slice(0, 5));
  await search.fill("acorn");
  const first = await active();
  await search.fill("");
  check("with the search box emptied, Return would leave the model as it is", first === "acorn/base-1" && (await active()) === "birch/mini-2", [first, await active()]);
  await page.keyboard.press("Escape");
  check("Escape closes the menu and picks nothing", (await isClosed()) && session().model === "birch/mini-2");
  await page.click("#model-button");
  await page.mouse.click(600, 300);
  check("so does a click beside it", (await isClosed()) && session().model === "birch/mini-2");
  await page.click("#model-button");
  const shown = await isOpen();
  await page.click("#model-button");
  check("and one on the menu's own button, which opens it again the next time", shown && (await isClosed()) && (await page.click("#model-button"), await isOpen()));
  await page.keyboard.press("Escape");
  await isClosed();
  check("the list is asked for once, not at every opening", lists() === 1, lists());

  await page.click("#model-button");
  await search.fill("someone/new-model");
  const proposed = answerPrompt("someone/newer-model");
  await page.keyboard.press("Enter");
  check("Other… takes any name, and starts from what was typed", (await proposed) === "someone/new-model" && (await has("#session-model", "someone/newer-model")) && session().model === "someone/newer-model", session().model);
  await page.click("#model-button");
  check("a name the gateway does not list is marked as such", (await row("someone/newer-model").innerText()).includes("Not among the models"), await row("someone/newer-model").innerText());
  await row("Default (made-up/large)").click();
  check("Default is still there to pick", (await has("#model-button", "Default (made-up/large)")) && (await until(() => session().model === null)), session().model);

  await page.click("#model-button");
  await page.keyboard.press("Tab");
  const reached = await run(() => document.activeElement?.textContent);
  await page.keyboard.press("Enter");
  check("Tab reaches Read again, which asks the gateway anew and leaves the keys in the search box", reached === "Read again" && (await until(() => lists() === 2)) && (await says("360 models take tools. Read at")) && (await search.evaluate((box: Element) => box === document.activeElement)), [reached, lists()]);
  standIn.refuses = 503;
  await page.locator(`${MENU} .model-foot button`).click();
  check("when that fails the list stays, and the menu says why there is no newer one", (await says("a newer one could not be had: it answered with an error (503)")) && (await ids()).length === 362);
  await page.keyboard.press("Meta+Shift+]");
  check("opening another session closes the menu", await isClosed());
  await open("Small");
  await page.click("#model-button");
  const openBefore = await isOpen();
  await fetch(`${base}/api/sessions/${session().id}/switch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ vendor: "claude", accountId: "a" }) });
  check("so does moving the session to a login from elsewhere, which brings the plain menu back", openBefore && (await isClosed()) && (await has("#model-select")) && (await gone("#model-button")), openBefore);

  await reload();
  await page.click("#new-session", { modifiers: ["Shift"] });
  check("the dialog for a new session offers no models for a login", await gone("#new-model"));
  await page.selectOption("#new-account", { label: "Gateway" });
  check("and those of the gateway once it is picked, set to the one it would start on", await has("#new-model", "made-up/large"));
  await page.click("#new-model");
  await says("360 models take tools");
  await search.fill("dogwood pro 3");
  check("the menu there works over the dialog", (await active()) === "dogwood/pro-3" && (await run((menu: string) => document.elementFromPoint(...(({ x, y, width, height }) => [x + width / 2, y + height / 2] as const)(document.querySelector(`${menu} .model-row.active`)!.getBoundingClientRect()))?.closest(".model-row.active") != null, MENU)));
  await picture("model-menu-new-session");
  await page.keyboard.press("Escape");
  check("Escape closes the menu and leaves the dialog open", (await isClosed()) && (await has("#new-dialog h2", "New session")));
  const button = await page.locator("#new-model").boundingBox();
  // The open menu covers the label's words, but not the strip between them and the button.
  for (const [what, y] of [["the button", button.y + button.height / 2], ["its label", button.y - 3]] as const) {
    const click = () => page.mouse.click(button.x + 20, y);
    await click();
    const shown = await isOpen();
    await click();
    check(`a click on ${what} opens the menu there and another closes it`, shown && (await isClosed()) && (await has("#new-dialog h2", "New session")), shown);
    if (await isOpen()) await page.keyboard.press("Escape");
  }
  await page.click("#new-model");
  await search.fill("dogwood pro 3");
  await row("dogwood/pro-3").click();
  check("the dialog shows the model picked", (await isClosed()) && (await has("#new-model", "dogwood/pro-3")));
  const count = store.listSessions().length;
  await page.locator("#new-form button[type=submit]").click();
  const newest = () => store.listSessions().reduce((last, session) => (session.createdAt > last.createdAt ? session : last));
  check("and the session starts on it", (await until(() => store.listSessions().length === count + 1)) && newest().model === "dogwood/pro-3" && newest().accountId === "g" && (await has("#session-model", "dogwood/pro-3")), newest().model);
  await page.click("#new-session", { modifiers: ["Shift"] });
  check("the next one is not set to the last pick", await has("#new-model", "made-up/large"));
  await page.click("#new-cancel");
}

/** A gateway that gives no list of its models: the menu is as it was without one, and says why. */
async function unlisted({ page, store, check, has, gone, run, open, standIn, picture }: Kit): Promise<void> {
  const MENU = ".model-menu:popover-open";
  const ids = (): Promise<string[]> => run((menu: string) => [...document.querySelectorAll(`${menu} .model-id`)].map((node) => node.textContent!), MENU);
  standIn.refuses = 401;
  await open("Small");
  await page.selectOption("#account-select", { label: "Gateway" });
  await page.click("#model-button");
  check("without a list the menu says why", await has(`${MENU} .model-says`, `The models of ${standIn.host} could not be listed: it wants a key for its list, and KerfL sends none (401).`));
  check("and has what the account maps, its default and Other…", (await ids()).join() === "Default (made-up/large),made-up/large,made-up/small,Other…", await ids());
  await picture("model-menu-no-list");
  await page.locator(`${MENU} .model-row`, { hasText: /^made-up\/small/ }).click();
  check("which can be picked as before", (await gone(MENU)) && (await has("#session-model", "made-up/small")) && store.listSessions().find(({ title }) => title.startsWith("Small"))!.model === "haiku");
  await page.click("#model-button");
  await until(() => standIn.asked.length === 2);
  check("the next opening asks the gateway once more", standIn.asked.length === 2, standIn.asked.length);
  standIn.refuses = null;
  await page.locator(`${MENU} .model-search`).fill("cedar pro 2");
  const before = await ids();
  await page.locator(`${MENU} .model-foot button`, { hasText: "Try again" }).click();
  check("and Try again brings the list once it can be had, with what was typed meanwhile ready to pick", (await has(`${MENU} .model-says`, "2 of 360 models that take tools.")) && before.join() === "Other…" && (await has(`${MENU} .model-row.active .model-id`, "cedar/pro-2")), [before, await ids()]);
}

/** Twenty seconds of silence as a WAV file, which both browsers play. */
function silence(): Uint8Array {
  const rate = 8000;
  const samples = 20 * rate;
  const file = Buffer.alloc(44 + samples, 128);
  file.write("RIFF", 0);
  file.writeUInt32LE(36 + samples, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate, 28);
  file.writeUInt16LE(1, 32);
  file.writeUInt16LE(8, 34);
  file.write("data", 36);
  file.writeUInt32LE(samples, 40);
  return file;
}

/** What needs the user on a to-do list: opening an item, all it carries, the way to where it was asked, and the ways to it from outside the session. */
async function asks(kit: Kit): Promise<void> {
  const { page, base, home, store, idOf, check, has, gone, run, open, say, reload, restart } = kit;
  const update = (items: object[], title = "Small") => callTool(kit, title, "update_todos", { items });
  const line = (text: string) => page.locator(".todo-card.tasks .todo-line", { hasText: text });
  const isOpen = async (text: string) => (await line(text).getAttribute("aria-expanded")) === "true";
  const about = page.locator(".todo-about");
  /** The message marked as the place where an item was asked, and whether its start is on screen. */
  const marked = () =>
    run(() => {
      const node = document.querySelector<HTMLElement>("#transcript > .asked-here");
      const view = document.querySelector("#scroll")!.getBoundingClientRect();
      const top = node?.getBoundingClientRect().top ?? 0;
      return node && { seq: Number(node.dataset.seq), inView: top >= view.top && top < view.bottom };
    });
  const showsAsked = async (seq: number) => {
    await page.locator(".todo-about .asked").first().click();
    const place = await marked();
    return place?.seq === seq && place.inView ? true : place;
  };

  const old = store.listMessages(idOf("Medium")).filter(({ role }) => role === "assistant")[20]!;
  keepTodos(kit, "Medium", [{ text: "Look it over", status: "needs_user", since: old.createdAt - 1 }, { text: "Build it", status: "pending", since: Date.now() }]);
  await reload();
  await open("Medium");
  const heights = await run(() => [...document.querySelectorAll(".todos > li")].map((row) => row.getBoundingClientRect().height));
  check("closed, an item for the user is no higher than any other", heights.length === 2 && heights[0] === heights[1] && (await about.count()) === 0, heights);
  await line("Look it over").click();
  check("an item from before with nothing but its line opens too, and says so", (await isOpen("Look it over")) && (await has(".todo-about", "Its agent wrote no more than this line.")));
  check("and leads to where it was asked, far up in the conversation", (await showsAsked(old.seq)) === true, [await marked(), old.seq]);
  check("the mark goes away by itself", await until(async () => (await marked()) === null));
  await line("Look it over").click();
  check("a second click closes it", await gone(".todo-about"));

  const file = (name: string) => join(home, name);
  writeFileSync(file("voice.wav"), silence());
  writeFileSync(file("cover.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  writeFileSync(file("notes.md"), "# What changed\n\nThe cover is green now.");
  writeFileSync(file("draft.mp4"), "made up");
  writeFileSync(file("other.png"), "made up");
  const item = {
    text: "Pick the cover",
    status: "needs_user",
    detail: "Listen to the voice and pick a cover.\nI recommend <b>green</b>. After that I print it.",
    links: [{ label: "The <i>shop</i>", url: "https://shop.example/covers" }, { label: "The order", url: "https://shop.example/order" }],
    files: ["voice.wav", "cover.png", "notes.md"].map(file),
    answers: ["The green one, short title", "The blue one", "Neither"],
  };
  const served = async (name: string) => (await fetch(`${base}/api/sessions/${idOf("Small")}/files${file(name)}`)).status;
  await open("Small");
  const refused = await update([{ text: "Look at the new version", status: "needs_user" }]);
  check("an item that says nothing is refused and the agent hears what to add", refused.includes("does not say what they need for it. Add detail") && (await gone(".todo-card.tasks")), refused);
  await say("slowly now, a short one");
  await has(".msg.user", "slowly now, a short one");
  const asked = store.lastSeq(idOf("Small"));
  await update([item, { text: "Print it", status: "in_progress" }]);
  await has(".msg.assistant", "A short answer.");
  await gone(".working");
  check("only a listed file is served", (await served("voice.wav")) === 200 && (await served("other.png")) === 404);

  await line("Pick the cover").focus();
  await page.keyboard.press("Enter");
  check("the keyboard opens an item and stays on it", (await isOpen("Pick the cover")) && (await run(() => document.activeElement?.matches(".todo-line") ?? false)));
  check("what an agent wrote shows as text, never as markup", (await about.locator(".detail").textContent()) === item.detail && (await about.locator(".todo-link .words").first().textContent()) === "The <i>shop</i>" && (await about.locator("b, i").count()) === 0);
  check("its picture shows", await until(() => run(() => (document.querySelector<HTMLImageElement>(".todo-about img")?.naturalWidth ?? 0) > 0)));
  const plays = () => run(() => {
    const player = document.querySelector<HTMLAudioElement & { kept?: boolean }>(".todo-about audio")!;
    return Boolean(player.kept) && !player.paused && player.currentTime > 0;
  });
  await run(async () => {
    const player = document.querySelector<HTMLAudioElement & { kept?: boolean }>(".todo-about audio")!;
    Object.assign(player, { kept: true, muted: true });
    await player.play();
  });
  check("its sound plays", await until(plays));
  await update([{ text: "Pick the paper", status: "needs_user", detail: "Matt or glossy?" }, item, { text: "Print it", status: "done" }]);
  check("and plays on while the agent changes the list around it", (await has(".todo-line", "Pick the paper")) && (await plays()) && (await isOpen("Pick the cover")));
  await run(() => document.querySelector<HTMLAudioElement>(".todo-about audio")!.pause());
  await about.locator(".sent-file-head", { hasText: "notes.md" }).click();
  check("its document opens in the side panel", await has("#panel .file-body", "The cover is green now."));

  const links = await run(() => {
    const clicked: string[] = [];
    addEventListener("click", (event) => (event.preventDefault(), clicked.push((event.target as Element).closest("a")!.href)), { capture: true, once: true });
    const [link] = document.querySelectorAll<HTMLAnchorElement>(".todo-about .todo-link");
    link!.click();
    return { clicked, target: link!.target, rel: link!.rel, words: link!.textContent };
  });
  check("a link opens its page in the browser and names the site", links.clicked[0] === item.links[0]!.url && links.target === "_blank" && links.rel === "noreferrer" && links.words === "The <i>shop</i> shop.example", links);
  check("the reply that asked is where it leads", (await showsAsked(asked + 1)) === true, [await marked(), asked + 1]);

  await update([{ ...item, detail: "I now recommend blue. After that I print it." }]);
  await has(".todo-about .detail", "I now recommend blue.");
  await say("ask me");
  await has(".approval", "touch approved.txt");
  await about.locator("button", { hasText: "The green one, short title" }).click();
  check("a ready answer is sent as the user's message, word for word", await until(() => store.listMessages(idOf("Small")).some(({ role, text }) => role === "user" && text === "The green one, short title")));
  check("it answers no card", (await page.locator(".approval").count()) === 1);
  check("and it is sent once", (await has(".todo-about .answered", "You answered “The green one, short title”.")) && (await about.locator(".choices").count()) === 0);
  await page.locator(".approval button", { hasText: /^Deny$/ }).click();
  await gone(".working");

  await update([{ ...item, detail: "Here is a draft of the back.", files: [file("draft.mp4")] }]);
  await open("Medium");
  rmSync(file("draft.mp4"));
  await restart();
  await reload();
  const dot = page.locator(".session-item", { hasText: "Small" }).first().locator(".dot.amber");
  await dot.click();
  await has("#session-title", "Small");
  check("the amber dot opens the session with the item open", (await until(() => isOpen("Pick the cover"))) && (await line("Pick the cover").evaluate((node: Element) => node.getBoundingClientRect().bottom < innerHeight && node.getBoundingClientRect().top > 0)));
  check("a file that is gone says so, and the explanation still shows", (await has(".todo-about .sent-file.gone", "draft.mp4 is no longer there.")) && (await has(".todo-about .detail", "Here is a draft of the back.")) && (await about.locator("video").count()) === 0);
  check("where it was asked is still known after a restart", (await showsAsked(asked + 1)) === true, [await marked(), asked + 1]);

  await open("Medium");
  await page.locator(".attention-row", { hasText: "Needs you: Pick the cover" }).click();
  check("so does its row among what needs attention", (await has("#session-title", "Small")) && (await until(() => isOpen("Pick the cover"))));
  await line("Pick the cover").click();
  await open("Medium");
  await page.keyboard.press("Meta+j");
  const inReport = page.locator("#report-list li.needs_user", { hasText: "Pick the cover" });
  await inReport.waitFor();
  check("the morning report has the explanation and the first link", (await inReport.innerText()).includes("Here is a draft of the back.") && (await inReport.locator("a").count()) === 1 && (await inReport.locator("a").getAttribute("href")) === item.links[0]!.url, await inReport.innerText());
  await inReport.locator(".todo-line").click();
  check("a click on its line there opens the session with the item open", (await has("#session-title", "Small")) && (await gone("#report-view")) && (await until(() => isOpen("Pick the cover"))));
  await update([{ text: "Print it", status: "done" }]);
  check("once it is off the list nothing of it is left, nor are its files served", (await gone(".todo-about")) && (await served("cover.png")) === 404);

  // As when the engine restarts at that moment. An error that nothing in the page takes care of fails the part's last check.
  const reads = ["**/api/state", "**/api/sessions/*/folder"];
  const cut = new Set<string>();
  for (const read of reads) {
    await page.route(read, (route: any) => {
      cut.add(read);
      return route.abort();
    });
  }
  await say("short last one");
  await until(() => cut.size === reads.length);
  await patch(kit, "Big", { title: "Big by then" });
  await page.waitForTimeout(400);
  for (const read of reads) await page.unroute(read);
  check("what the page reads by itself while the engine is out of reach it reads again once it can", cut.size === reads.length && (await has(".session-item", "Big by then")), [...cut]);
}

const PARTS = { talk, access, waits, refused, unsent, look, manage, early, ahead, news, tasks, asks, side, unread, summary, away, signin, permission, gateway, models, unlisted };

async function runPart(name: keyof typeof PARTS, browserName: BrowserName, browser: any, binary: string): Promise<{ passed: number; failed: number }> {
  const home = join(folder, `${browserName}-${name}`);
  let engine: Awaited<ReturnType<typeof startEngine>> | undefined;
  let context: any;
  const tally = { passed: 0, failed: 0 };
  let last = "none";
  const check: Kit["check"] = (what, ok, detail = "") => {
    last = what;
    tally[ok ? "passed" : "failed"]++;
    if (!ok) console.log(`FAIL ${browserName} ${name}: ${what}`, detail);
  };
  try {
    engine = await startEngine(binary, home);
    const { base } = engine;
    const store = new Store(join(home, "kerfl.sqlite"));
    context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const sessions = store.listSessions();
    const idOf = (title: string) => sessions.find((session) => session.title.startsWith(title))!.id;
    store.createSession({ title: "Codex one", cwd: join(seedDir, "repo"), vendor: "codex", accountId: "x", model: null, effort: null, access: "auto", parentId: null, createdAt: 1 });
    for (const title of ["Small", "Big"]) {
      const chapter = store.addItem(idOf(title), { kind: "chapter", title: `First of ${title}`, summary: null });
      store["db"].run("UPDATE session_items SET after_seq = 0 WHERE id = ?", [chapter.id]);
    }
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.goto(base);
    const waited = (script: unknown, argument: unknown) => page.waitForFunction(script, argument).then(() => true, () => false);
    const kit: Kit = {
      page,
      base,
      home,
      store,
      idOf,
      check,
      // What is `position: fixed`, as an open dialog or menu is, has no offsetParent on screen either, but it has boxes.
      has: (selector, text = "") =>
        waited(([selector, text]: [string, string]) => [...document.querySelectorAll<HTMLElement>(selector)].some((node) => node.textContent!.includes(text) && (node.offsetParent !== null || node.getClientRects().length > 0)), [selector, text]),
      gone: (selector) => waited((selector: string) => ![...document.querySelectorAll<HTMLElement>(selector)].some((node) => node.offsetParent !== null || node.getClientRects().length > 0), selector),
      run: (script, argument) => page.evaluate(script, argument),
      open: async (title) => {
        await page.locator(".session-item", { hasText: title }).first().click();
        await kit.has("#transcript", `end-of-${title}`);
      },
      say: async (text) => {
        await page.fill("#prompt", text);
        await page.keyboard.press("Enter");
      },
      atEnd: () =>
        page.evaluate(async () => {
          await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
          const scroller = document.querySelector("#scroll")!;
          return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 3;
        }),
      restart: async () => {
        engine = await engine!.restart();
      },
      standIn: engine.gateway,
      picture: async (picture) => {
        if (pictures) await page.screenshot({ path: join(pictures, `${picture}-${browserName}.png`) });
      },
      claudes: (from = 0) => {
        const log = join(home, "claude.log");
        return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(from) : [];
      },
      reload: async () => {
        const before = errors.length;
        await page.reload();
        errors.push(...errors.splice(before).filter((message) => !/Load failed|Failed to fetch/.test(message)));
      },
    };
    const tooLong = Promise.withResolvers<never>();
    const timer = setTimeout(() => tooLong.reject(`It hung. The last check it came to is "${last}".`), PART_MS);
    await Promise.race([PARTS[name](kit), tooLong.promise]).finally(() => clearTimeout(timer));
    check("no errors on the page", errors.length === 0, errors);
  } catch (error) {
    check("runs to its end", false, error);
  } finally {
    // It cannot be closed when the browser is gone or the page hangs, and the engine has to stop all the same.
    await Promise.race([context?.close().catch(() => {}), Bun.sleep(5000)]);
    await engine?.stop();
  }
  return tally;
}

/** Does `work` for each of `items`, for at most `most` of them at the same time. */
async function fewAtOnce<T, R>(items: T[], most: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const left = [...items];
  const done: R[] = [];
  const goOn = async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) done.push(await work(item));
  };
  await Promise.all(Array.from({ length: most }, goOn));
  return done;
}

const browsers = option("browser", "webkit,chromium").split(",") as BrowserName[];
const parts = option("part", Object.keys(PARTS).join(",")).split(",") as (keyof typeof PARTS)[];
let failed = 0;
seed();
const binary = await buildEngine(root, folder);
await Promise.all(
  browsers.map(async (name) => {
    const browser = await launch(name);
    try {
      const tallies = await fewAtOnce(parts, AT_ONCE, (part) => runPart(part, name, browser, binary));
      const sum = (key: "passed" | "failed") => tallies.reduce((total, tally) => total + tally[key], 0);
      failed += sum("failed");
      console.log(`${name}: ${sum("passed")} passed, ${sum("failed")} failed`);
    } finally {
      await Promise.race([browser.close(), Bun.sleep(5000)]);
    }
  }),
);
process.exit(failed ? 1 : 0);
