import { expect, test } from "bun:test";
import { waitingReply, waitsOnUser } from "../src/server/mcp.ts";

const call = (name: string, meta?: object) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: {}, ...(meta ? { _meta: meta } : {}) } });
const answer = { jsonrpc: "2.0", id: 7, result: { content: [] } };

/** The JSON messages in an event stream, in order. */
function messages(stream: string): any[] {
  return [...stream.matchAll(/^data: (.*)$/gm)].map((match) => JSON.parse(match[1]!));
}

test("a call that waits on the user reports rising progress until the answer, then ends", async () => {
  const reply = Bun.sleep(60).then(() => answer);
  const sent = messages(await waitingReply(call("approve", { progressToken: 3 }), reply, new AbortController(), 10).text());

  const progress = sent.slice(0, -1);
  expect(progress.length).toBeGreaterThan(1);
  for (const [index, message] of progress.entries()) {
    expect(message).toEqual({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 3, progress: index + 1 } });
  }
  expect(sent.at(-1)).toEqual(answer);
});

test("a client that did not ask for progress gets keep-alives and the answer only", async () => {
  const body = await waitingReply(call("approve"), Bun.sleep(40).then(() => answer), new AbortController(), 10).text();
  expect(body).toStartWith(": keep-alive\n\n");
  expect(messages(body)).toEqual([answer]);
});

test("a client that hangs up aborts the wait", async () => {
  const abort = new AbortController();
  const reader = waitingReply(call("approve", { progressToken: 0 }), new Promise(() => {}), abort, 5).body!.getReader();
  await reader.read();
  expect(abort.signal.aborted).toBe(false);
  await reader.cancel();
  expect(abort.signal.aborted).toBe(true);
});

test("every tool that puts a card in front of the user counts as waiting on them", () => {
  for (const name of ["approve", "computer_request_access", "run_in_terminal"]) expect(waitsOnUser(call(name))).toBe(true);
  expect(waitsOnUser(call("list_sessions"))).toBe(false);
});
