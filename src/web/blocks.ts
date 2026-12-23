import type { Message, SessionItem, ToolCall } from "../server/types.ts";

export const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/** One piece of a conversation as it is shown: a message, an item, or the steps between them that share one row. */
export type Block = { message: Message } | { item: SessionItem } | { steps: ToolCall[] };

export interface Conversation {
  /** In the order they are shown. */
  blocks: Block[];
  /** The steps subagents took, by the call that started the subagent; they are shown inside its card. */
  inside: Map<string, ToolCall[]>;
}

/** Splits steps into the runs that share one row. A subagent has a card of its own, so it ends a run. */
export function stepRuns(steps: ToolCall[]): ToolCall[][] {
  const runs: ToolCall[][] = [];
  let open = false;
  for (const step of steps) {
    const card = SUBAGENT_TOOLS.has(step.name);
    if (open && !card) runs.at(-1)!.push(step);
    else runs.push([step]);
    open = !card;
  }
  return runs;
}

/** Puts a stored conversation in the order it is shown: each message, then the steps and items that came after it, by time. */
export function arrange(messages: Message[], calls: ToolCall[], items: SessionItem[]): Conversation {
  const cards = new Set(calls.filter((call) => SUBAGENT_TOOLS.has(call.name)).map((call) => call.callId));
  const blocks: Block[] = [];
  const inside = new Map<string, ToolCall[]>();
  let steps: ToolCall[] = [];
  const endSteps = () => {
    blocks.push(...stepRuns(steps).map((run) => ({ steps: run })));
    steps = [];
  };
  let nextCall = 0;
  let nextItem = 0;
  const addUpTo = (seq: number) => {
    for (;;) {
      const call = calls[nextCall];
      const item = items[nextItem];
      const callDue = call !== undefined && call.afterSeq <= seq;
      const itemDue = item !== undefined && item.afterSeq <= seq;
      if (callDue && (!itemDue || call.createdAt <= item.createdAt)) {
        nextCall++;
        const { parentCallId } = call;
        if (!parentCallId || !cards.has(parentCallId)) steps.push(call);
        else if (inside.has(parentCallId)) inside.get(parentCallId)!.push(call);
        else inside.set(parentCallId, [call]);
      } else if (itemDue) {
        nextItem++;
        endSteps();
        blocks.push({ item });
      } else return;
    }
  };
  for (const message of messages) {
    addUpTo(message.seq - 1);
    endSteps();
    blocks.push({ message });
  }
  addUpTo(Number.POSITIVE_INFINITY);
  endSteps();
  return { blocks, inside };
}
