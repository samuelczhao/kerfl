import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gatewayOf, gatewayTrouble, realModels, type Gateway } from "../gateway.ts";
import { ASK_FIRST } from "../roles.ts";
import { signedOut } from "../sign-ins.ts";
import { childEnv, runLines, truncate } from "../spawn.ts";
import { EFFORTS, type Access, type Account, type AgentEvent, type CommandRun, type Driver, type Effort, type TerminalCommand, type TerminalRequest, type TurnOutcome, type TurnRequest, type TurnResult } from "../types.ts";

const LIMIT_TEXT = /usage limit|rate limit|quota|too many requests|\b429\b/i;
const LOGGED_OUT_TEXT = /not logged in|codex login|unauthorized|\b401\b|invalid api key/i;
/** How Codex passes on a no from where it sends its requests: with the words it got, or after several tries without them. */
const PASSED_ON = /unexpected status (\d{3})[^:]*: ([\s\S]*?)(?:, url: [\s\S]*)?$/;
const GAVE_UP_ON = /last status: (\d{3})/;

/**
 * `codex exec` cannot ask the user mid-turn, so `ask` runs read-only. In `auto` Codex works in its write sandbox and has
 * its own reviewer decide on each step that needs to leave it. These go before `resume`, where they also replace the
 * access an earlier turn of the conversation ran with.
 */
const SANDBOX_ARGS: Record<Access, string[]> = {
  read: ["-s", "read-only"],
  plan: ["-s", "read-only"],
  ask: ["-s", "read-only"],
  auto: ["--approve-for-me"],
  edit: ["-s", "workspace-write"],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
};

/** The levels every Codex model takes, for a model whose own list is not known. */
const COMMON_EFFORTS: readonly string[] = ["low", "medium", "high"];

/**
 * Codex's reviewer goes by its own policy, which can only be replaced whole, so the agent is told what needs a yes. It
 * is told at every level, because Codex takes these instructions only when a conversation starts.
 */
const ASK_FIRST_RULE = `Whatever else you may do without asking, these need the user's yes for that specific action:\n${ASK_FIRST.map((rule) => `- ${rule}`).join("\n")}`;

function codexHome(account: Account): string {
  return account.configDir ?? join(homedir(), ".codex");
}

/**
 * The effort to run a model at: the one asked for, or the highest below it that the model takes, since Codex fails the
 * turn on any other. Codex keeps the list of models and their levels in its folder. With no model named, the level has
 * to suit all of them.
 */
function codexEffort(account: Account, model: string | null, effort: Effort): string {
  if (COMMON_EFFORTS.includes(effort)) return effort;
  let listed: { slug?: string; supported_reasoning_levels?: { effort?: string }[] }[] = [];
  try {
    listed = JSON.parse(readFileSync(join(codexHome(account), "models_cache.json"), "utf8")).models ?? [];
  } catch {
    // Codex has not fetched its list for this account yet.
  }
  const models = listed.filter((entry) => !model || entry.slug === model);
  const takes = (level: string) =>
    models.length > 0 ? models.every((entry) => entry.supported_reasoning_levels?.some((supported) => supported.effort === level)) : COMMON_EFFORTS.includes(level);
  return EFFORTS.slice(0, EFFORTS.indexOf(effort) + 1).findLast(takes) ?? "high";
}

/** The settings a chat turn and the terminal app are both started with. */
function sharedArgs(request: TurnRequest | TerminalRequest): string[] {
  const args: string[] = [];
  if (request.model) args.push("-m", request.model);
  if (request.effort) args.push("-c", `model_reasoning_effort="${codexEffort(request.account, request.model, request.effort)}"`);
  // KerfL's own tools ask the user themselves where they need to. Codex would otherwise review each call, or refuse it.
  if (request.toolServerUrl) args.push("-c", `mcp_servers.kerfl.url=${JSON.stringify(request.toolServerUrl)}`, "-c", 'mcp_servers.kerfl.default_tools_approval_mode="approve"');
  if (request.guidance) args.push("-c", `developer_instructions=${JSON.stringify(`${request.guidance}\n\n${ASK_FIRST_RULE}`)}`);
  return args;
}

/**
 * Codex compacts a conversation at 90% of the model's context window, and reports 95% of it as the window. This takes
 * the one to the other.
 */
const COMPACTS_AT = 0.9 / 0.95;
/** How much of the end of a conversation's file is read for its last count. */
const ROLLOUT_TAIL_BYTES = 1_000_000;

interface CodexWindow {
  used_percent: number;
  window_minutes: number;
  /** In seconds. */
  resets_at: number;
}

/** What Codex last wrote down about the conversation's size and the account's usage. */
export interface CodexCount {
  context: { used: number; window: number } | null;
  /** The account's usage windows, the fullest first. */
  windows: CodexWindow[];
}

/**
 * Reads the last count Codex wrote in a conversation's file at or after `sinceMs`: `codex exec` does not print it. Null
 * when there is none, such as after a turn that never reached the API. Codex documents neither the file nor its format.
 */
export async function lastCount(account: Account, threadId: string, sinceMs: number): Promise<CodexCount | null> {
  const sessions = join(codexHome(account), "sessions");
  if (!/^[\w-]+$/.test(threadId) || !existsSync(sessions)) return null;
  for await (const path of new Bun.Glob(`*/*/*/rollout-*-${threadId}.jsonl`).scan({ cwd: sessions, absolute: true })) {
    const file = Bun.file(path);
    const lines = (await file.slice(Math.max(0, file.size - ROLLOUT_TAIL_BYTES)).text()).split("\n");
    for (const line of lines.reverse()) {
      if (!line.includes('"token_count"')) continue;
      let entry: Record<string, any>;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.payload?.type !== "token_count") continue;
      if (!(Date.parse(entry.timestamp) >= sinceMs)) return null;
      const used = entry.payload.info?.last_token_usage?.total_tokens;
      const window = entry.payload.info?.model_context_window;
      const { primary, secondary } = entry.payload.rate_limits ?? {};
      return {
        context: typeof used === "number" && typeof window === "number" ? { used, window: Math.round(window * COMPACTS_AT) } : null,
        windows: [primary, secondary]
          .filter((limit) => typeof limit?.used_percent === "number" && typeof limit.window_minutes === "number" && typeof limit.resets_at === "number")
          .sort((a, b) => b.used_percent - a.used_percent),
      };
    }
  }
  return null;
}

/** The name of a usage window by its length, the same as Claude's where they match. */
function windowName(minutes: number): string {
  if (minutes === 5 * 60) return "five_hour";
  if (minutes === 7 * 24 * 60) return "seven_day";
  return minutes % (24 * 60) === 0 ? `${minutes / (24 * 60)}_day` : `${Math.round(minutes / 60)}_hour`;
}

/** Reports what a count says, and gives a turn that ran out of usage the time its account has some again. */
export function reportCount(count: CodexCount, outcome: TurnOutcome, onEvent: (event: AgentEvent) => void): TurnOutcome {
  if (count.context) onEvent({ type: "context", ...count.context });
  const [fullest] = count.windows;
  if (fullest) {
    const status = fullest.used_percent >= 100 ? "rejected" : "allowed";
    onEvent({ type: "usage", window: windowName(fullest.window_minutes), utilization: fullest.used_percent / 100, resetsAt: fullest.resets_at, status });
  }
  if (outcome.status !== "limit") return outcome;
  const resets = count.windows.filter((limit) => limit.used_percent >= 100 && limit.resets_at * 1000 > Date.now()).map((limit) => limit.resets_at);
  return resets.length > 0 ? { ...outcome, resetsAt: Math.max(...resets) } : outcome;
}

/** Splits a command line into words the way a shell does, taking quotes and backslashes off. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  for (const [word] of line.matchAll(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g)) {
    words.push(
      word.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g, (_, single?: string, double?: string, escaped?: string) =>
        single ?? double?.replace(/\\([$`"\\])/g, "$1") ?? escaped ?? "",
      ),
    );
  }
  return words;
}

/** The command Codex was asked to run, out of the shell call it reports, such as `/bin/zsh -lc 'bun test'`. */
export function codexCommand(reported: string): string {
  const [shell, flag, script, ...rest] = shellWords(reported);
  const wrapped = /(^|\/)(ba|z|da)?sh$/.test(shell ?? "") && /^-l?c$/.test(flag ?? "") && script !== undefined && rest.length === 0;
  return wrapped ? script : reported;
}

/** Folds `codex exec --json` lines into vendor-neutral events and a final outcome. */
export class CodexStream {
  nativeSessionId: string | null = null;
  text = "";
  private failure: string | null = null;

  constructor(
    private readonly onEvent: (event: AgentEvent) => void,
    private readonly onCommand: (run: CommandRun) => void = () => {},
  ) {}

  push(line: string): void {
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      this.nativeSessionId = event.thread_id;
    } else if (event.type === "item.started" || event.type === "item.completed") {
      this.item(event.item ?? {}, event.type === "item.completed");
    } else if (event.type === "turn.failed") {
      this.failure = String(event.error?.message ?? "turn failed");
    } else if (event.type === "error") {
      this.failure = String(event.message ?? "error");
    }
  }

  private item(item: Record<string, any>, completed: boolean): void {
    if (item.type === "agent_message") {
      if (!completed || !item.text) return;
      this.text += (this.text ? "\n\n" : "") + item.text;
      this.onEvent({ type: "text", text: item.text });
      return;
    }
    if (item.type === "reasoning") return;
    const id = String(item.id ?? "");
    if (!completed) {
      this.onEvent({ type: "tool", id, name: toolName(item), summary: toolSummary(item) });
      if (item.type === "command_execution") this.onCommand({ id, command: codexCommand(String(item.command ?? "")) });
      return;
    }
    if (item.type === "command_execution") this.onCommand({ id, passed: item.exit_code === 0 && item.status === "completed" });
    if (item.type !== "command_execution") {
      this.onEvent({ type: "tool", id, name: toolName(item), summary: toolSummary(item) });
    }
    const failed = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0);
    this.onEvent({ type: "tool_result", id, ok: !failed, summary: truncate(String(item.aggregated_output ?? item.status ?? ""), 400) });
    const ranOut = signedOut(toolName(item), { command: codexCommand(String(item.command ?? "")) }, String(item.aggregated_output ?? ""));
    if (ranOut) this.onEvent({ type: "signed_out", ...ranOut });
  }

  /** `through` is the gateway the account goes through, with the real name of the model that is asked for there. */
  outcome(exit: { exitCode: number; stderrTail: string; aborted: boolean }, through: { gateway: Gateway; model: string | null } | null = null): TurnOutcome {
    if (exit.aborted) return { status: "stopped" };
    if (!this.failure && exit.exitCode === 0) return { status: "ok" };
    const detail = this.failure ?? exit.stderrTail ?? `codex exited ${exit.exitCode}`;
    if (through) {
      const no = PASSED_ON.exec(detail) ?? GAVE_UP_ON.exec(detail);
      return no ? gatewayTrouble({ status: Number(no[1]), said: no[2] ?? "", model: through.model }, through.gateway) : { status: "error", detail: truncate(detail, 600) };
    }
    if (LIMIT_TEXT.test(detail)) return { status: "limit", resetsAt: null, detail: truncate(detail, 300) };
    if (LOGGED_OUT_TEXT.test(detail)) return { status: "logged_out", detail: truncate(detail, 300) };
    return { status: "error", detail: truncate(detail, 600) };
  }
}

function toolName(item: Record<string, any>): string {
  if (item.type === "command_execution") return "Shell";
  if (item.type === "file_change") return "Edit";
  if (item.type === "mcp_tool_call") return `${item.server ?? "mcp"}.${item.tool ?? "tool"}`;
  return String(item.type ?? "tool");
}

function toolSummary(item: Record<string, any>): string {
  if (item.type === "command_execution") return truncate(String(item.command ?? ""), 240);
  if (item.type === "file_change" && Array.isArray(item.changes)) {
    return truncate(item.changes.map((change: any) => `${change.kind ?? "edit"} ${change.path ?? ""}`).join(", "), 240);
  }
  if (item.type === "web_search") return truncate(String(item.query ?? ""), 240);
  if (item.type === "error") return truncate(String(item.message ?? ""), 240);
  return "";
}

/** A conversation keeps the reviewer of its last turn, so one that ran in `auto` has to be told that the user decides again. */
const USER_REVIEWS = ["-c", 'approvals_reviewer="user"'];

/** In the interactive app Codex can ask, so `ask` leaves its own approval settings in charge. */
const TERMINAL_SANDBOX_ARGS: Record<Access, string[]> = {
  read: ["-s", "read-only", ...USER_REVIEWS],
  plan: ["-s", "read-only", ...USER_REVIEWS],
  ask: USER_REVIEWS,
  auto: ["--approve-for-me"],
  edit: ["-s", "workspace-write", ...USER_REVIEWS],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
};

/** The interactive Codex app. A conversation it starts itself has no id KerfL can learn, so only a known one is resumed. */
export function codexTerminalCommand(request: TerminalRequest): TerminalCommand {
  const cmd = ["codex"];
  if (request.nativeSessionId) cmd.push("resume");
  cmd.push(...TERMINAL_SANDBOX_ARGS[request.access], ...sharedArgs(request));
  if (request.nativeSessionId) cmd.push(request.nativeSessionId);
  if (request.catchUp) cmd.push(request.catchUp);
  const extra: Record<string, string> = { TERM: "xterm-256color", COLORTERM: "truecolor" };
  if (request.account.configDir) extra.CODEX_HOME = request.account.configDir;
  return { cmd, env: childEnv(request.account, extra), nativeSessionId: request.nativeSessionId };
}

export const codexDriver: Driver = {
  vendor: "codex",
  terminalCommand: codexTerminalCommand,
  async runTurn(request: TurnRequest): Promise<TurnResult> {
    const cmd = ["codex", "exec", "--json", "--skip-git-repo-check", ...SANDBOX_ARGS[request.planOnly ? "read" : request.access], ...sharedArgs(request)];
    const images = (request.attachments ?? []).filter((file) => file.mediaType.startsWith("image/")).map((file) => file.path);
    if (images.length > 0) cmd.push(`--image=${images.join(",")}`);
    if (request.nativeSessionId) cmd.push("resume", request.nativeSessionId);
    cmd.push("-");

    const extra = request.account.configDir ? { CODEX_HOME: request.account.configDir } : undefined;
    const stream = new CodexStream(request.onEvent, request.onCommand);
    const startedAt = Date.now();
    const exit = await runLines({
      cmd,
      cwd: request.cwd,
      env: childEnv(request.account, extra),
      stdin: request.prompt || (images.length > 0 ? "See the attached image." : request.prompt),
      signal: request.signal,
      onLine: (line) => {
        request.onActivity?.();
        stream.push(line);
      },
    });
    const nativeSessionId = stream.nativeSessionId ?? request.nativeSessionId;
    const count = nativeSessionId ? await lastCount(request.account, nativeSessionId, startedAt).catch(() => null) : null;
    const gateway = gatewayOf(request.account);
    const outcome = stream.outcome(exit, gateway && { gateway, model: request.model ?? realModels(request.account)[""] ?? null });
    return {
      outcome: count ? reportCount(count, outcome, request.onEvent) : outcome,
      nativeSessionId,
      text: stream.text,
    };
  },
};
