import { truncate } from "./spawn.ts";

/** What read_session returns at most, shared out among the messages asked for. */
export const READ_CHARS = 24_000;
/** The least read_session gives any one message, however many are asked for. */
export const READ_LEAST_CHARS = 4_000;

/** How far back from a cut `keepEnds` looks for a line break to cut at instead, as a share of the part kept. */
const SNAP_SHARE = 0.2;

/** What a report to a lead says of a turn that ended well, right after the sub-session's title and id. */
export const FINISHED_TURN = "finished a turn";

/** Whether the last thing a message to a lead says about its sub-session `id` is that it finished a turn. */
export function saysFinished(text: string, id: string): boolean {
  const name = `(${id}) `;
  const at = text.lastIndexOf(name);
  return at !== -1 && text.startsWith(FINISHED_TURN, at + name.length);
}

const count = (chars: number) => chars.toLocaleString("en-US");

/** The last `max` characters of `text`, with "…" in front when its start was cut off. */
export function keepEnd(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;
}

/**
 * Cuts `text` to at most `max` characters by leaving out its middle, so its start and its end both survive.
 * `marker` gets how many characters were left out and is put where they were. Cuts fall on line breaks when one
 * is near.
 */
export function keepEnds(text: string, max: number, marker: (left: number) => string): string {
  if (text.length <= max) return text;
  const room = max - marker(text.length).length - 4;
  if (room < 2) return truncate(text, max);
  const headRoom = Math.floor(room / 2);
  const tailRoom = room - headRoom;
  let head = headRoom;
  const headBreak = text.lastIndexOf("\n", head);
  if (headBreak >= headRoom * (1 - SNAP_SHARE)) head = headBreak;
  let tail = text.length - tailRoom;
  const tailBreak = text.indexOf("\n", tail);
  if (tailBreak !== -1 && tailBreak <= tail + tailRoom * SNAP_SHARE) tail = tailBreak + 1;
  return `${text.slice(0, head)}\n\n${marker(tail - head)}\n\n${text.slice(tail)}`;
}

/**
 * What a lead is told a sub-session said in one turn, in at most `max` characters. The last reply, where the
 * result is, goes in whole, after as many of the replies just before it as fit; a line says how many earlier ones
 * were left out. A last reply too long by itself keeps its start and end.
 */
export function reportBody(replies: string[], max: number): string {
  const whole = replies.join("\n\n");
  if (whole.length <= max) return whole;
  const final = replies.at(-1) ?? "";
  const earlier = replies.slice(0, -1);
  const leftOut = (dropped: string[]) => {
    const chars = dropped.reduce((sum, reply) => sum + reply.length, 0);
    const noun = dropped.length === 1 ? "reply" : "replies";
    return `[${count(dropped.length)} earlier ${noun} from this turn (${count(chars)} characters) left out. read_session has them.]`;
  };
  // The line about every earlier reply is the longest that line can get.
  const noteRoom = earlier.length > 0 ? leftOut(earlier).length + 2 : 0;

  if (final.length + noteRoom > max) {
    const readable = final.length <= READ_CHARS ? "returns it whole" : `returns up to ${count(READ_CHARS)} characters of it`;
    const body = keepEnds(final, max - noteRoom, (left) => `[… ${count(left)} characters of this reply left out here. read_session with last: 1 ${readable}.]`);
    return earlier.length > 0 ? `${leftOut(earlier)}\n\n${body}` : body;
  }
  let room = max - noteRoom - final.length;
  let start = earlier.length;
  while (start > 0 && earlier[start - 1]!.length + 2 <= room) {
    start -= 1;
    room -= earlier[start]!.length + 2;
  }
  return [leftOut(earlier.slice(0, start)), ...earlier.slice(start), final].join("\n\n");
}

/**
 * How many characters each of `lengths` gets out of `budget`: the short ones all of theirs, the rest an equal share
 * of what is left, but never less than `least` each.
 */
export function shareOut(lengths: number[], budget: number, least: number): number[] {
  const order = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length);
  const shares = new Array<number>(lengths.length).fill(0);
  let left = budget;
  order.forEach(({ length, index }, position) => {
    const share = Math.max(least, Math.floor(left / (order.length - position)));
    shares[index] = Math.min(length, share);
    left -= shares[index]!;
  });
  return shares;
}

/** read_session's answer: each message as `role: text`, long ones cut in the middle so the lot fits `READ_CHARS`. */
export function readMessages(messages: { role: string; text: string }[]): string {
  const shares = shareOut(
    messages.map((message) => message.text.length),
    READ_CHARS,
    READ_LEAST_CHARS,
  );
  const more = messages.length > 1 ? "Ask for fewer messages (last: 1 for the latest) to see more of it." : `read_session shows at most ${count(READ_CHARS)} characters of a message.`;
  return messages
    .map((message, index) => `${message.role}: ${keepEnds(message.text, shares[index]!, (left) => `[… ${count(left)} characters left out here. ${more}]`)}`)
    .join("\n\n");
}
