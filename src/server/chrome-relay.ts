import { randomUUID } from "node:crypto";
import { browserServer, linesOf } from "./chrome.ts";
import { CHROME_INSTRUCTIONS } from "./roles.ts";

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

/** Adds what the agent has to know about the tools to the server's answer to the handshake. */
export function withInstructions(line: string): string {
  if (!line.includes('"serverInfo"')) return line;
  const message = JSON.parse(line);
  if (!message.result?.serverInfo) return line;
  return JSON.stringify({ ...message, result: { ...message.result, instructions: CHROME_INSTRUCTIONS } });
}

/** Copies lines from one stream to the other, each as `change` leaves it. */
async function pass(from: ReadableStream<Uint8Array>, to: Bun.FileSink, change: (line: string) => string): Promise<void> {
  for await (const line of linesOf(from)) {
    to.write(`${change(line)}\n`);
    await to.flush();
  }
}

/**
 * The program Claude Code starts as a session's browser tools when the user's Chrome is on another login: it runs
 * Claude Code's own tool server on that login, whose folder is the first argument, and passes everything on. Claude Code
 * names a conversation's tab group after the conversation, so a session keeps its tabs when it changes accounts.
 */
async function relay(): Promise<void> {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? randomUUID();
  const { cmd, cwd, env } = browserServer(process.argv[2] ?? null);
  const server = Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  void pass(Bun.stdin.stream(), server.stdin, (line) => withSession(line, sessionId)).then(() => server.stdin.end());
  await pass(server.stdout, Bun.stdout.writer(), withInstructions);
  process.exit(await server.exited);
}

if (import.meta.main) await relay();
