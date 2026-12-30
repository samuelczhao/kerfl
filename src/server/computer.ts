import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type AppKind, BrowserCheck } from "./browsers.ts";
import type { ApprovalAnswer, KerflAsk } from "./engine.ts";
import { type FileLookup, macFiles, type Origin, Origins, satisfies } from "./origins.ts";
import type { Permission } from "./permissions.ts";
import { type ProgramLookup, programOf } from "./programs.ts";
import type { Store } from "./store.ts";
import type { Access } from "./types.ts";

/** How far computer use may go in an app: look only, look and click, or look, click and type. */
export type AppTier = "read" | "click" | "full";

const TIER_RANK: Record<AppTier, number> = { read: 0, click: 1, full: 2 };

const TIER_WORDS: Record<AppTier, string> = {
  read: "view only: screenshots and reading",
  click: "view and click, no typing",
  full: "full control: view, click and type",
};

/** What KerfL says of an app it cannot place yet. */
const UNPLACED = "macOS did not say whether it is a web browser or a website saved as an app";

/** What the card says when it asks for programs without a bundle id. */
const PASSING_NOTE = "A program without a bundle id is allowed only until it quits, because KerfL could not tell it from another program later.";

/** What the card says when it asks for apps that no developer stands for as they are. */
const UNSIGNED_NOTE =
  "KerfL cannot tell what an app really is when no developer signed it, or when it is not as its developer signed it: anyone could have made it, an agent too. " +
  "So agents cannot type in it, and it is allowed only until it quits. If you made it yourself, sign it with your Apple developer certificate, and it counts like any other app.";

/** What an agent is told when it wants to type in such an app. */
const UNSIGNED_HELP =
  "KerfL lets no agent type in an app that is not as a developer signed it, because it cannot tell what that app really is. If the user made the app themselves, " +
  "tell them to sign it with their Apple developer certificate, in Xcode by picking their team under Signing & Capabilities; after that it counts like any other app.";

/** Browsers known by name. One that is missing here is recognised by the web links it opens; see `browsers.ts`. */
const BROWSERS = new Set([
  "com.apple.Safari",
  "com.apple.SafariTechnologyPreview",
  "com.google.Chrome",
  "com.google.Chrome.beta",
  "com.google.Chrome.dev",
  "com.google.Chrome.canary",
  "com.google.chrome.for.testing",
  "org.chromium.Chromium",
  "io.ungoogled-software.ungoogled-chromium",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "org.torproject.torbrowser",
  "net.mullvad.mullvadbrowser",
  "net.waterfox.waterfox",
  "company.thebrowser.Browser",
  "company.thebrowser.dia",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.Beta",
  "com.microsoft.edgemac.Dev",
  "com.microsoft.edgemac.Canary",
  "com.brave.Browser",
  "com.brave.Browser.beta",
  "com.brave.Browser.nightly",
  "com.operasoftware.Opera",
  "com.operasoftware.OperaGX",
  "com.operasoftware.OperaAir",
  "com.operasoftware.OperaNext",
  "com.operasoftware.OperaDeveloper",
  "com.vivaldi.Vivaldi",
  "com.vivaldi.Vivaldi.snapshot",
  "com.kagi.kagimacOS",
  "app.zen-browser.zen",
  "com.duckduckgo.macos.browser",
  "ai.perplexity.comet",
  "com.openai.atlas",
  "com.openai.atlas.web",
  "net.imput.helium",
  "com.browseros.BrowserOS",
  "com.dewbrowser.macos",
  "com.automate.dew",
  "org.ladybird.Ladybird",
  "ru.yandex.desktop.yandex-browser",
  "com.naver.Whale",
  "com.bookry.wavebox",
  "com.electron.min",
]);

/** Apps registered for web links that are no browsers: VLC plays what is behind them. */
const NOT_BROWSERS = new Set(["org.videolan.vlc"]);

const TERMINALS_AND_EDITORS = new Set([
  "com.apple.Terminal",
  "com.googlecode.iterm2",
  "dev.warp.Warp-Stable",
  "com.mitchellh.ghostty",
  "com.github.wez.wezterm",
  "org.alacritty",
  "net.kovidgoyal.kitty",
  "co.zeit.hyper",
  "com.microsoft.VSCode",
  "com.microsoft.VSCodeInsiders",
  "com.todesktop.230313mzl4w4u92",
  "dev.zed.Zed",
  "com.apple.dt.Xcode",
  "com.sublimetext.4",
  "com.panic.Nova",
  "com.exafunction.windsurf",
]);

/** Settings apps where a click could change what agents are allowed to do. */
const VIEW_ONLY_APPS = new Set(["com.apple.systempreferences", "com.apple.SystemSettings"]);

/** Apps computer use never touches, and why. */
const BLOCKED = new Map<string, string>([
  ["app.kerfl.KerfL", "it is KerfL itself, where you approve what agents do"],
  ["app.kerfl.screen", "it is KerfL's own screen helper"],
  ["com.anthropic.claudefordesktop", "it is the Claude app, where you approve what agents do"],
  ["com.apple.keychainaccess", "it holds passwords"],
  ["com.apple.Passwords", "it holds passwords"],
  ["com.1password.1password", "it holds passwords"],
  ["com.agilebits.onepassword7", "it holds passwords"],
  ["com.bitwarden.desktop", "it holds passwords"],
  ["com.lastpass.LastPass", "it holds passwords"],
  ["com.dashlane.dashlanephonefinal", "it holds passwords"],
  ["com.callpod.keepermac.lite", "it holds passwords"],
]);

/** What computer use may do in an app, or why it may not touch it. */
export type AppLevel = AppTier | { blocked: string };

/** The apps that KerfL allows less in than in others, to find copies of them under another id or none. */
const KNOWN_APPS = [...BROWSERS, ...VIEW_ONLY_APPS, ...TERMINALS_AND_EDITORS, ...BLOCKED.keys()];

/**
 * The one of `known` that this id is, or goes on from. The programs inside an app have such ids, `com.microsoft.VSCode.helper`,
 * and so do the websites saved as apps from a browser: `com.google.Chrome.app.…` and `com.apple.Safari.WebApp.…`.
 */
function idAmong(known: Iterable<string>, id: string): string | undefined {
  for (const entry of known) if (id === entry || id.startsWith(`${entry}.`)) return entry;
  return undefined;
}

function isTerminalOrEditor(id: string): boolean {
  return idAmong(TERMINALS_AND_EDITORS, id) !== undefined || id.startsWith("com.jetbrains.");
}

/** Whether KerfL allows less in the app with this id than in others, whatever macOS says of it. */
function isKnownApp(id: string): boolean {
  return idAmong(KNOWN_APPS, id) !== undefined || isTerminalOrEditor(id);
}

/** What `origins.ts` found out about an app, as far as its level depends on it. */
export type Evidence = Pick<Origin, "state" | "signer" | "signedAs" | "copyOf">;

/**
 * The level of an app, from what KerfL knows of it by id and from what it is by `browsers.ts`, or null while neither places
 * it. A website saved as an app has the level of a browser, because it holds the user's sign-ins too. A terminal stays one:
 * iTerm2 is registered for web links.
 *
 * Anyone can give an app any id. So the id it was signed under and what it is a copy of count as well, and the lowest level
 * among them holds. An id lifts an app above the level of a browser only when a developer signed it under that id, and an app
 * that is not as a developer signed it takes no typing: it may be a terminal that nothing here recognises.
 */
export function appTier(bundleId: string, kind: AppKind, { state, signer, signedAs, copyOf }: Evidence = asItSays(bundleId)): AppLevel | null {
  const ids = [bundleId, signedAs, ...copyOf];
  for (const id of ids) {
    const blocked = idAmong(BLOCKED.keys(), id);
    if (blocked) return { blocked: BLOCKED.get(blocked)! };
  }
  if (ids.some((id) => idAmong(BROWSERS, id) || VIEW_ONLY_APPS.has(id))) return "read";
  if (signer && isTerminalOrEditor(signedAs)) return "click";
  const isAsSigned = state === "intact";
  if (isAsSigned && NOT_BROWSERS.has(signedAs)) return "full";
  if (kind === "unknown" || state === "unclear") return null;
  if (kind === "browser") return "read";
  return isAsSigned && !ids.some(isTerminalOrEditor) ? "full" : "click";
}

/** The evidence for an app that is what its id says. */
function asItSays(bundleId: string): Evidence {
  return { state: "intact", signer: "its developer", signedAs: bundleId, copyOf: [] };
}

function isBlocked(level: AppLevel | null): level is { blocked: string } {
  return level !== null && typeof level !== "string";
}

/** What a session may do now in an app the user allowed it: no more than they agreed to, and no more than the app's level. */
function reachWords(granted: AppTier, level: AppTier | null): string {
  if (level === null) return `view only for now, because ${UNPLACED}`;
  if (TIER_RANK[level] <= TIER_RANK[granted]) return TIER_WORDS[level];
  return `${TIER_WORDS[granted]}, until you ask again for ${TIER_WORDS[level]}`;
}

/** Where a screenshot came from, to turn its pixels back into screen points. */
interface Shot {
  frame: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
}

/** Turns pixel coordinates in a screenshot into screen points. */
export function screenPoint(shot: Shot, x: number, y: number): { x: number; y: number } {
  if (!(x >= 0 && y >= 0 && x <= shot.width && y <= shot.height)) {
    throw new ComputerError(`(${x}, ${y}) is outside the last screenshot, which is ${shot.width}×${shot.height} pixels.`);
  }
  return {
    x: Math.round((shot.frame.x + (x * shot.frame.width) / shot.width) * 10) / 10,
    y: Math.round((shot.frame.y + (y * shot.frame.height) / shot.height) * 10) / 10,
  };
}

/** A refusal or problem the agent should read and act on, not a crash. */
export class ComputerError extends Error {}

/** KerfL Screen, the native helper, as the engine talks to it. */
export interface ScreenPort {
  call(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  stop(): void;
}

/** What to do when macOS does not let KerfL Screen do something: see `Permissions`. */
export interface PermissionDesk {
  /** Gives the words for the agent, or null when macOS allows it by now and the tool can be tried again. */
  failed(sessionId: string, permission: Permission): Promise<string | null>;
}

/** The helper's own names for a missing macOS permission, which it sends as its error. */
const MISSING_PERMISSIONS: Record<string, Permission> = { screen_missing: "screen", accessibility_missing: "accessibility" };

function missingPermission(error: unknown): Permission | null {
  return error instanceof ComputerError ? (MISSING_PERMISSIONS[error.message] ?? null) : null;
}

/**
 * Where KerfL Screen is installed: beside the KerfL.app that this engine is in, as in a build for another folder, else where
 * `bun run app` puts it. It is never inside KerfL.app, for the reason that scripts/build-app.sh gives.
 */
export function findScreenHelper(): string | null {
  const fromEnv = process.env.KERFL_SCREEN_HELPER;
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const besideApp = join(dirname(process.execPath), "../../..");
  for (const folder of [besideApp, join(homedir(), "Library", "Application Support", "KerfL")]) {
    const path = join(folder, "KerfL Screen.app", "Contents", "MacOS", "kerfl-screen");
    if (existsSync(path)) return path;
  }
  return null;
}

/** The file in KerfL.app that says how the KerfL Screen built with it is signed. scripts/build-app.sh writes it. */
const SCREEN_REQUIREMENT = "kerfl-screen.requirement";
const BUILD_AGAIN = "The user has to build KerfL again, with `bun run app`.";

/**
 * Whether the KerfL Screen at this path is the one that was built with KerfL, and nothing in it changed since. It is outside
 * KerfL.app, so KerfL.app's own signature says nothing of it. An engine that is not in an app goes by the installed KerfL.app.
 * Null when macOS gave no answer. A stand-in named by KERFL_SCREEN_HELPER is taken as it is.
 */
export async function isOwnScreenHelper(
  program: string,
  resources = [dirname(process.execPath), join(homedir(), "Applications", "KerfL.app", "Contents", "Resources")],
): Promise<boolean | null> {
  if (program === process.env.KERFL_SCREEN_HELPER) return true;
  const file = resources.map((folder) => join(folder, SCREEN_REQUIREMENT)).find((path) => existsSync(path));
  const requirement = file ? readFileSync(file, "utf8").trim() : "";
  return requirement === "" ? false : satisfies(dirname(dirname(dirname(program))), requirement);
}

/** Runs KerfL Screen on demand and talks to it one JSON line each way; it is started again if it stops. */
export class ScreenHelper implements ScreenPort {
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private readonly pending = new Map<number, { proc: Bun.Subprocess; resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private next = 1;
  private starting: Promise<Bun.Subprocess<"pipe", "pipe", "ignore">> | null = null;
  /** Counts the calls of `stop`, so that one that is about to be started meanwhile is not left running. */
  private stops = 0;

  constructor(
    private readonly locate: () => string | null = findScreenHelper,
    private readonly isOwn: (program: string) => Promise<boolean | null> = isOwnScreenHelper,
  ) {}

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    const proc = this.proc ?? (await (this.starting ??= this.start().finally(() => (this.starting = null))));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ComputerError(`KerfL Screen did not finish ${op} in time.`));
      }, timeoutMs);
      this.pending.set(id, { proc, resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ ...args, id, op })}\n`);
      proc.stdin.flush();
    });
  }

  stop(): void {
    this.stops++;
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    proc.stdin.end();
    proc.kill();
  }

  /** Has the next request start a new one. The one that runs answers what it was asked and ends. */
  renew(): void {
    this.proc?.stdin.end();
    this.proc = null;
  }

  private async start(): Promise<Bun.Subprocess<"pipe", "pipe", "ignore">> {
    const path = this.locate();
    if (!path) throw new ComputerError(`KerfL Screen is not installed. ${BUILD_AGAIN}`);
    const stops = this.stops;
    const isOwn = await this.isOwn(path);
    if (isOwn === null) throw new ComputerError("macOS did not say whether KerfL Screen is the one that was built with KerfL, so KerfL did not start it. Try again.");
    if (!isOwn) throw new ComputerError(`KerfL Screen is not the one that was built with KerfL, or was changed since, so KerfL does not start it. ${BUILD_AGAIN}`);
    if (stops !== this.stops) throw new ComputerError("KerfL Screen stopped. Try again.");
    const proc = Bun.spawn([path], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.proc = proc;
    void this.read(proc);
    void proc.exited.then(() => {
      if (this.proc === proc) this.proc = null;
      for (const [id, waiting] of this.pending) {
        if (waiting.proc !== proc) continue;
        clearTimeout(waiting.timer);
        waiting.reject(new ComputerError("KerfL Screen stopped. Try again."));
        this.pending.delete(id);
      }
    });
    return proc;
  }

  private async read(proc: Bun.Subprocess<"pipe", "pipe", "ignore">): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        this.answer(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
    }
  }

  private answer(line: string): void {
    let message: { id?: unknown; ok?: boolean; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message.id !== "number") return;
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.ok) waiting.resolve(message.result);
    else waiting.reject(new ComputerError(String(message.error ?? "KerfL Screen failed.")));
  }
}

interface RunningApp {
  name: string;
  /** Empty for a program that has none, such as a bare binary with a window. */
  bundleId: string;
  pid: number;
  front: boolean;
  hidden: boolean;
}

/** An app that was looked up by name; `pid` is there when it runs, `path` when it does not. */
type FoundApp = Pick<RunningApp, "name" | "bundleId"> & { pid?: number; path?: string };

/** An app as KerfL asks about it, and as a grant is filed. */
interface KnownApp extends FoundApp {
  origin: Origin;
  /** Whether KerfL can know it again after it quits, so that it can be allowed for good. */
  isLasting: boolean;
  /** What a grant for it is filed under, or null while it can have none. */
  key: string | null;
  /** Why it can have no grant now, for a null `key`. */
  why: string;
  /** Its name, and with `hasMarks` also what is known of it: for an app that KerfL could not know again. */
  label: string;
  hasMarks: boolean;
}

type Ask = (sessionId: string, tool: string, ask: KerflAsk, signal?: AbortSignal) => Promise<ApprovalAnswer>;

/** An MCP tool result. */
export interface ToolReply {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

const INPUT_HOLD_MS = 60_000;

const app = {
  type: "string",
  description:
    "The app's name as macOS shows it, such as Signal or Notes, or its bundle id. Its path or process number from computer_apps works too, for a program without a bundle id or one of several with one name.",
};

/** The computer-use tools KerfL serves to every session. */
export const COMPUTER_TOOLS = [
  {
    name: "computer_apps",
    description: "List the apps running on the user's Mac, what computer use may do in each, and which ones this session may use now.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "computer_request_access",
    description:
      "Ask the user to let this session use desktop apps on their Mac. Call it before any other computer_ tool touches an app. " +
      "The user answers in KerfL; they may allow the apps for this session or for good. Browsers, websites saved as apps and System Settings are " +
      "view only, terminals and code editors are view and click, and other apps are full control. Password managers, KerfL and the Claude app are never allowed. " +
      "A program without a bundle id, or an app that no developer signed, must be running to be asked for, is allowed only until it quits, and in the latter no agent can type.",
    inputSchema: {
      type: "object",
      properties: {
        apps: { type: "array", items: { type: "string" }, description: "App names or bundle ids, such as [\"Signal\"], or paths or process numbers from computer_apps." },
        reason: { type: "string", description: "One sentence for the user on what you will do in them." },
      },
      required: ["apps", "reason"],
    },
  },
  {
    name: "computer_open",
    description: "Open an allowed app, or bring it to the front if it is running.",
    inputSchema: { type: "object", properties: { app }, required: ["app"] },
  },
  {
    name: "computer_read",
    description:
      "Read an allowed app's windows as text through macOS accessibility: each element's kind, words and an id such as e12. " +
      "It works while the app is behind other windows and is the best way to read messages, lists and forms. " +
      "Pass an element id to computer_click or computer_type to act on it. The @x,y after an element is in screen points, not screenshot pixels.",
    inputSchema: {
      type: "object",
      properties: { app, max_chars: { type: "number", description: "How much text to return at most. Defaults to 40000." } },
      required: ["app"],
    },
  },
  {
    name: "computer_screenshot",
    description:
      "Take a screenshot of an allowed app's front window, even when other windows cover it. Only that window is captured. " +
      "x and y for computer_click and computer_scroll are pixels in the latest screenshot of that app.",
    inputSchema: {
      type: "object",
      properties: { app, window: { type: "number", description: "A window id from an earlier screenshot, to capture that window instead." } },
      required: ["app"],
    },
  },
  {
    name: "computer_click",
    description:
      "Click in an allowed app: an element id from computer_read, or x and y in pixels of the latest computer_screenshot of that app. " +
      "A plain click on an element presses it without moving the pointer; anything else brings the app to the front and uses the real mouse.",
    inputSchema: {
      type: "object",
      properties: {
        app,
        element: { type: "string", description: "An element id from computer_read, such as e12." },
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        clicks: { type: "number", description: "1, 2 or 3. Defaults to 1." },
        modifiers: { type: "array", items: { type: "string", enum: ["cmd", "shift", "option", "ctrl"] } },
      },
      required: ["app"],
    },
  },
  {
    name: "computer_type",
    description:
      "Type text into an allowed app with full control. It brings the app to the front and types where the cursor is, " +
      "or first focuses an element id from computer_read. A line break is typed as Shift+Return, so it never sends a chat message. " +
      "It refuses password fields.",
    inputSchema: {
      type: "object",
      properties: { app, text: { type: "string" }, element: { type: "string", description: "An element id from computer_read to type into." } },
      required: ["app", "text"],
    },
  },
  {
    name: "computer_key",
    description: "Press keys in an allowed app with full control, such as \"cmd+f\", \"return\" or \"cmd+a delete\" (combinations separated by spaces).",
    inputSchema: { type: "object", properties: { app, keys: { type: "string" } }, required: ["app", "keys"] },
  },
  {
    name: "computer_scroll",
    description: "Scroll in an allowed app at x, y in pixels of the latest computer_screenshot of that app, or at an element id from computer_read.",
    inputSchema: {
      type: "object",
      properties: {
        app,
        x: { type: "number" },
        y: { type: "number" },
        element: { type: "string" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "number", description: "Lines to scroll. Defaults to 5." },
      },
      required: ["app", "direction"],
    },
  },
] as const;

export const COMPUTER_TOOL_NAMES = new Set<string>(COMPUTER_TOOLS.map((tool) => tool.name));

function text(value: string, isError = false): ToolReply {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

/**
 * Computer use for KerfL's sessions: which apps each session may use, the screenshots its clicks refer to, and
 * which session holds the mouse and keyboard. The user grants apps per session, or for good.
 */
export class Computer {
  private readonly grants = new Map<string, Map<string, AppTier>>();
  private readonly shots = new Map<string, Shot>();
  private holder: { sessionId: string; until: number } | null = null;
  private readonly origins: Origins;

  constructor(
    private readonly screen: ScreenPort,
    private readonly store: Store,
    private readonly ask: Ask,
    private readonly accessOf: (sessionId: string) => Access,
    private readonly permissions: PermissionDesk,
    private readonly browserCheck = new BrowserCheck(),
    private readonly whichProgram: ProgramLookup = programOf,
    files: FileLookup = macFiles,
    patienceMs?: number,
  ) {
    this.origins = new Origins(whichProgram, files, KNOWN_APPS, isKnownApp, patienceMs);
  }

  async call(sessionId: string, name: string, args: Record<string, any>, signal?: AbortSignal): Promise<ToolReply> {
    const failure = (error: unknown) => text(error instanceof Error ? error.message : String(error), true);
    try {
      return await this.run(sessionId, name, args, signal);
    } catch (error) {
      const permission = missingPermission(error);
      if (!permission) return failure(error);
      try {
        const help = await this.permissions.failed(sessionId, permission);
        if (help !== null) return text(help, true);
        return await this.run(sessionId, name, args, signal);
      } catch (again) {
        return missingPermission(again) ? text("macOS has only just allowed this. Try again in a moment.", true) : failure(again);
      }
    }
  }

  /** Lets go of the mouse and keyboard if this session held them, as at the end of its turn. */
  releaseInput(sessionId: string): void {
    if (this.holder?.sessionId === sessionId) this.holder = null;
  }

  /** Drops everything held for a session that was deleted. */
  forget(sessionId: string): void {
    this.releaseInput(sessionId);
    this.grants.delete(sessionId);
    for (const key of [...this.shots.keys()]) if (key.startsWith(`${sessionId}:`)) this.shots.delete(key);
  }

  private async run(sessionId: string, name: string, args: Record<string, any>, signal?: AbortSignal): Promise<ToolReply> {
    if (name === "computer_apps") return this.listApps(sessionId);
    if (name === "computer_request_access") return this.requestAccess(sessionId, args, signal);
    if (name === "computer_open") return this.open(sessionId, String(args.app ?? ""));
    const target = await this.findRunning(String(args.app ?? ""));
    if (name === "computer_read") {
      await this.need(sessionId, target, "read");
      const maxChars = Math.min(Math.max(Number(args.max_chars) || 40_000, 2_000), 120_000);
      const read = await this.screen.call("read", { pid: target.pid, maxChars, maxNodes: 4000 });
      const head = `${target.name}: ${read.elements} elements${read.truncated ? ", cut short" : ""}. Element ids work with computer_click and computer_type until the next read of this app.`;
      return text(`${head}\n\n${read.text}`);
    }
    if (name === "computer_screenshot") {
      await this.need(sessionId, target, "read");
      const window = Number(args.window) || undefined;
      const shot = await this.screen.call("screenshot", { pid: target.pid, windowId: window, maxEdge: 1456 }, 30_000);
      this.shots.set(`${sessionId}:${target.pid}`, { frame: shot.frame, width: shot.width, height: shot.height });
      const title = shot.title ? ` “${shot.title}”` : "";
      return {
        content: [
          { type: "image", data: shot.image, mimeType: "image/jpeg" },
          { type: "text", text: `${target.name}${title}, window ${shot.windowId}, ${shot.width}×${shot.height} pixels. Use these pixels as x and y for computer_click and computer_scroll.` },
        ],
      };
    }
    if (name === "computer_click") return this.click(sessionId, target, args);
    if (name === "computer_type") {
      await this.need(sessionId, target, "full", true);
      if (typeof args.text !== "string" || !args.text) throw new ComputerError("text is required.");
      this.holdInput(sessionId);
      await this.screen.call("type", { pid: target.pid, text: args.text, ...(args.element ? { element: String(args.element) } : {}) }, 60_000);
      return text(`Typed ${args.text.length} characters into ${target.name}.`);
    }
    if (name === "computer_key") {
      await this.need(sessionId, target, "full", true);
      if (typeof args.keys !== "string" || !args.keys.trim()) throw new ComputerError("keys is required.");
      this.holdInput(sessionId);
      await this.screen.call("key", { pid: target.pid, keys: args.keys.trim() });
      return text(`Pressed ${args.keys.trim()} in ${target.name}.`);
    }
    if (name === "computer_scroll") {
      await this.need(sessionId, target, "click", true);
      const amount = Math.min(Math.max(Math.round(Number(args.amount) || 5), 1), 50);
      const direction = String(args.direction ?? "down");
      const dy = direction === "up" ? amount : direction === "down" ? -amount : 0;
      const dx = direction === "left" ? amount : direction === "right" ? -amount : 0;
      const at = args.element ? { element: String(args.element) } : this.pointFor(sessionId, target, args);
      this.holdInput(sessionId);
      await this.screen.call("scroll", { pid: target.pid, dx, dy, ...at });
      return text(`Scrolled ${direction} ${amount} lines in ${target.name}. Take a new screenshot or read again to see where it is now.`);
    }
    throw new ComputerError(`Unknown tool: ${name}`);
  }

  private async click(sessionId: string, target: RunningApp, args: Record<string, any>): Promise<ToolReply> {
    await this.need(sessionId, target, "click", true);
    const button = ["right", "middle"].includes(args.button) ? String(args.button) : "left";
    const count = Math.min(Math.max(Math.round(Number(args.clicks) || 1), 1), 3);
    const modifiers = Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
    if (args.element) {
      const element = String(args.element);
      if (button === "left" && count === 1 && modifiers.length === 0) {
        try {
          await this.screen.call("press", { pid: target.pid, element });
          return text(`Pressed ${element} in ${target.name}. Read or take a screenshot to see the result.`);
        } catch (error) {
          if (missingPermission(error)) throw error;
        }
      }
      this.holdInput(sessionId);
      await this.screen.call("click", { pid: target.pid, element, button, count, modifiers });
      return text(`Clicked ${element} in ${target.name}. Read or take a screenshot to see the result.`);
    }
    const point = this.pointFor(sessionId, target, args);
    this.holdInput(sessionId);
    await this.screen.call("click", { pid: target.pid, ...point, button, count, modifiers });
    return text(`Clicked ${target.name} at (${args.x}, ${args.y}). Take a new screenshot to see the result.`);
  }

  private pointFor(sessionId: string, target: RunningApp, args: Record<string, any>): { x: number; y: number } {
    const x = Number(args.x);
    const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ComputerError("Give x and y from a screenshot, or an element id from computer_read.");
    const shot = this.shots.get(`${sessionId}:${target.pid}`);
    if (!shot) throw new ComputerError(`Take a computer_screenshot of ${target.name} first; x and y are pixels in it.`);
    return screenPoint(shot, x, y);
  }

  private async listApps(sessionId: string): Promise<ToolReply> {
    const running = await this.runningApps();
    const apps = await this.know(running);
    const levels = await this.levelsOf(apps);
    const lines = apps.map((known, index) => {
      const level = levels[index] ?? null;
      const front = running[index]!.front ? "; in front" : "";
      const line = known.hasMarks ? known.label : `${known.label} (${shown(known.bundleId, ID_CHARS)})`;
      if (isBlocked(level)) return `- ${line}: never allowed, because ${level.blocked}`;
      if (known.key === null) return `- ${line}: not allowed, because ${known.why}${front}`;
      const granted = this.grantFor(sessionId, known);
      if (granted) return `- ${line}: ${reachWords(granted, level)}; allowed in this session${front}`;
      return `- ${line}: ${level ? TIER_WORDS[level] : `level not known yet, because ${UNPLACED}`}; not allowed yet${front}`;
    });
    return text(lines.join("\n") || "No apps are running.");
  }

  private async requestAccess(sessionId: string, args: Record<string, any>, signal?: AbortSignal): Promise<ToolReply> {
    const wanted = Array.isArray(args.apps) ? args.apps.map(String).filter((name: string) => name.trim()) : [];
    if (wanted.length === 0) throw new ComputerError("apps is required: a list of app names.");
    const reason = onCard(String(args.reason ?? ""), REASON_CHARS);
    const refused: string[] = [];
    const already: string[] = [];
    const toAsk: (KnownApp & { key: string; tier: AppTier })[] = [];
    const all: FoundApp[] = [];
    for (const name of wanted.slice(0, 10)) {
      const found = await this.findAnywhere(name);
      if (found) all.push(found);
      else refused.push(`${shown(name)}: no such app is running or installed`);
    }
    const apps = await this.know(all);
    const levels = await this.levelsOf(apps);
    for (const [index, known] of apps.entries()) {
      const level = levels[index] ?? null;
      const { key, label } = known;
      if (isBlocked(level)) {
        refused.push(`${label}: never allowed, because ${level.blocked}`);
        continue;
      }
      if (key === null) {
        refused.push(`${label}: ${known.why}`);
        continue;
      }
      const granted = this.grantFor(sessionId, known);
      // An app whose level has risen is asked about again, since the user agreed to less.
      if (granted && (level === null || TIER_RANK[level] <= TIER_RANK[granted])) already.push(`${label} (${reachWords(granted, level)})`);
      else if (level === null) refused.push(`${label}: its level is not known yet, because ${UNPLACED}; ask again in a moment`);
      else if (!toAsk.some((entry) => entry.key === key)) toAsk.push({ ...known, key, tier: level });
    }
    const lines: string[] = [];
    if (toAsk.length > 0) {
      const lasting = toAsk.filter((entry) => entry.isLasting);
      const passing = toAsk.filter((entry) => !entry.isLasting);
      const isAsSigned = (entry: KnownApp) => entry.origin.state === "intact";
      const detail = [
        ...toAsk.map((entry) => `${entry.label}: ${TIER_WORDS[entry.tier]}`),
        ...(passing.some(isAsSigned) ? ["", PASSING_NOTE] : []),
        ...(passing.every(isAsSigned) ? [] : ["", UNSIGNED_NOTE]),
        ...(reason ? ["", `Why: ${reason}`] : []),
      ].join("\n");
      const areAllLasting = lasting.length > 1 && passing.length === 0;
      const always = areAllLasting ? "Always allow these apps" : `Always allow ${lasting.map((entry) => entry.label).join(", ")}`;
      const question: KerflAsk = { detail, allowLabel: "Allow for this session", ...(lasting.length > 0 ? { alwaysLabel: always } : {}) };
      const answer = await this.ask(sessionId, "Computer use", question, signal);
      const listed = (entries: typeof toAsk) => entries.map((entry) => `${entry.label} (${TIER_WORDS[entry.tier]})`).join(", ");
      if (answer.behavior === "allow") {
        const granted = this.grants.get(sessionId) ?? new Map<string, AppTier>();
        for (const entry of toAsk) granted.set(entry.key, entry.tier);
        this.grants.set(sessionId, granted);
        if (answer.always) for (const entry of lasting) this.store.allowAppAlways(entry.bundleId, entry.name, entry.origin.signer);
        if (lasting.length > 0) lines.push(`Allowed${answer.always ? " for good" : " for this session"}: ${listed(lasting)}.`);
        if (passing.length > 0) lines.push(`Allowed for this session, until it quits: ${listed(passing)}.`);
      } else {
        lines.push(`The user did not allow: ${listed(toAsk)}. Do not try these apps another way.`);
      }
    }
    if (already.length > 0) lines.push(`Already allowed: ${already.join(", ")}.`);
    if (refused.length > 0) lines.push(`Not allowed: ${refused.join("; ")}.`);
    return text(lines.join("\n"), toAsk.length === 0 && already.length === 0);
  }

  private async open(sessionId: string, wanted: string): Promise<ToolReply> {
    const found = await this.findAnywhere(wanted);
    if (!found) throw new ComputerError(`No app called ${shown(wanted)} is running or installed.`);
    const { isLasting } = await this.need(sessionId, found, "read");
    if (!isLasting) {
      // Opening goes by id or name, which could be those of another program, so the one that runs is brought to the front.
      await this.screen.call("front_app", { pid: found.pid });
      return text(`${found.name} is in front.`);
    }
    const opened = await this.screen.call("open", { app: found.bundleId }, 30_000);
    if (opened.front === false) return text(`${found.name} is open, but another app is still in front.`);
    return text(`${found.name} is open and in front.`);
  }

  private async findRunning(wanted: string): Promise<RunningApp> {
    const match = await this.matchRunning(wanted);
    if (!match) throw new ComputerError(`${wanted.trim() ? shown(wanted) : "That app"} is not running. Open it with computer_open first.`);
    return match;
  }

  /** The running apps, with names that take one line and hide nothing, since whoever made an app chose its name. */
  private async runningApps(): Promise<RunningApp[]> {
    const { apps } = (await this.screen.call("apps")) as { apps: RunningApp[] };
    return apps.map((running) => ({ ...running, name: onCard(running.name, NAME_CHARS) }));
  }

  /** The running app that goes by this name or bundle id, or else the one with this path or process number. */
  private async matchRunning(wanted: string): Promise<RunningApp | null> {
    const apps = await this.runningApps();
    const key = wanted.trim();
    return matchApp(apps, wanted) ?? apps.find((entry) => String(entry.pid) === key || this.whichProgram(entry.pid)?.path === key) ?? null;
  }

  private async findAnywhere(wanted: string): Promise<FoundApp | null> {
    const running = await this.matchRunning(wanted);
    if (running) return running;
    try {
      const installed = await this.screen.call("installed", { app: wanted.trim() });
      return installed.bundleId ? { name: onCard(String(installed.name), NAME_CHARS), bundleId: String(installed.bundleId), path: String(installed.path) } : null;
    } catch (error) {
      if (error instanceof ComputerError && error.message.startsWith("No installed app")) return null;
      throw error;
    }
  }

  /** What computer use may do now in each of these apps, in their order. macOS is asked once, and only if KerfL does not know one by id. */
  private async levelsOf(apps: KnownApp[]): Promise<(AppLevel | null)[]> {
    const checked = apps.map(({ bundleId, pid, path, origin }) => ({ bundleId, pid, path, signedAs: origin.signedAs }));
    const kinds = await this.browserCheck.kindsOf(checked.filter((_, index) => apps[index]!.key !== null && appTier(apps[index]!.bundleId, "unknown", apps[index]!.origin) === null));
    return apps.map((entry, index) => appTier(entry.bundleId, kinds.get(checked[index]!) ?? "unknown", entry.origin));
  }

  private know(found: FoundApp[]): Promise<KnownApp[]> {
    return Promise.all(found.map(async (entry) => this.describe(entry, await this.origins.of(entry))));
  }

  /**
   * Tells an app from every other one. An app that is as a developer signed it is known by its bundle id and that developer,
   * whichever copy of it runs. Any other app can have that id too, and all programs without one have the same empty id, so
   * such a program is known by its run: a grant ends when it quits, and none can be for good.
   */
  private describe(found: FoundApp, origin: Origin): KnownApp {
    const { state, signer, signedAs, names, copyOf, program } = origin;
    const isLasting = found.bundleId !== "" && state === "intact";
    const key = isLasting ? `app ${found.bundleId} ${signer}` : program && state !== "unclear" ? `run ${program.run}` : null;
    // An app that its own id already rules out needs no more said about it.
    if (idAmong(BLOCKED.keys(), found.bundleId)) return { ...found, origin, isLasting, key, why: "", label: shown(found.name), hasMarks: false };
    if (isLasting) {
      // A running app says its own name, so one that it was not signed with stands beside the id, which it cannot choose.
      const isItsName = found.pid === undefined || names.some((name) => onCard(name, NAME_CHARS) === found.name);
      const label = isItsName ? shown(found.name) : `${shown(found.name)} (signed as ${shown(signedAs, ID_CHARS)})`;
      return { ...found, origin, isLasting, key, why: "", label, hasMarks: !isItsName };
    }
    const same = new Set([signedAs, ...copyOf].map((id) => idAmong(KNOWN_APPS, id)).filter((id) => id !== undefined && id !== idAmong(KNOWN_APPS, found.bundleId)));
    const marks = [
      ...(state === "unsigned" ? ["not signed by a developer"] : state === "changed" ? ["not as its developer signed it"] : []),
      ...(same.size > 0 ? [`a copy of ${[...same].slice(0, 2).join(" or ")}`] : []),
      found.bundleId ? shown(found.bundleId, ID_CHARS) : "no bundle id",
      ...(found.pid === undefined ? [] : [`process ${found.pid}`]),
      ...(program ? [shown(program.path, PATH_CHARS)] : []),
    ];
    return { ...found, origin, isLasting, key, why: whyNoGrant(found, origin), label: `${shown(found.name)} (${marks.join(", ")})`, hasMarks: true };
  }

  /**
   * The most this session may do in the app by what the user allowed, or null if they did not allow it. A grant for good
   * sets no limit of its own. How far a grant reaches is the app's level at that moment, so an app that has come to count
   * as a browser is view only from then on, whatever it was when the user allowed it.
   */
  private grantFor(sessionId: string, { key, isLasting, bundleId, origin: { signer } }: KnownApp): AppTier | null {
    if (key === null) return null;
    const granted = this.grants.get(sessionId)?.get(key);
    if (granted) return granted;
    const forGood = isLasting ? this.store.alwaysAllowedApps().find((entry) => entry.bundleId === bundleId) : undefined;
    // An earlier KerfL did not note who signed the app, so the first one that a developer signed for this id counts.
    if (forGood && forGood.signer === null) this.store.allowAppAlways(bundleId, forGood.name, signer);
    return forGood && (forGood.signer ?? signer) === signer ? "full" : null;
  }

  /** Checks the session may do this much in the app; `acts` marks a click or keystroke, which read-only and plan sessions may not make. */
  private async need(sessionId: string, target: FoundApp, wanted: AppTier, acts = false): Promise<KnownApp> {
    const [known] = (await this.know([target])) as [KnownApp];
    // Every app that may be used at all may be looked at, so only more than that is worth asking whether it is a browser.
    const level = wanted === "read" ? appTier(known.bundleId, "unknown", known.origin) : ((await this.levelsOf([known]))[0] ?? null);
    if (isBlocked(level)) throw new ComputerError(`${known.label} is never allowed, because ${level.blocked}.`);
    if (known.key === null) throw new ComputerError(`This session may not use ${known.label}, because ${known.why}.`);
    const granted = this.grantFor(sessionId, known);
    if (!granted) throw new ComputerError(`This session may not use ${known.label} yet. Ask with computer_request_access first.`);
    if (wanted !== "read") {
      if (level === null) throw new ComputerError(`KerfL does not click or type in ${known.label} yet, because ${UNPLACED}. Try again in a moment.`);
      if (TIER_RANK[level] < TIER_RANK[wanted]) {
        const isBrowser = level === "read" && !VIEW_ONLY_APPS.has(target.bundleId);
        const isHeldBack = level === "click" && !isTerminalOrEditor(known.origin.signedAs) && !known.origin.copyOf.some(isTerminalOrEditor);
        const instead = isBrowser ? " Use Claude in Chrome to act in a browser." : isHeldBack ? ` ${UNSIGNED_HELP}` : "";
        throw new ComputerError(`${known.label} is ${TIER_WORDS[level]}, so this is not allowed there.${instead}`);
      }
      if (TIER_RANK[granted] < TIER_RANK[wanted]) {
        throw new ComputerError(`What the user allowed in ${known.label} is ${TIER_WORDS[granted]}. Ask for more with computer_request_access.`);
      }
    }
    if (acts) {
      const access = this.accessOf(sessionId);
      if (access === "read" || access === "plan") throw new ComputerError(`This session is in ${access === "read" ? "read only" : "plan"} mode, so it may look but not click or type.`);
    }
    return known;
  }

  /** Takes the mouse and keyboard for this session for a minute; another session's clicks wait until then. */
  private holdInput(sessionId: string): void {
    const now = Date.now();
    if (this.holder && this.holder.sessionId !== sessionId && this.holder.until > now) {
      const seconds = Math.ceil((this.holder.until - now) / 1000);
      throw new ComputerError(`Another KerfL session is using the mouse and keyboard. Try again in about ${seconds} seconds; reading and screenshots still work meanwhile.`);
    }
    this.holder = { sessionId, until: now + INPUT_HOLD_MS };
  }
}

/** Why an app that KerfL could not know again can have no grant now. */
function whyNoGrant(found: FoundApp, { state, program }: Origin): string {
  if (program || found.pid === undefined) {
    if (state === "unclear") return "macOS has not said yet whether it is as its developer signed it; try again in a moment";
    if (!program) return "it is not as a developer signed it, so it can be asked for only while it runs: start it first";
  }
  return found.bundleId ? "macOS did not say which program it is" : "it has no bundle id and macOS did not say which program it is";
}

const NAME_CHARS = 60;
const ID_CHARS = 70;
const PATH_CHARS = 200;
const REASON_CHARS = 500;

/**
 * Words that whoever made an app chose, such as its name, its id or its path, for one line of a card or an answer: on one line,
 * with no character that is invisible, turns the text around or reaches into the lines above and below, and cut in the
 * middle so that they cannot push others off the card.
 */
export function onCard(words: string, most: number): string {
  const plain = words
    .replace(/^[\p{C}\p{Z}\p{DI}\u2800]+|[\p{C}\p{Z}\p{DI}\u2800]+$/gu, "")
    .replace(/[\p{Zs}\t\u2800]+/gu, " ")
    .replace(/(?:(?![\uFE0E\uFE0F])[\p{C}\p{Zl}\p{Zp}\p{DI}])+/gu, "�")
    .replace(/(\p{M}{3})\p{M}+/gu, "$1");
  const characters = [...plain];
  const half = Math.floor(most / 2);
  return characters.length <= most ? plain : `${characters.slice(0, half).join("")}…${characters.slice(-half).join("")}`;
}

/** The marks and letters of ordinary names, ids and paths. KerfL's own words around them use colons, commas and brackets. */
const ORDINARY = /^(?!.*[\u02B0-\u02FF])[\p{L}\p{M}\p{N} .&+'’_\-–!/|#@°™®]+$/u;

/** A name, id or path for a card or an answer. One that could pass for something KerfL says stands in quotes. */
export function shown(words: string, most = NAME_CHARS): string {
  const plain = onCard(words, most);
  return ORDINARY.test(plain) ? plain : `“${plain.replace(/["“”„‟«»]/gu, "'")}”`;
}

/** Finds an app by bundle id, then exact name, then a name that starts with what was asked. */
export function matchApp<T extends { name: string; bundleId: string }>(apps: T[], wanted: string): T | null {
  const id = wanted.trim().toLowerCase().replace(/\.app$/, "");
  const name = onCard(id, NAME_CHARS);
  if (!name) return null;
  return (
    apps.find((candidate) => candidate.bundleId.toLowerCase() === id) ??
    apps.find((candidate) => candidate.name.toLowerCase() === name) ??
    apps.find((candidate) => candidate.name.toLowerCase().startsWith(name)) ??
    null
  );
}
