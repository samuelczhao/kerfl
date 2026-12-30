/**
 * Compiles the part of KerfL Screen that turns an app's windows into text, with a small program around it that walks trees
 * made up here. It asks nothing of macOS, so no app is read and no permission is needed.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "kerfl-screen-tree-"));
const program = join(folder, "walk");
const onMac = process.platform === "darwin" && Bun.which("swiftc") !== null;

/** An element: its kind, its words, the names of the elements in it, and its place on the screen. */
type Made = { role: string; words?: string[]; inner?: string[]; box?: [number, number, number, number] };
type Walk = { elements: Record<string, Made>; windows: string[]; maxNodes?: number; maxChars?: number };

const WALK_SOURCE = `
import Foundation
struct Made: Decodable { let role: String; let words: [String]?; let inner: [String]?; let box: [Double]? }
struct Request: Decodable { let elements: [String: Made]; let windows: [String]; let maxNodes: Int?; let maxChars: Int? }
let request = try! JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
struct Named: TreeElement {
    let name: String
    var made: Made { request.elements[name]! }
    var role: String { made.role }
    var words: [String] { made.words ?? [] }
    var box: CGRect? { made.box.map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) } }
    var inner: [Named] { (made.inner ?? []).map { Named(name: $0) } }
}
let text = treeText(of: request.windows.map { Named(name: $0) }, in: Named(name: "app"), maxNodes: request.maxNodes ?? 4000, maxChars: request.maxChars ?? 40000)
let sentences = [[true, true], [true, false], [false, true], [false, false]].map { nothingToRead(screenIsLocked: $0[0], appStandsForItsWindows: $0[1]) }
let reply: [String: Any] = ["lines": text.lines, "ids": text.ids.mapValues { $0.name }, "truncated": text.truncated, "sentences": sentences]
FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: reply))
`;

function walk(request: Walk): { lines: string[]; ids: Record<string, string>; truncated: boolean; sentences: string[] } {
  const { exitCode, stdout, stderr } = Bun.spawnSync([program], { stdin: Buffer.from(JSON.stringify(request)), timeout: 20_000 });
  if (exitCode !== 0) throw new Error(`The walk ended with ${exitCode}: ${stderr}`);
  return JSON.parse(stdout.toString());
}

beforeAll(() => {
  if (!onMac) return;
  // Swift runs statements outside a function only in a file of this name.
  const main = join(folder, "main.swift");
  writeFileSync(main, WALK_SOURCE);
  const compiled = Bun.spawnSync(["swiftc", "-Onone", "-swift-version", "5", "-o", program, main, join(import.meta.dir, "../mac/screen-tree.swift")], { timeout: 100_000 });
  if (compiled.exitCode !== 0) throw new Error(compiled.stderr.toString());
}, 120_000);

afterAll(() => rmSync(folder, { recursive: true, force: true }));

test.if(onMac)("a window is read as indented lines, and an element with neither words nor a use gives its place to what is in it", () => {
  const { lines, ids, truncated } = walk({
    elements: {
      app: { role: "AXApplication", words: ["Example"], inner: ["window"] },
      window: { role: "AXWindow", words: ["Chats"], inner: ["group", "field"], box: [10, 20, 300, 200] },
      group: { role: "AXGroup", inner: ["hello", "button"] },
      hello: { role: "AXStaticText", words: ["hello\nthere", "a greeting"] },
      button: { role: "AXButton", box: [15.7, 30.2, 40, 20] },
      field: { role: "AXTextField" },
    },
    windows: ["window"],
  });
  expect(lines).toEqual(['[e1] Window "Chats" @10,20 300×200', '  [e2] StaticText "hello ⏎ there" "a greeting"', "  [e3] Button @15,30 40×20", "  [e4] TextField"]);
  expect(ids).toEqual({ e1: "window", e2: "hello", e3: "button", e4: "field" });
  expect(truncated).toBe(false);
});

test.if(onMac)("an app that macOS names as its own window and its own child is not walked into, so there is nothing to read", () => {
  const { lines, ids, truncated } = walk({
    elements: {
      app: { role: "AXApplication", words: ["Example"], inner: ["app", "menus"] },
      menus: { role: "AXMenuBar", words: ["Menus"] },
    },
    windows: ["app"],
  });
  expect({ lines, ids, truncated }).toEqual({ lines: [], ids: {}, truncated: false });
});

test.if(onMac)("a real window beside the app itself is read, also when the app stands again inside it", () => {
  const { lines, truncated } = walk({
    elements: {
      app: { role: "AXApplication", words: ["Example"], inner: ["app", "window"] },
      window: { role: "AXWindow", words: ["Chats"], inner: ["app", "hello"] },
      hello: { role: "AXStaticText", words: ["hello"] },
    },
    windows: ["app", "window"],
  });
  expect(lines).toEqual(['[e1] Window "Chats"', '  [e2] StaticText "hello"']);
  expect(truncated).toBe(false);
});

test.if(onMac)("the walk does not go back into an element it is inside, with a line of its own or without", () => {
  const { lines, truncated } = walk({
    elements: {
      app: { role: "AXApplication", words: ["Example"] },
      window: { role: "AXWindow", words: ["Chats"], inner: ["outer", "after"] },
      outer: { role: "AXGroup", inner: ["row"] },
      row: { role: "AXRow", words: ["Row"], inner: ["outer", "row", "window", "cell"] },
      cell: { role: "AXCell", words: ["Cell"] },
      after: { role: "AXButton", words: ["After"] },
    },
    windows: ["window"],
  });
  expect(lines).toEqual(['[e1] Window "Chats"', '  [e2] Row "Row"', '    [e3] Cell "Cell"', '  [e4] Button "After"']);
  expect(truncated).toBe(false);
});

test.if(onMac)("an element that stands in two places is read in both", () => {
  const { lines, ids } = walk({
    elements: {
      app: { role: "AXApplication" },
      window: { role: "AXWindow", inner: ["list", "chosen"] },
      list: { role: "AXList", words: ["All"], inner: ["row"] },
      chosen: { role: "AXList", words: ["Chosen"], inner: ["row"] },
      row: { role: "AXRow", words: ["Row"] },
    },
    windows: ["window"],
  });
  expect(lines).toEqual(["[e1] Window", '  [e2] List "All"', '    [e3] Row "Row"', '  [e4] List "Chosen"', '    [e5] Row "Row"']);
  expect(ids).toMatchObject({ e3: "row", e5: "row" });
});

test.if(onMac)("a read that reaches its limit of elements or of characters says that it was cut short", () => {
  const rows = Array.from({ length: 20 }, (_, index) => `row${index}`);
  const elements: Record<string, Made> = { app: { role: "AXApplication" }, window: { role: "AXWindow", inner: rows } };
  for (const row of rows) elements[row] = { role: "AXRow" };
  const all = walk({ elements, windows: ["window"] });
  expect([all.lines.length, all.truncated]).toEqual([21, false]);
  const fewer = walk({ elements, windows: ["window"], maxNodes: 5 });
  expect([fewer.lines.length, fewer.truncated]).toEqual([5, true]);
  const shorter = walk({ elements, windows: ["window"], maxChars: 30 });
  expect([shorter.lines.length, shorter.truncated]).toEqual([3, true]);
});

test.if(onMac)("a read that finds nothing says why in one sentence: the locked screen first, then the app in place of its windows", () => {
  const [lockedAsApp, locked, asApp, silent] = walk({ elements: { app: { role: "AXApplication" } }, windows: [] }).sentences;
  expect(lockedAsApp).toStartWith("The Mac's screen is locked, and macOS does not show what is in an app's windows until the user unlocks it");
  expect(lockedAsApp).toContain("read it again once the screen is unlocked");
  expect(locked).toBe(lockedAsApp!);
  expect(asApp).toStartWith("macOS names the app itself in place of its windows");
  expect(silent).toBe("The app shows nothing through accessibility. Use computer_screenshot instead.");
});
