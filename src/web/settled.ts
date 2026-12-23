/**
 * How far text that is still being written can be drawn for good: drawing it up to there and the rest on its own gives
 * what `renderRichText` gives for the whole, whatever comes next. That is the last blank line outside a code fence whose
 * next line can be neither a list item nor part of one. `from` is an earlier answer for the same text, or 0.
 */
export function settledEnd(text: string, from: number): number {
  let end = from;
  let fenced = false;
  for (const { 0: found, index } of text.slice(from).matchAll(/```[^\n]*|\n[ \t]*\n(?=[^\s\-*+\d])/g)) {
    if (found.startsWith("`")) fenced = !fenced;
    else if (!fenced) end = from + index + found.length;
  }
  return end;
}
