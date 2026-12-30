import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTodos } from "../src/server/mcp.ts";
import { Store } from "../src/server/store.ts";
import { carriedOver, DETAIL_CHARS, forUserInWords, waitWords, webAddress } from "../src/server/todos.ts";
import type { TodoStep } from "../src/server/types.ts";

const DAY = 24 * 60 * 60 * 1000;

const folder = realpathSync(mkdtempSync(join(tmpdir(), "kerfl-todos-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
writeFileSync(join(folder, "cover.png"), "not really a picture");
writeFileSync(join(folder, "notes.md"), "# Notes");
mkdirSync(join(folder, ".hidden"));
writeFileSync(join(folder, ".hidden/secret.md"), "# Not for show");

const parse = (items: object[]) => parseTodos(items, folder);
/** What comes of one item that needs the user and carries `help`. */
const asking = (help: object) => parse([{ text: "Pick a cover", status: "needs_user", ...help }])[0]!;

function list() {
  const store = new Store(":memory:");
  const { id } = store.createSession({ title: "Recipes", cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "auto" });
  /** Keeps a list as KerfL did before it had more than three states and noted when they changed. */
  const keepOld = (items: object[], updatedAt: number) => store["db"].run("UPDATE sessions SET todos = ?, updated_at = ? WHERE id = ?", [JSON.stringify(items), updatedAt, id]);
  return { store, id, keepOld };
}

test("an agent can say that an item needs the user, waits or is for later", () => {
  const items = [
    { text: " Pick a colour ", status: "needs_user", detail: "Green or blue for the header." },
    { text: "Order the samples", status: "waiting", waits_for: "for the printer's price" },
    { text: "Delete the old branches", status: "later" },
  ];
  expect(parse(items)).toEqual([
    { text: "Pick a colour", status: "needs_user", detail: "Green or blue for the header." },
    { text: "Order the samples", status: "waiting", waitsFor: "for the printer's price" },
    { text: "Delete the old branches", status: "later" },
  ]);
});

test("the three states from before are taken as they were, and what only a waiting item has is dropped from others", () => {
  const items = ["pending", "in_progress", "done"].map((status) => ({ text: status, status }));
  expect(parse(items)).toEqual(items as TodoStep[]);
  expect(parse([{ text: "Build", status: "done", waits_for: "nothing", detail: "All of it.", links: [{ label: "Bad", url: "nowhere" }], files: ["gone.png"], answers: ["Yes"] }])).toEqual([{ text: "Build", status: "done" }]);
});

test("a waiting item that does not say what for is refused, and so is a state KerfL does not know", () => {
  expect(() => parse([{ text: "Order the samples", status: "waiting" }])).toThrow("“Order the samples” is waiting, so it needs waits_for");
  expect(() => parse([{ text: "Order the samples", status: "waiting", waits_for: " " }])).toThrow("waits_for");
  expect(() => parse([{ text: "Ship it", status: "finished" }])).toThrow("one of pending, in_progress, done, needs_user, waiting, later.");
});

test("an item that needs the user carries an explanation, links, files and ready answers, or any one of them", () => {
  const all = asking({
    detail: " Say which cover to print.\nI recommend the green one. ",
    links: [{ label: " The preview ", url: " https://shop.example/covers?page=2 " }, { url: "http://localhost:3000/a" }],
    files: ["cover.png", "./notes.md", join(folder, "notes.md")],
    answers: [" The green one ", "The blue one"],
  });
  expect(all).toEqual({
    text: "Pick a cover",
    status: "needs_user",
    detail: "Say which cover to print.\nI recommend the green one.",
    links: [{ label: "The preview", url: "https://shop.example/covers?page=2" }, { label: "localhost:3000", url: "http://localhost:3000/a" }],
    files: [
      { name: "cover.png", path: join(folder, "cover.png"), contentType: "image/png", size: 20 },
      { name: "notes.md", path: join(folder, "notes.md"), contentType: "text/markdown; charset=utf-8", size: 7 },
      { name: "notes.md", path: join(folder, "notes.md"), contentType: "text/markdown; charset=utf-8", size: 7 },
    ],
    answers: ["The green one", "The blue one"],
  });
  const one = { detail: "Say which.", links: [{ label: "The preview", url: "https://shop.example/" }], files: ["cover.png"], answers: ["Green"] };
  for (const [part, value] of Object.entries(one)) expect(Object.keys(asking({ [part]: value }))).toEqual(["text", "status", part]);
});

test("an item that needs the user and says nothing is refused, with what to add", () => {
  const says = "“Pick a cover” needs the user but does not say what they need for it. Add detail: what exactly to do or decide";
  for (const empty of [{}, { detail: "  " }, { links: [], files: [], answers: [] }, { files: [" "], answers: [""] }, { detail: 7, links: "https://a.example", files: "cover.png", answers: "Yes" }]) {
    expect(() => asking(empty)).toThrow(says);
  }
});

test("only web pages can be linked", () => {
  for (const url of ["javascript:alert(1)", "file:///etc/hosts", "data:text/html,hi", "vscode://file/x", "/covers", "shop.example", "", undefined]) {
    expect(() => asking({ detail: "Open it.", links: [{ label: "The page", url }] })).toThrow("“Pick a cover”: each link needs a url that starts with http:// or https://");
    expect(webAddress(url ?? "")).toBeNull();
  }
  expect(webAddress("https://good.example@bad.example/x")!.host).toBe("bad.example");
});

test("a file is refused as send_file refuses it, and the agent hears which one and why", () => {
  writeFileSync(join(folder, "server.key"), "made-up");
  for (const path of ["gone.png", ".hidden/secret.md", "server.key", folder]) {
    expect(() => asking({ detail: "Look.", files: ["cover.png", path] })).toThrow(`“Pick a cover”: KerfL cannot show ${path}, because it does not exist, is in a hidden folder or is not a kind of file KerfL can show.`);
  }
});

test("what an item carries has limits", () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => index);
  const { detail, links, files, answers } = asking({
    detail: "long ".repeat(400),
    links: many(9).map((index) => ({ label: `Page ${index} ${"x".repeat(200)}`, url: `https://a.example/${index}` })),
    files: many(9).map(() => "cover.png"),
    answers: many(9).map((index) => `Answer ${index} ${"x".repeat(200)}`),
  });
  expect(detail!.length).toBe(DETAIL_CHARS);
  expect([links!.length, files!.length, answers!.length]).toEqual([5, 5, 3]);
  expect([links![0]!.label.length, answers![0]!.length]).toEqual([80, 40]);
});

test("an item keeps the time its state last changed while its words and state stay the same", () => {
  const { store, id } = list();
  store.setTodos(id, [{ text: "Build", status: "in_progress" }, { text: "Pick a colour", status: "needs_user" }], 1 * DAY);
  store.setTodos(id, [{ text: "Pick a colour", status: "needs_user" }, { text: "Build", status: "done" }, { text: "Write the docs", status: "pending" }], 3 * DAY);
  expect(store.getTodos(id)).toEqual([
    { text: "Pick a colour", status: "needs_user", since: 1 * DAY, askedAfter: 0 },
    { text: "Build", status: "done", since: 3 * DAY },
    { text: "Write the docs", status: "pending", since: 3 * DAY },
  ]);
});

test("what an item waits for can be put in other words without starting its time again", () => {
  const { store, id } = list();
  store.setTodos(id, [{ text: "Order the samples", status: "waiting", waitsFor: "the price" }], DAY);
  expect(store.setTodos(id, [{ text: "Order the samples", status: "waiting", waitsFor: "the new price" }], 2 * DAY)).toEqual([
    { text: "Order the samples", status: "waiting", waitsFor: "the new price", since: DAY },
  ]);
});

test("a list from before KerfL noted times has stood since its session last did something, also after it is sent again", () => {
  const { store, id, keepOld } = list();
  keepOld([{ text: "Build", status: "in_progress" }, { text: "Test", status: "pending" }], 5 * DAY);
  expect(store.getTodos(id)).toEqual([
    { text: "Build", status: "in_progress", since: 5 * DAY },
    { text: "Test", status: "pending", since: 5 * DAY },
  ]);
  store.setTodos(id, [{ text: "Build", status: "done" }, { text: "Test", status: "pending" }], 9 * DAY);
  expect(store.getTodos(id).map(({ since }) => since)).toEqual([9 * DAY, 5 * DAY]);
});

test("what needs the user is found across sessions, and an item that only mentions the state is not", () => {
  const { store, id } = list();
  const { id: other } = store.createSession({ title: "Garden", cwd: "/tmp", vendor: "claude", accountId: "a", model: null, access: "auto" });
  store.setTodos(id, [{ text: "Pick a colour", status: "needs_user" }, { text: "Build", status: "pending" }], DAY);
  store.setTodos(other, [{ text: 'Rename "needs_user"', status: "pending" }], DAY);
  expect([...store.todosForUser()]).toEqual([[id, [{ text: "Pick a colour", status: "needs_user", since: DAY, askedAfter: 0 }]]]);
});

test("where an item was asked stays the same when the list is sent again and after a restart, until it is asked anew", () => {
  const path = join(folder, "kerfl.sqlite");
  const store = new Store(path);
  const { id } = store.createSession({ title: "Recipes", cwd: folder, vendor: "claude", accountId: "a", model: null, access: "auto" });
  const say = (text: string) => store.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "a", text });
  const ask: TodoStep = { text: "Pick a colour", status: "needs_user", detail: "Green or blue?" };
  const place = (kept = store) => kept.getTodos(id).find((item) => item.text === ask.text)?.askedAfter;
  say("I look at the colours.");
  store.setTodos(id, [{ ...ask, status: "pending", detail: undefined }]);
  expect(place()).toBeUndefined();
  say("Two are left.");
  store.setTodos(id, [ask]);
  expect(place()).toBe(2);
  say("Green or blue?");
  store.setTodos(id, [{ text: "Build", status: "in_progress" }, { ...ask, detail: "Green or blue? I recommend green.", answers: ["Green"] }]);
  expect(store.getTodos(id)[1]).toMatchObject({ askedAfter: 2, detail: "Green or blue? I recommend green.", answers: ["Green"] });
  expect(place(new Store(path))).toBe(2);
  store.setTodos(id, [{ text: ask.text, status: "done" }]);
  say("Green it is. And for the back?");
  store.setTodos(id, [ask]);
  expect(place()).toBe(4);
});

test("an item from before KerfL noted the place was asked after the last message there was then, also once it is sent again", () => {
  const { store, id, keepOld } = list();
  for (const at of [1, 2, 3]) store.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "a", text: `Day ${at}`, createdAt: at * DAY });
  keepOld([{ text: "Pick a colour", status: "needs_user", since: 2.5 * DAY }, { text: "Send the photo", status: "needs_user" }, { text: "Build", status: "pending" }], 9 * DAY);
  expect(store.getTodos(id).map((item) => item.askedAfter)).toEqual([2, 3, undefined]);
  store.appendMessage(id, { role: "assistant", vendor: "claude", accountId: "a", text: "Later", createdAt: 10 * DAY });
  store.setTodos(id, [{ text: "Pick a colour", status: "needs_user", detail: "Green or blue?" }], 11 * DAY);
  expect(store.getTodos(id)).toEqual([{ text: "Pick a colour", status: "needs_user", detail: "Green or blue?", since: 2.5 * DAY, askedAfter: 2 }]);
});

test("what a lead was told of is new to it again once the item carries something else, and two items with the same words are kept apart", () => {
  const { store, id } = list();
  const [front, back]: TodoStep[] = [{ text: "Pick a colour", status: "needs_user", detail: "For the front." }, { text: "Pick a colour", status: "needs_user", detail: "For the back." }];
  const untold = () => store.takeForLead(id).map((item) => [item.detail, Boolean(item.leadTold)]);
  store.setTodos(id, [front!, back!]);
  expect(untold()).toEqual([["For the front.", false], ["For the back.", false]]);
  store.setTodos(id, [back!, front!]);
  expect(untold()).toEqual([]);
  store.setTodos(id, [{ ...front!, answers: ["Green"] }]);
  store.setTodos(id, [{ ...front!, answers: ["Green"] }]);
  expect(untold()).toEqual([["For the front.", true]]);
  expect(untold()).toEqual([]);
});

test("another agent reads an item with all it carries, each part on a line of its own", () => {
  const file = { name: "cover.png", path: "/work/cover.png", contentType: "image/png", size: 20 };
  const item: TodoStep = { text: "Pick a cover", status: "needs_user", detail: "Say which one.\n\nI recommend green.", links: [{ label: "The preview", url: "https://a.example/" }], files: [file], answers: ["Green", "Blue"] };
  expect(forUserInWords([item, { text: "Send the photo", status: "needs_user" }])).toBe(
    "- Pick a cover\n  detail: Say which one. I recommend green.\n  link: The preview: https://a.example/\n  file: /work/cover.png\n  answers: “Green”, “Blue”\n- Send the photo",
  );
});

test("a new request clears a list with nothing open, apart from what is for later", () => {
  const done: TodoStep = { text: "Build", status: "done" };
  const later: TodoStep = { text: "Tidy up", status: "later" };
  expect(carriedOver([done, done])).toEqual([]);
  expect(carriedOver([done, later])).toEqual([later]);
  for (const status of ["pending", "in_progress", "needs_user", "waiting"] as const) {
    const items = [done, { text: "Open", status }, later];
    expect(carriedOver(items)).toEqual(items);
  }
});

test("what an item waits for reads well after the word waiting, however the agent put it", () => {
  const words = (waitsFor: string) => waitWords({ text: "Order", status: "waiting", waitsFor });
  expect(words("the printer's price")).toBe("for the printer's price");
  expect(words("for the printer's price")).toBe("for the printer's price");
  expect(words("until Tuesday 10:00")).toBe("until Tuesday 10:00");
  expect(words("waiting for the build")).toBe("for the build");
  expect(words("Waits on the design")).toBe("on the design");
  expect(words("format check")).toBe("for format check");
  expect(words("after the release")).toBe("after the release");
  expect(words("once the build is green")).toBe("once the build is green");
  expect(words("by Friday")).toBe("by Friday");
  expect(words("input from the printer")).toBe("for input from the printer");
});
