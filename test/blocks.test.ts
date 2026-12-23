import { expect, test } from "bun:test";
import type { Message, SessionItem, ToolCall } from "../src/server/types.ts";
import { arrange, type Conversation } from "../src/web/blocks.ts";

const message = (seq: number): Message => ({ seq, role: "assistant", vendor: "claude", accountId: "a", text: `m${seq}`, createdAt: seq * 100 });
const step = (id: string, afterSeq: number, createdAt: number, more: Partial<ToolCall> = {}): ToolCall => ({
  id: createdAt,
  callId: id,
  parentCallId: null,
  afterSeq,
  name: "Bash",
  summary: id,
  title: null,
  change: null,
  result: null,
  ok: true,
  createdAt,
  ...more,
});
const chapter = (title: string, afterSeq: number, createdAt: number): SessionItem => ({ kind: "chapter", title, summary: null, id: createdAt, afterSeq, createdAt });

const shown = ({ blocks }: Conversation) =>
  blocks.map((block) => ("message" in block ? block.message.text : "item" in block ? (block.item as { title: string }).title : block.steps.map((call) => call.callId).join("+")));

test("steps and items come after the message they followed, by time, and steps next to each other share a row", () => {
  const calls = [step("a", 1, 110), step("b", 1, 120), step("c", 1, 140), step("d", 2, 210)];
  expect(shown(arrange([message(1), message(2)], calls, [chapter("x", 1, 130), chapter("y", 2, 210)]))).toEqual(["m1", "a+b", "x", "c", "m2", "d", "y"]);
});

test("a subagent stands on its own, and its steps are kept for its card", () => {
  const calls = [step("a", 1, 1), step("agent", 1, 2, { name: "Task" }), step("in1", 1, 3, { parentCallId: "agent" }), step("b", 1, 4), step("in2", 1, 5, { parentCallId: "agent" }), step("c", 1, 6)];
  const conversation = arrange([message(1)], calls, []);
  expect(shown(conversation)).toEqual(["m1", "a", "agent", "b+c"]);
  expect(conversation.inside.get("agent")!.map((call) => call.callId)).toEqual(["in1", "in2"]);
});

test("a step whose subagent is not in the conversation is shown with the others", () => {
  const calls = [step("a", 0, 1), step("lost", 0, 2, { parentCallId: "gone" }), step("odd", 0, 3, { parentCallId: "a" })];
  expect(shown(arrange([], calls, []))).toEqual(["a+lost+odd"]);
});
