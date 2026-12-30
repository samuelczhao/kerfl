/** Longer than this it is a brief with a question in it, rather than a question. */
const QUESTION_CHARS = 600;
/** Words that begin a question even when no question mark ends it, as in "whats left" or "did the tests pass". */
const ASKS = /^(what|whats|what's|why|how|which|who|whose|is|are|was|were|does|did|has)\b/i;
/** "Can you fix it?" asks for work, which takes tools. */
const WANTS_WORK = /^(please|(can|could|would|will) (you|u|we))\b/i;
/** And "can you explain it" only for words. */
const WANTS_WORDS = /^(please )?((can|could|would|will) (you|u) )(please )?(tell|say|explain|remind|summari[sz]e)\b/i;

/**
 * Whether a message reads as a question that the conversation may hold the answer to, so that it is worth offering to ask it
 * as a quick question. It goes by the words alone: a wrong yes costs a button, and a wrong no the offer.
 */
export function isQuestion(text: string): boolean {
  const words = text.trim();
  if (!words || words.startsWith("/") || words.length > QUESTION_CHARS) return false;
  if (WANTS_WORDS.test(words)) return true;
  if (WANTS_WORK.test(words)) return false;
  return ASKS.test(words) || /\?["')\]]*$/m.test(words);
}
