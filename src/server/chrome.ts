import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "./early.ts";
import { memoryProject } from "./real-paths.ts";
import { childEnv } from "./spawn.ts";
import type { Account, ChromeRoute } from "./types.ts";

/**
 * What the browser tools are called in a session that gets them on another login: `mcp__kerfl-chrome__navigate` and so
 * on. Claude Code keeps the name of its own, `claude-in-chrome`, to itself and drops any other server that has it.
 */
export const CHROME_SERVER = "kerfl-chrome";
const OWN_SERVER = "claude-in-chrome";

/** Not in `claude --help`, so it may be gone after an update. Claude Code then exits with "unknown option". */
const SERVER_FLAG = "--claude-in-chrome-mcp";

/** Extensions seldom change their login, and a browser call that finds none has KerfL look again at once. */
const FOUND_FRESH_MS = 10 * 60_000;
/** From here on the logins are asked again while turns go by the last answer, so that one in steady use never waits for it. */
const FOUND_RENEW_MS = FOUND_FRESH_MS / 2;
/** Short, so that KerfL notices soon after the user opens Chrome. */
const NONE_FRESH_MS = 60_000;
/** For how long a login that had a browser counts as having it while it gives no newer answer, as on a busy Mac. */
const TRUSTED_MS = 60 * 60_000;
/** An answer takes under a second, and longer on a busy Mac. */
const ASK_TIMEOUT_MS = 10_000;
/** How long a turn waits for the answers before it starts with what was known. They then count for the next one. */
const PATIENCE_MS = 3_000;

/** These are said after "Chrome is out of reach:", to the agent and to the user. */
export const NOT_CONNECTED =
  "the Claude extension in it is not connected. Open Chrome, and check that the extension is signed in to one of the Claude logins KerfL uses; which one does not matter.";
export const NO_ANSWER =
  "KerfL could not find out which Claude login the Claude extension in it is signed in to, because Claude Code's browser tools gave no answer. The Mac may be too busy, or an update of Claude Code may have removed what KerfL uses.";
export const NO_TOOL_SERVER =
  "Claude Code's browser tools did not start for another login, so for now only a session on the login that the Claude extension in Chrome is signed in to can use it.";
export const RULE_IN_THE_WAY =
  `the Claude settings here have a deny or ask rule for mcp__${OWN_SERVER}, which would not hold for the same tools under KerfL's name. Add the same rule for mcp__${CHROME_SERVER}, and sessions on every login get the tools the rules leave.`;

/**
 * Which browsers a login has: one on this Mac, only some on other computers, or none. `failed` when it gave no answer. One on
 * another computer is only for the sessions of its own login, which Claude Code itself takes there.
 */
export type Browsers = "here" | "elsewhere" | "none" | "failed";

/** Finds a session's way to the user's Chrome. */
export interface ChromeFinder {
  /** Makes sure that what is known is recent, asking the logins when it is not. Never takes more than a few seconds. */
  look(account: Account): Promise<void>;
  /** The way for a session on `account` in the folder `cwd`, by what is known. */
  route(account: Account, cwd: string): ChromeRoute;
  /** Has the next `look` ask again, because a browser call found no browser. */
  forget(): void;
  /** Gives no session the tools on another login until the logins are asked again, because they did not start in one. */
  notStarted(): void;
}

/**
 * Claude Code's browser tools as a tool server on stdio, on the login in `configDir`. It is told of the login by its folder
 * alone. It runs in a folder without settings, because a project's could change how it asks for permission.
 */
export function browserServer(configDir: string | null): Command {
  return { cmd: ["claude", SERVER_FLAG], cwd: "/", env: childEnv({ id: "", vendor: "claude" }, configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) };
}

/** The lines of a stream, without their line ends. */
export async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      yield buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
    }
  }
}

interface ConnectedBrowser {
  /** Whether it runs on the computer that asks. Claude Code leaves this out when it does not know. */
  onThisComputer?: boolean;
  /** Only that it runs on the same system. */
  isLocal?: boolean;
}
const isOnThisMac = ({ onThisComputer, isLocal }: ConnectedBrowser) => onThisComputer ?? isLocal === true;

const start = ({ cmd, cwd, env }: Command, timeout: number) => Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout });

/** Asks the login in `configDir` which browsers are connected to it. This runs no model and opens nothing in Chrome. */
export async function connectedBrowsers(configDir: string | null, timeoutMs = ASK_TIMEOUT_MS): Promise<Browsers> {
  let server: ReturnType<typeof start>;
  try {
    server = start(browserServer(configDir), timeoutMs);
  } catch {
    return "failed";
  }
  const lines = linesOf(server.stdout);
  const request = async (id: number, method: string, params: object): Promise<any> => {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    await server.stdin.flush();
    for (let next = await lines.next(); !next.done; next = await lines.next()) {
      const message = JSON.parse(next.value);
      if (message.id === id) return message.result;
    }
  };
  try {
    // One at a time: a `claude` that took no notice of the flag must not get a whole input it could answer as a prompt.
    if (!(await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "kerfl", version: "1" } }))) return "failed";
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const answer = await request(2, "tools/call", { name: "list_connected_browsers", arguments: {} });
    if (!answer) return "failed";
    if (answer.isError) return "none";
    const browsers = JSON.parse(answer.content[0].text) as ConnectedBrowser[];
    if (browsers.length === 0) return "none";
    return browsers.some(isOnThisMac) ? "here" : "elsewhere";
  } catch {
    return "failed";
  } finally {
    server.kill();
  }
}

/**
 * The variables that have Claude Code use something else than the claude.ai login in the account's folder, which is what
 * the extension signs in to: a key, a token, another address or a cloud provider.
 */
const REPLACES_LOGIN =
  /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|PROFILE|FEDERATION_RULE_ID)|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|MANTLE|VERTEX|FOUNDRY|GATEWAY|ANTHROPIC_AWS|ANTHROPIC_GOOGLE_CLOUD))$/;
const SWITCHED_OFF = /^(|0|false|no|off)$/i;
const isLogin = (account: Account) =>
  account.vendor === "claude" && !Object.entries(account.env ?? {}).some(([name, value]) => REPLACES_LOGIN.test(name) && !(typeof value === "string" && SWITCHED_OFF.test(value)));
const folderOf = (account: Account) => account.configDir ?? null;

/** What a login said of its browsers, and when. */
interface Answer {
  browsers: Browsers;
  at: number;
}
const hasBrowser = ({ browsers }: Answer) => browsers === "here" || browsers === "elsewhere";

/** Knows which of the configured Claude logins the user's Chrome is connected to. */
export class ChromeLogins implements ChromeFinder {
  private readonly folders: (string | null)[];
  private answers = new Map<string | null, Answer>();
  private freshUntil = 0;
  private renewFrom = 0;
  private startsForOthers = true;
  private asking: Promise<void> | null = null;

  constructor(
    accounts: Account[],
    private readonly ask: (configDir: string | null) => Promise<Browsers> = connectedBrowsers,
    private readonly now: () => number = Date.now,
    private readonly patienceMs = PATIENCE_MS,
  ) {
    this.folders = [...new Set(accounts.filter(isLogin).map(folderOf))];
  }

  /** With no other login than the session's own there is nothing to choose, so nothing is asked. */
  async look(account: Account): Promise<void> {
    const others = this.folders.filter((folder) => !isLogin(account) || folder !== folderOf(account));
    if (others.length === 0 || this.now() < this.renewFrom) return;
    this.asking ??= this.askAll().finally(() => (this.asking = null));
    if (this.now() >= this.freshUntil) await Promise.race([this.asking, Bun.sleep(this.patienceMs)]);
  }

  route(account: Account, cwd: string): ChromeRoute {
    if (this.answers.size === 0) return { reach: "own" };
    const known = new Map(this.folders.map((folder) => [folder, this.known(folder)]));
    const own = isLogin(account) ? known.get(folderOf(account)) : undefined;
    if (own && hasBrowser(own)) return { reach: "own" };
    // A session whose own login gave no answer may be on the very one with the browser, so it is told no more than that.
    const without = (why: string): ChromeRoute => (own?.browsers === "failed" ? { reach: "own", doubt: why } : { reach: "none", why });

    const [best] = [...known].filter(([, { browsers }]) => browsers === "here").sort(([, a], [, b]) => b.at - a.at);
    if (!best) return without([...known.values()].some(({ browsers }) => browsers === "failed") ? NO_ANSWER : NOT_CONNECTED);
    if (!this.startsForOthers) return without(NO_TOOL_SERVER);
    return ruleInTheWay(account, cwd) ? without(RULE_IN_THE_WAY) : { reach: "login", configDir: best[0] };
  }

  /** Also stops trusting what the logins said before, which the browser call has just shown to be wrong. */
  forget(): void {
    this.freshUntil = this.renewFrom = 0;
    for (const answer of this.answers.values()) answer.at = 0;
  }

  notStarted(): void {
    this.startsForOthers = false;
  }

  /** What to go by for a login. That it has no browser counts only while it is recent, as the user may have opened Chrome since. */
  private known(folder: string | null): Answer {
    const answer = this.answers.get(folder) ?? { browsers: "failed", at: 0 };
    return answer.browsers === "none" && this.now() >= this.freshUntil ? { ...answer, browsers: "failed" } : answer;
  }

  private async askAll(): Promise<void> {
    const at = this.now();
    const answers = await Promise.all(this.folders.map(async (folder) => [folder, { browsers: await this.ask(folder), at }] as const));
    this.answers = new Map(answers.map(([folder, answer]) => [folder, answer.browsers === "failed" ? (this.stillTrusted(folder) ?? answer) : answer]));
    this.startsForOthers = true;
    const isFound = answers.some(([, { browsers }]) => browsers === "here");
    this.freshUntil = this.now() + (isFound ? FOUND_FRESH_MS : NONE_FRESH_MS);
    this.renewFrom = isFound ? this.now() + FOUND_RENEW_MS : this.freshUntil;
  }

  /** The last answer of a login that gave none now, when it had a browser then and that is not long ago. */
  private stillTrusted(folder: string | null): Answer | null {
    const last = this.answers.get(folder);
    return last && hasBrowser(last) && this.now() - last.at < TRUSTED_MS ? last : null;
  }
}

const MANAGED_SETTINGS = "/Library/Application Support/ClaudeCode/managed-settings.json";

/**
 * Whether the user's Claude settings forbid Claude Code's own browser tools, or have it ask about them, without saying the
 * same of KerfL's. Another name must not be a way around such a rule.
 */
function ruleInTheWay(account: Account, cwd: string): boolean {
  const files = [MANAGED_SETTINGS, join(account.configDir ?? join(homedir(), ".claude"), "settings.json"), ...["settings.json", "settings.local.json"].map((name) => join(cwd, ".claude", name))];
  // Claude Code reads this one from the main checkout too, for a session in a subfolder and for one in a worktree.
  const checkout = memoryProject(cwd);
  if (checkout) files.push(join(checkout, ".claude", "settings.local.json"));
  const rules = files.flatMap((file) => {
    try {
      const { deny = [], ask = [] } = JSON.parse(readFileSync(file, "utf8")).permissions ?? {};
      return [...deny.map((rule: string) => `deny ${rule}`), ...ask.map((rule: string) => `ask ${rule}`)];
    } catch {
      return [];
    }
  });
  return rules.some((rule) => rule.includes(` mcp__${OWN_SERVER}`) && !rules.includes(rule.replace(OWN_SERVER, CHROME_SERVER)));
}

/** Whether a tool call was to the user's Chrome and failed because no browser is connected to the login it ran on. */
export function foundNoBrowser(tool: string, result: string): boolean {
  return (tool.startsWith(`mcp__${OWN_SERVER}__`) || tool.startsWith(`mcp__${CHROME_SERVER}__`)) && /extension is not connected/i.test(result);
}

/** What a conversation says, once a turn, when a browser call found no browser. */
export function outOfReach(route: ChromeRoute | undefined): string {
  const why = route?.reach === "none" ? route.why : route?.reach === "own" ? route.doubt : null;
  return `Chrome is out of reach: ${why ?? NOT_CONNECTED} The next turn tries again.`;
}

/** Has the engine's program pass a session's browser calls on (see `relay`), and start no engine. */
export const RELAY_FLAG = "--chrome-relay";
/** The app's engine is compiled into one program, and its source files are not on disk. */
const IS_COMPILED = import.meta.dir.startsWith("/$bunfs/");

/** How Claude Code starts the browser tools on another login, for its `--mcp-config`. */
export function chromeServerConfig(configDir: string | null): object {
  const engine = IS_COMPILED ? [process.execPath] : [process.execPath, join(import.meta.dir, "index.ts")];
  // Bun, compiled in or not, reads settings from the folder it starts in, and there a project could have it run code of its own.
  const args = ["-c", 'cd / && exec "$@"', CHROME_SERVER, ...engine, RELAY_FLAG, ...(configDir ? [configDir] : [])];
  return { type: "stdio", command: "/bin/sh", args };
}
