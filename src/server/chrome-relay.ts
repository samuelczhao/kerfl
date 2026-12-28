import { randomUUID } from "node:crypto";
import { browserServer, linesOf } from "./chrome.ts";
import { CHROME_INSTRUCTIONS } from "./roles.ts";
import { truncate } from "./spawn.ts";

/** Claude Code cuts what a server says about itself after this many characters. */
const INSTRUCTIONS_CHARS = 4096;

/**
 * Names the session in a call to a browser tool. The extension keeps a tab group per name and refuses a call to a tab
 * outside it; calls without one all share a group.
 */
export function withSession(line: string, sessionId: string): string {
  if (!line.includes('"tools/call"')) return line;
  const message = JSON.parse(line);
  if (message.method !== "tools/call") return line;
  const meta = { ...message.params?._meta, "anthropic/chromeSessionId": sessionId };
  return JSON.stringify({ ...message, params: { ...message.params, _meta: meta } });
}

/**
 * Adds what the agent has to know about the tools to the server's answer to the handshake, after what the server says there
 * itself. That is shortened when both do not fit, since KerfL's part says what an agent must not do.
 */
export function withInstructions(line: string): string {
  if (!line.includes('"serverInfo"')) return line;
  const message = JSON.parse(line);
  if (!message.result?.serverInfo) return line;
  const own = String(message.result.instructions ?? "").trim();
  const instructions = own ? `${truncate(own, INSTRUCTIONS_CHARS - CHROME_INSTRUCTIONS.length - 2)}\n\n${CHROME_INSTRUCTIONS}` : CHROME_INSTRUCTIONS;
  return JSON.stringify({ ...message, result: { ...message.result, instructions } });
}

/** Copies lines from one stream to the other, each as `change` leaves it. */
async function pass(from: ReadableStream<Uint8Array>, to: Bun.FileSink, change: (line: string) => string): Promise<void> {
  for await (const line of linesOf(from)) {
    to.write(`${change(line)}\n`);
    await to.flush();
  }
}

/**
 * What Claude Code starts as a session's browser tools when the user's Chrome is on another login: it runs Claude Code's
 * own tool server on that login, whose folder is `configDir`, passes everything on, and exits with it. Claude Code names
 * a conversation's tab group after the conversation, so a session keeps its tabs when it changes accounts.
 */
export async function relay(configDir: string | null): Promise<never> {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? randomUUID();
  const { cmd, cwd, env } = browserServer(configDir);
  const server = Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  void pass(Bun.stdin.stream(), server.stdin, (line) => withSession(line, sessionId)).then(() => server.stdin.end());
  await pass(server.stdout, Bun.stdout.writer(), withInstructions);
  process.exit(await server.exited);
}
