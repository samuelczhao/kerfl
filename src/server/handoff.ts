import { truncate } from "./spawn.ts";
import type { Account, Message, Vendor, VendorCursor } from "./types.ts";

const PER_MESSAGE_CHARS = 4000;
const TOTAL_CHARS = 24000;

/** What of a conversation the harness at `cursor` has not seen. */
export const unseenAt = (cursor: VendorCursor, messages: Message[]): Message[] => messages.filter(({ seq }) => seq > cursor.seenSeq || cursor.missed?.includes(seq));

/**
 * The text a harness is given so it can pick up a conversation it has not seen all of: every shared
 * message since it last took part, oldest first. When the budget is exceeded the first message (the
 * original ask) and the most recent ones are kept. One that no agent has read is given whole and beyond
 * the budget, since it is said nowhere else. Returns the prompt unchanged when nothing is unseen.
 */
export function withCatchUp(prompt: string, unseen: Message[]): string {
  const relevant = unseen.filter((message) => message.role !== "system");
  if (relevant.length === 0) return prompt;

  const lines = relevant.map((message) => {
    const text = message.text.trim();
    return `${speaker(message)}: ${message.unread ? text : truncate(text, PER_MESSAGE_CHARS)}`;
  });
  const costs = lines.map((line, index) => (relevant[index]!.unread ? 0 : line.length));
  let used = costs[0]!;
  let newest = lines.length;
  while (newest > 1 && used + costs[newest - 1]! <= TOTAL_CHARS) used += costs[--newest]!;
  const kept: string[] = [];
  let omitted = 0;
  lines.forEach((line, index) => {
    if (index > 0 && index < newest && !relevant[index]!.unread) return void omitted++;
    if (omitted > 0) kept.push(`[${omitted} earlier messages left out]`);
    omitted = 0;
    kept.push(line);
  });
  const body = kept.join("\n\n");

  return [
    "[Handoff from KerfL]",
    "This conversation has been running in other coding agents in this same working folder.",
    "Below is what was said while you were not part of it. The files on disk are current: read them",
    "instead of trusting this summary for code details.",
    "",
    body,
    "",
    "[End of handoff. The user's message follows.]",
    "",
    prompt,
  ].join("\n");
}

/**
 * Whether Claude Code takes a message for one of its commands, such as `/compact`, `/plugin:skill` or `/folder/of:skill`,
 * and what follows for the command's arguments. It does so only when nothing stands before it. A path is none.
 */
export const isCommand = (prompt: string): boolean => /^\/([\w.-]+|[\w.\/-]+(:[a-z][\w.-]*)+)(?=\s|$)/i.test(prompt);

function speaker(message: Message): string {
  if (message.role === "user") return "User";
  if (message.role === "note") return "Note from another session or KerfL";
  return message.vendor ? `Assistant (${message.vendor})` : "Assistant";
}

/** The next account of the same vendor after `currentId`, in configured order, skipping unavailable ones. */
export function nextSameVendorAccount(
  accounts: Account[],
  vendor: Vendor,
  currentId: string,
  isUnavailable: (accountId: string) => boolean,
): Account | null {
  const pool = accounts.filter((account) => account.vendor === vendor);
  const start = pool.findIndex((account) => account.id === currentId);
  for (let offset = 1; offset < pool.length; offset++) {
    const candidate = pool[(start + offset) % pool.length]!;
    if (!isUnavailable(candidate.id)) return candidate;
  }
  return null;
}
