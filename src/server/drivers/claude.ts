import { cp, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { childEnv, runLines, truncate } from "../spawn.ts";
import type { Access, Account, AgentEvent, Driver, TurnOutcome, TurnRequest, TurnResult } from "../types.ts";

const LIMIT_TEXT = /usage limit|hit your .{0,24}limit|limit reached|out of (extra )?usage/i;
const LOGGED_OUT_TEXT = /not logged in|please run \/login|invalid api key|authentication_error/i;

const PERMISSION_ARGS: Record<Access, string[]> = {
  read: ["--permission-mode", "manual", "--permission-prompts", "none"],
  edit: ["--permission-mode", "acceptEdits", "--permission-prompts", "none"],
  full: ["--permission-mode", "bypassPermissions"],
};

/** Folds Claude Code's stream-json lines into vendor-neutral events and a final outcome. */
export class ClaudeStream {
  nativeSessionId: string | null = null;
  text = "";
  private limit: { resetsAt: number | null; detail: string } | null = null;
  private result: { isError: boolean; text: string } | null = null;

  constructor(private readonly onEvent: (event: AgentEvent) => void) {}

  push(line: string): void {
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof event.session_id === "string") this.nativeSessionId = event.session_id;

    if (event.type === "assistant") {
      if (event.message?.model === "<synthetic>") return;
      for (const block of event.message?.content ?? []) {
        if (block.type === "text" && block.text) {
          this.text += (this.text ? "\n\n" : "") + block.text;
          this.onEvent({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          this.onEvent({ type: "tool", id: block.id, name: block.name, summary: summarizeInput(block.input) });
        }
      }
    } else if (event.type === "user") {
      const content = event.message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === "tool_result") {
          this.onEvent({
            type: "tool_result",
            id: block.tool_use_id,
            ok: !block.is_error,
            summary: truncate(flattenContent(block.content), 400),
          });
        }
      }
    } else if (event.type === "rate_limit_event") {
      const info = event.rate_limit_info ?? {};
      this.onEvent({
        type: "usage",
        window: String(info.rateLimitType ?? "unknown"),
        utilization: typeof info.utilization === "number" ? info.utilization : null,
        resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : null,
        status: String(info.status ?? "unknown"),
      });
      if (info.status === "rejected") {
        this.limit = {
          resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : null,
          detail: `${info.rateLimitType ?? "usage"} limit reached`,
        };
      }
    } else if (event.type === "system" && event.subtype === "informational" && event.content) {
      this.onEvent({ type: "notice", text: truncate(String(event.content), 300) });
    } else if (event.type === "result") {
      this.result = { isError: Boolean(event.is_error), text: String(event.result ?? "") };
      if (this.result.isError && this.text.trim() === this.result.text.trim()) this.text = "";
    }
  }

  outcome(exit: { exitCode: number; stderrTail: string; aborted: boolean }): TurnOutcome {
    if (exit.aborted) return { status: "stopped" };
    const errorText = this.result?.isError ? this.result.text : "";
    const evidence = `${errorText}\n${exit.stderrTail}`;
    if (this.limit) return { status: "limit", ...this.limit };
    if (errorText && LIMIT_TEXT.test(errorText)) return { status: "limit", resetsAt: null, detail: errorText };
    if (this.result?.isError || exit.exitCode !== 0) {
      if (LOGGED_OUT_TEXT.test(evidence)) return { status: "logged_out", detail: errorText || "Not logged in" };
      return { status: "error", detail: truncate(errorText || exit.stderrTail || `claude exited ${exit.exitCode}`, 600) };
    }
    return { status: "ok" };
  }
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const key = ["command", "file_path", "pattern", "url", "description", "prompt", "query"].find((name) => typeof record[name] === "string");
  return truncate(key ? String(record[key]) : JSON.stringify(record), 240);
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" ? String(part.text) : `[${part?.type ?? "data"}]`)).join("\n");
}

export function claudeConfigDir(account: Account): string {
  return account.configDir ?? join(homedir(), ".claude");
}

/**
 * Makes a Claude Code conversation started under one account resumable under another by copying its
 * session file into the other account's config folder, unless both already share one projects folder.
 * Returns whether the conversation can be resumed there.
 */
export async function shareClaudeSession(nativeSessionId: string, from: Account, to: Account): Promise<boolean> {
  const fromProjects = join(claudeConfigDir(from), "projects");
  const toProjects = join(claudeConfigDir(to), "projects");
  try {
    if ((await realpath(fromProjects)) === (await realpath(toProjects).catch(() => ""))) return true;
    for (const project of await readdir(fromProjects)) {
      const source = join(fromProjects, project, `${nativeSessionId}.jsonl`);
      if (!(await stat(source).catch(() => null))) continue;
      const target = join(toProjects, project, `${nativeSessionId}.jsonl`);
      await mkdir(dirname(target), { recursive: true });
      await cp(source, target);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export const claudeDriver: Driver & { adoptSession: typeof shareClaudeSession } = {
  vendor: "claude",
  adoptSession: shareClaudeSession,
  async runTurn(request: TurnRequest): Promise<TurnResult> {
    const cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", ...PERMISSION_ARGS[request.access]];
    if (request.model) cmd.push("--model", request.model);
    if (request.nativeSessionId) cmd.push("--resume", request.nativeSessionId);
    if (request.toolServerUrl) {
      const servers = { mcpServers: { switchboard: { type: "http", url: request.toolServerUrl } } };
      cmd.push("--mcp-config", JSON.stringify(servers), "--allowedTools", "mcp__switchboard");
    }

    const extra = request.account.configDir ? { CLAUDE_CONFIG_DIR: request.account.configDir } : undefined;
    const stream = new ClaudeStream(request.onEvent);
    const exit = await runLines({
      cmd,
      cwd: request.cwd,
      env: childEnv(request.account, extra),
      stdin: request.prompt,
      signal: request.signal,
      onLine: (line) => stream.push(line),
    });
    return {
      outcome: stream.outcome(exit),
      nativeSessionId: stream.nativeSessionId ?? request.nativeSessionId,
      text: stream.text,
    };
  },
};
