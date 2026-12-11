import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import index from "../web/index.html";
import { loadConfig, kerflHome } from "./config.ts";
import { claudeDriver } from "./drivers/claude.ts";
import { codexDriver } from "./drivers/codex.ts";
import { APPROVAL_DECISIONS, Engine, type ApprovalDecision, type UiEvent } from "./engine.ts";
import { addWorktree, checkpointWorkingFolder, folderStatus } from "./git.ts";
import { readIdentity } from "./identity.ts";
import { handleMcp, waitsOnUser } from "./mcp.ts";
import { Store } from "./store.ts";
import { ACCESS_LEVELS, EFFORTS, VENDORS, type Access, type Effort, type Vendor } from "./types.ts";

const config = loadConfig();
const store = new Store(join(kerflHome(), "kerfl.sqlite"));
const drivers = { claude: claudeDriver, codex: codexDriver };
const port = Number(process.env.PORT ?? config.port);
const engine = new Engine(store, config, drivers, {
  checkpoint: checkpointWorkingFolder,
  toolServerUrl: (sessionId, options) => `http://127.0.0.1:${port}/mcp/${sessionId}${options?.refuseCalls ? "?side=1" : ""}`,
  createWorktree: addWorktree,
  worktreeRoot: join(kerflHome(), "worktrees"),
  identify: readIdentity,
});
void engine.refreshIdentities();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

/** Rejects writes that did not come from this app's own page, so another site open in the browser cannot drive an agent. */
function guardWrite(request: Request): void {
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) throw new HttpError(403, "Cross-site request refused.");
  if (!request.headers.get("content-type")?.includes("application/json")) throw new HttpError(415, "Send JSON.");
}

async function body(request: Request): Promise<Record<string, unknown>> {
  guardWrite(request);
  const parsed = await request.json().catch(() => null);
  if (!parsed || typeof parsed !== "object") throw new HttpError(400, "Body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

function asVendor(value: unknown): Vendor {
  if (typeof value === "string" && (VENDORS as readonly string[]).includes(value)) return value as Vendor;
  throw new HttpError(400, "Unknown vendor.");
}

function asEffort(value: unknown): Effort | null {
  if (value === null || value === "") return null;
  if (typeof value === "string" && (EFFORTS as readonly string[]).includes(value)) return value as Effort;
  throw new HttpError(400, "Unknown effort level.");
}

function asAccess(value: unknown): Access {
  if (typeof value === "string" && (ACCESS_LEVELS as readonly string[]).includes(value)) return value as Access;
  throw new HttpError(400, "Unknown access level.");
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function handle(handler: (request: Bun.BunRequest<any>) => Promise<Response> | Response) {
  return async (request: Bun.BunRequest<any>) => {
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      return json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  };
}

/**
 * Answers a slow tool call as an event stream, so the connection carries a keep-alive while the user decides
 * and the agent's client does not give up on it. Closing the connection aborts `abort`.
 */
function eventStreamReply(reply: Promise<object | null>, abort: AbortController): Response {
  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          abort.abort();
        }
      };
      heartbeat = setInterval(() => write(": keep-alive\n\n"), 15_000);
      reply.then((message) => {
        clearInterval(heartbeat);
        if (message) write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
        try {
          controller.close();
        } catch {}
      });
    },
    cancel() {
      clearInterval(heartbeat);
      abort.abort();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

function background(sessionId: string, work: Promise<void>): void {
  work.catch((error) => console.error(`[${sessionId}]`, error));
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 0,
  development: process.env.NODE_ENV !== "production",
  routes: {
    "/": index,

    "/api/state": {
      GET: handle(() => {
        void engine.refreshIdentities(60_000);
        return json({
          accounts: engine.accounts(),
          vendors: Object.keys(drivers),
          sessions: store.listSessions().map((session) => ({ ...session, activity: engine.activity(session.id) })),
          home: homedir(),
        });
      }),
    },

    "/api/sessions": {
      POST: handle(async (request) => {
        const input = await body(request);
        const cwd = expandHome(String(input.cwd ?? "").trim());
        if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new HttpError(400, `Not a folder: ${cwd || "(empty)"}`);
        const vendor = input.vendor ? asVendor(input.vendor) : config.accounts[0]!.vendor;
        const account = config.accounts.find((candidate) => (input.accountId ? candidate.id === input.accountId : candidate.vendor === vendor));
        if (!account || account.vendor !== vendor) throw new HttpError(400, `No ${vendor} account configured.`);
        return json(
          store.createSession({
            title: "New session",
            cwd,
            vendor,
            accountId: account.id,
            model: typeof input.model === "string" && input.model ? input.model : null,
            effort: input.effort === undefined ? null : asEffort(input.effort),
            access: input.access ? asAccess(input.access) : "ask",
          }),
          201,
        );
      }),
    },

    "/api/sessions/:id": {
      GET: handle(async (request) => {
        const session = store.getSession(request.params.id);
        if (!session) throw new HttpError(404, "No such session.");
        return json({
          session,
          messages: store.listMessages(session.id),
          toolCalls: store.listToolCalls(session.id),
          approvals: engine.pendingApprovals(session.id),
          running: engine.isRunning(session.id),
          folder: await folderStatus(session.cwd),
        });
      }),
      PATCH: handle(async (request) => {
        const input = await body(request);
        const patch: { access?: Access; model?: string | null; effort?: Effort | null; title?: string } = {};
        if (input.access !== undefined) patch.access = asAccess(input.access);
        if (input.model !== undefined) patch.model = typeof input.model === "string" && input.model ? input.model : null;
        if (input.effort !== undefined) patch.effort = asEffort(input.effort);
        if (typeof input.title === "string" && input.title.trim()) patch.title = input.title.trim().slice(0, 200);
        const updated = store.updateSession(request.params.id, patch);
        engine.notifyChanged();
        return json(updated);
      }),
    },

    "/api/sessions/:id/messages": {
      POST: handle(async (request) => {
        const input = await body(request);
        const text = String(input.text ?? "").trim();
        if (!text) throw new HttpError(400, "Empty message.");
        if (engine.isRunning(request.params.id)) throw new HttpError(409, "This session is already running a turn.");
        store.requireSession(request.params.id);
        background(request.params.id, engine.send(request.params.id, text));
        return json({ ok: true }, 202);
      }),
    },

    "/api/sessions/:id/switch": {
      POST: handle(async (request) => {
        const input = await body(request);
        const waiting = [request.params.id, ...store.listDescendants(request.params.id).map((member) => member.id)].filter((id) =>
          engine.isWaitingForModelChoice(id),
        );
        const { session, moved } = await engine.switchTo(
          request.params.id,
          asVendor(input.vendor),
          typeof input.accountId === "string" ? input.accountId : undefined,
        );
        if (input.pickUp === true) {
          const movedIds = new Set([session.id, ...moved.map((member) => member.id)]);
          for (const id of new Set([session.id, ...waiting])) {
            if (movedIds.has(id)) background(id, engine.pickUp(id));
          }
        }
        return json(session);
      }),
    },

    "/api/sessions/:id/approvals/:approvalId": {
      POST: handle(async (request) => {
        const input = await body(request);
        const decision = input.decision;
        if (typeof decision !== "string" || !(APPROVAL_DECISIONS as readonly string[]).includes(decision)) throw new HttpError(400, "Unknown decision.");
        engine.resolveApproval(request.params.id, request.params.approvalId, decision as ApprovalDecision);
        return json({ ok: true });
      }),
    },

    "/api/sessions/:id/fork": {
      POST: handle((request) => {
        guardWrite(request);
        return json(engine.fork(request.params.id), 201);
      }),
    },

    "/api/sessions/:id/side-question": {
      POST: handle(async (request) => {
        const input = await body(request);
        const question = String(input.text ?? "").trim();
        if (!question) throw new HttpError(400, "Empty question.");
        return json({ question, answer: await engine.sideQuestion(request.params.id, question) });
      }),
    },

    "/api/sessions/:id/stop": {
      POST: handle(async (request) => {
        guardWrite(request);
        engine.stop(request.params.id);
        return json({ ok: true });
      }),
    },

    "/mcp/:id": {
      POST: handle(async (request) => {
        guardWrite(request);
        store.requireSession(request.params.id);
        const message = await request.json();
        const side = new URL(request.url).searchParams.has("side");
        if (waitsOnUser(message) && !side) {
          const abort = new AbortController();
          request.signal.addEventListener("abort", () => abort.abort(), { once: true });
          return eventStreamReply(handleMcp(engine, store, request.params.id, message, abort.signal), abort);
        }
        if (Array.isArray(message)) {
          const replies = (await Promise.all(message.map((item) => handleMcp(engine, store, request.params.id, item, undefined, side)))).filter(Boolean);
          return replies.length > 0 ? json(replies) : new Response(null, { status: 202 });
        }
        const reply = await handleMcp(engine, store, request.params.id, message, undefined, side);
        return reply ? json(reply) : new Response(null, { status: 202 });
      }),
      GET: () => new Response(null, { status: 405, headers: { allow: "POST" } }),
      DELETE: () => new Response(null, { status: 405, headers: { allow: "POST" } }),
    },

    "/api/events": {
      GET: handle(() => {
        let unsubscribe = () => {};
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const write = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                unsubscribe();
              }
            };
            unsubscribe = engine.onChange(() => write("data: changed\n\n"));
            heartbeat = setInterval(() => write(": keep-alive\n\n"), 20_000);
            write(": connected\n\n");
          },
          cancel() {
            unsubscribe();
            clearInterval(heartbeat);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
        });
      }),
    },

    "/api/sessions/:id/events": {
      GET: handle((request) => {
        const sessionId = request.params.id;
        store.requireSession(sessionId);
        let unsubscribe = () => {};
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const write = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                unsubscribe();
              }
            };
            unsubscribe = engine.subscribe(sessionId, (event: UiEvent) => write(`data: ${JSON.stringify(event)}\n\n`));
            heartbeat = setInterval(() => write(": keep-alive\n\n"), 20_000);
            write(": connected\n\n");
          },
          cancel() {
            unsubscribe();
            clearInterval(heartbeat);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
        });
      }),
    },
  },
});

console.log(`KerfL is running at ${server.url}`);
