import type { Engine } from "./engine.ts";
import type { Store } from "./store.ts";

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

const TOOLS = [
  {
    name: "start_session",
    description:
      "Start a sub-session: another agent session that works on its own task and reports back to you when its turn ends. " +
      "Use it for independent work that can run alongside yours. The brief is all it knows, so state the goal, the files or area, and what done looks like. " +
      "Returns at once; the report arrives later as a message from KerfL.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "A short name for the task, a few words." },
        prompt: { type: "string", description: "The complete brief for the sub-session." },
        worktree: {
          type: "boolean",
          description: "Give it its own git worktree and branch, so its edits cannot collide with yours. Use for any sub-session that edits files.",
        },
        cwd: { type: "string", description: "Absolute path of another folder to work in. Defaults to your folder." },
      },
      required: ["title", "prompt"],
    },
  },
  {
    name: "list_sessions",
    description: "List your parent session and your sub-sessions: what each is doing, its folder and branch, and the end of its last reply.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "send_message",
    description: "Send a follow-up to one of your sub-sessions, or a message to your parent session. It is queued if the other session is mid-turn.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "The session id from list_sessions or start_session, or the word 'parent'." },
        text: { type: "string" },
      },
      required: ["session", "text"],
    },
  },
  {
    name: "read_session",
    description: "Read the most recent messages of your parent session or one of your sub-sessions.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "The session id, or the word 'parent'." },
        last: { type: "number", description: "How many messages to return. Defaults to 6." },
      },
      required: ["session"],
    },
  },
  {
    name: "approve",
    description: "Used by KerfL itself to ask the user before an action runs. Not for you to call.",
    inputSchema: {
      type: "object",
      properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
      required: ["tool_name"],
    },
  },
] as const;

/** A tool call that waits on the user and so may take minutes to answer. */
export function waitsOnUser(request: unknown): boolean {
  const call = request as RpcRequest | null;
  return call?.method === "tools/call" && call.params?.name === "approve";
}

function text(value: string, isError = false) {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function resolveTarget(engine: Engine, sessionId: string, target: unknown): string {
  const family = engine.family(sessionId);
  const wanted = String(target ?? "");
  const member = wanted === "parent" ? family.find((candidate) => candidate.relation === "parent") : family.find((candidate) => candidate.id === wanted);
  if (!member) throw new Error(`No such session for you to reach: ${wanted || "(empty)"}. Use list_sessions.`);
  return member.id;
}

async function callTool(engine: Engine, store: Store, sessionId: string, name: string, args: Record<string, any>, signal?: AbortSignal) {
  if (name === "approve") {
    return text(JSON.stringify(await engine.requestApproval(sessionId, String(args.tool_name ?? "unknown tool"), args.input ?? {}, signal)));
  }
  if (name === "start_session") {
    if (typeof args.title !== "string" || typeof args.prompt !== "string" || !args.prompt.trim()) throw new Error("title and prompt are required.");
    const child = await engine.startChild(sessionId, {
      title: args.title,
      prompt: args.prompt,
      worktree: args.worktree === true,
      cwd: typeof args.cwd === "string" && args.cwd ? args.cwd : undefined,
    });
    return text(
      JSON.stringify({
        session: child.id,
        title: child.title,
        cwd: child.cwd,
        branch: child.branch,
        note: "Started. Its report will arrive as a message when its turn ends; do not poll for it.",
      }),
    );
  }
  if (name === "list_sessions") return text(JSON.stringify(engine.family(sessionId), null, 2));
  if (name === "send_message") {
    if (typeof args.text !== "string" || !args.text.trim()) throw new Error("text is required.");
    engine.sendBetween(sessionId, resolveTarget(engine, sessionId, args.session), args.text);
    return text("Sent.");
  }
  if (name === "read_session") {
    const targetId = resolveTarget(engine, sessionId, args.session);
    const count = Math.min(Math.max(Number(args.last) || 6, 1), 30);
    const messages = store
      .listMessages(targetId)
      .filter((message) => message.role !== "system")
      .slice(-count)
      .map((message) => `${message.role}: ${message.text.length > 4000 ? `${message.text.slice(0, 4000)}…` : message.text}`);
    return text(messages.join("\n\n") || "(no messages yet)");
  }
  throw new Error(`Unknown tool: ${name}`);
}

/**
 * Answers one MCP JSON-RPC message sent by the agent running in `sessionId`. Returns the response
 * object, or null for a notification, which gets no reply.
 */
export async function handleMcp(
  engine: Engine,
  store: Store,
  sessionId: string,
  request: RpcRequest,
  signal?: AbortSignal,
  refuseCalls = false,
): Promise<object | null> {
  if (request.id === undefined || request.id === null) return null;
  const reply = (result: object) => ({ jsonrpc: "2.0", id: request.id, result });

  if (request.method === "initialize") {
    return reply({
      protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "kerfl", version: "0.1.0" },
      instructions:
        "KerfL sessions: start sub-sessions for independent work and exchange messages with them. " +
        "A sub-session's report arrives on its own when its turn ends.",
    });
  }
  if (request.method === "ping") return reply({});
  if (request.method === "tools/list") return reply({ tools: TOOLS });
  if (request.method === "tools/call") {
    if (refuseCalls) return reply(text("A side question cannot use tools. Answer from what you already know.", true));
    try {
      return reply(await callTool(engine, store, sessionId, String(request.params?.name), request.params?.arguments ?? {}, signal));
    } catch (error) {
      return reply(text(error instanceof Error ? error.message : String(error), true));
    }
  }
  return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } };
}
