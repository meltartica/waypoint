/**
 * LaTeX delimiters, normalised before markdown runs.
 *
 * Two things conspire against `\[ … \]`. Models write it constantly, and
 * markdown treats a backslash before punctuation as an escape, so `\[` arrives
 * as a bare `[` and the formula renders as `[ \frac{d}{dx}(6x^6)=36x^5 ]` -
 * visible backslashes and all. `remark-math` only understands `$…$` and
 * `$$…$$`, so the brackets have to become dollars before the parser sees them.
 *
 * Fenced code blocks are copied through untouched: a shell snippet or a LaTeX
 * source sample containing `\[` is text, and rewriting it would be the same
 * class of bug in the other direction.
 *
 * A delimiter with no partner yet is left alone, because this runs on every
 * streaming frame - half of `\[` / `\]` is the normal state of a reply in
 * flight, and guessing would paint a formula that is about to change.
 */

/** `\[ … \]` is display math; `\( … \)` is inline. Non-greedy, no newlines crossed for inline. */
const DISPLAY = /\\\[([\s\S]+?)\\\]/g
const INLINE = /\\\(([\s\S]+?)\\\)/g

/** Fences, so a code sample's backslashes survive. Captured, then restored verbatim. */
const FENCE = /(^|\n)(```[\s\S]*?(?:```|$))/g

function toDollars(chunk: string): string {
  return chunk
    .replace(DISPLAY, (_, body: string) => `\n$$\n${body.trim()}\n$$\n`)
    .replace(INLINE, (_, body: string) => `$${body.trim()}$`)
}

export function normalizeMath(markdown: string): string {
  if (!markdown.includes("\\[") && !markdown.includes("\\(")) return markdown

  let out = ""
  let cursor = 0
  FENCE.lastIndex = 0
  for (let match = FENCE.exec(markdown); match; match = FENCE.exec(markdown)) {
    const fenceAt = match.index + match[1].length
    out += toDollars(markdown.slice(cursor, fenceAt)) + match[2]
    cursor = fenceAt + match[2].length
  }
  return out + toDollars(markdown.slice(cursor))
}
