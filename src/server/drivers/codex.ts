import { childEnv, runLines, truncate } from "../spawn.ts";
import type { Access, AgentEvent, CommandRun, Driver, Effort, TerminalCommand, TerminalRequest, TurnOutcome, TurnRequest, TurnResult } from "../types.ts";

const LIMIT_TEXT = /usage limit|rate limit|quota|too many requests|\b429\b/i;
const LOGGED_OUT_TEXT = /not logged in|codex login|unauthorized|\b401\b|invalid api key/i;

/** `codex exec` cannot ask the user mid-turn, so `ask` runs read-only and `auto` stays in Codex's write sandbox. */
const SANDBOX_ARGS: Record<Access, string[]> = {
  read: ["-s", "read-only"],
  plan: ["-s", "read-only"],
  ask: ["-s", "read-only"],
  auto: ["-s", "workspace-write"],
  edit: ["-s", "workspace-write"],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
};

/** Codex has no level above `high`. */
const CODEX_EFFORT: Record<Effort, string> = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };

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
  }

  outcome(exit: { exitCode: number; stderrTail: string; aborted: boolean }): TurnOutcome {
    if (exit.aborted) return { status: "stopped" };
    if (!this.failure && exit.exitCode === 0) return { status: "ok" };
    const detail = this.failure ?? exit.stderrTail ?? `codex exited ${exit.exitCode}`;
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
  return "";
}

/** In the interactive app Codex can ask, so `ask` leaves its own approval settings in charge. */
const TERMINAL_SANDBOX_ARGS: Record<Access, string[]> = {
  read: ["-s", "read-only"],
  plan: ["-s", "read-only"],
  ask: [],
  auto: ["-s", "workspace-write", "-a", "on-request"],
  edit: ["-s", "workspace-write"],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
};

/** The interactive Codex app. A conversation it starts itself has no id KerfL can learn, so only a known one is resumed. */
export function codexTerminalCommand(request: TerminalRequest): TerminalCommand {
  const cmd = ["codex"];
  if (request.nativeSessionId) cmd.push("resume");
  cmd.push(...TERMINAL_SANDBOX_ARGS[request.access]);
  if (request.model) cmd.push("-m", request.model);
  if (request.effort) cmd.push("-c", `model_reasoning_effort="${CODEX_EFFORT[request.effort]}"`);
  if (request.toolServerUrl) cmd.push("-c", `mcp_servers.kerfl.url=${JSON.stringify(request.toolServerUrl)}`);
  if (request.guidance) cmd.push("-c", `developer_instructions=${JSON.stringify(request.guidance)}`);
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
    const cmd = ["codex", "exec", "--json", "--skip-git-repo-check", ...SANDBOX_ARGS[request.planOnly ? "read" : request.access]];
    if (request.model) cmd.push("-m", request.model);
    if (request.effort) cmd.push("-c", `model_reasoning_effort="${CODEX_EFFORT[request.effort]}"`);
    if (request.toolServerUrl) cmd.push("-c", `mcp_servers.kerfl.url=${JSON.stringify(request.toolServerUrl)}`);
    if (request.guidance) cmd.push("-c", `developer_instructions=${JSON.stringify(request.guidance)}`);
    const images = (request.attachments ?? []).filter((file) => file.mediaType.startsWith("image/")).map((file) => file.path);
    if (images.length > 0) cmd.push(`--image=${images.join(",")}`);
    if (request.nativeSessionId) cmd.push("resume", request.nativeSessionId);
    cmd.push("-");

    const extra = request.account.configDir ? { CODEX_HOME: request.account.configDir } : undefined;
    const stream = new CodexStream(request.onEvent, request.onCommand);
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
    return {
      outcome: stream.outcome(exit),
      nativeSessionId: stream.nativeSessionId ?? request.nativeSessionId,
      text: stream.text,
    };
  },
};
