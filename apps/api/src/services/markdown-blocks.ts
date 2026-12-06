/**
 * A small Markdown reader, so one parse can feed every export format.
 *
 * The chat's answers are Markdown, and a document is expected to look like the answer: headings that
 * are headings, lists that are lists, bold that is bold. Rendering that three times (once for HTML,
 * once for DOCX, once for plain text) would be three parsers that drift, so this module owns the shape
 * and the renderers only decide what a `Block` looks like in their format.
 *
 * What it deliberately does not support: tables, images, nested lists, footnotes and reference links.
 * Each of those is a rendering project of its own, and a half-rendered table is worse than the plain
 * paragraph this produces. Code fences ARE kept, because an answer that quotes code is common and
 * losing its line breaks would garble it.
 */

/** A run of text inside a block, with the inline emphasis that survived parsing. */
export interface Span {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
}

export type Block =
  | { kind: "heading"; level: number; spans: Span[] }
  | { kind: "paragraph"; spans: Span[] }
  | { kind: "list"; ordered: boolean; items: Span[][] }
  | { kind: "quote"; spans: Span[] }
  | { kind: "code"; text: string }

/** `**bold**`, `*italic*`, `_italic_`, `` `code` `` - in one pass, left to right. */
const INLINE = /\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|`([^`]+)`/g

/**
 * Links and bare emphasis in one line of prose.
 *
 * `[label](url)` keeps the label and appends the address when it differs - an export is read on paper
 * far more often than it is clicked, and a label alone loses the destination.
 */
export function parseInline(text: string): Span[] {
  const spans: Span[] = []
  const push = (value: string, style: Omit<Span, "text"> = {}) => {
    if (!value) return
    const last = spans[spans.length - 1]
    // Merge with a neighbour that has identical styling, so a sentence is not 20 runs in DOCX.
    if (last && last.bold === style.bold && last.italic === style.italic && last.code === style.code) {
      last.text += value
      return
    }
    spans.push({ text: value, ...style })
  }

  const withLinks = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) =>
    label === url ? label : `${label} (${url})`,
  )

  let cursor = 0
  for (const match of withLinks.matchAll(INLINE)) {
    const at = match.index ?? 0
    push(withLinks.slice(cursor, at))
    const [, bold, boldAlt, italic, italicAlt, code] = match
    if (bold ?? boldAlt) push(bold ?? boldAlt, { bold: true })
    else if (italic ?? italicAlt) push(italic ?? italicAlt, { italic: true })
    else if (code) push(code, { code: true })
    cursor = at + match[0].length
  }
  push(withLinks.slice(cursor))
  return spans.length > 0 ? spans : [{ text: "" }]
}

/** The whole document, as blocks the renderers can walk. */
export function parseMarkdown(markdown: string): Block[] {
  const blocks: Block[] = []
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ""

    if (!line.trim()) {
      index++
      continue
    }

    // A fence runs until its closing fence, or to the end - an unterminated fence is a common
    // half-streamed answer, and swallowing the rest as code is better than printing the backticks.
    if (/^\s*```/.test(line)) {
      index++
      const code: string[] = []
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? "")) code.push(lines[index++] ?? "")
      index++
      blocks.push({ kind: "code", text: code.join("\n") })
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, spans: parseInline(heading[2]!.trim()) })
      index++
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? "")) {
        quoted.push((lines[index] ?? "").replace(/^\s*>\s?/, ""))
        index++
      }
      blocks.push({ kind: "quote", spans: parseInline(quoted.join(" ").trim()) })
      continue
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line)
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (bullet || numbered) {
      const ordered = Boolean(numbered)
      const items: Span[][] = []
      while (index < lines.length) {
        const current = lines[index] ?? ""
        const match = ordered ? /^\s*\d+[.)]\s+(.*)$/.exec(current) : /^\s*[-*+]\s+(.*)$/.exec(current)
        if (!match) break
        items.push(parseInline(match[1]!.trim()))
        index++
      }
      blocks.push({ kind: "list", ordered, items })
      continue
    }

    /*
     * A paragraph runs to the next blank line or the next block, and its lines are JOINED with a
     * space: Markdown's hard-wrap is not a sentence break, and a document that broke every line at 80
     * columns would be unreadable in Word.
     */
    const paragraph: string[] = []
    while (index < lines.length) {
      const current = lines[index] ?? ""
      if (!current.trim() || /^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(current)) break
      paragraph.push(current.trim())
      index++
    }
    blocks.push({ kind: "paragraph", spans: parseInline(paragraph.join(" ")) })
  }

  return blocks
}

/** A filename from a title, safe for a `Content-Disposition` header and for every OS. */
export function slugifyTitle(title: string): string {
  const cleaned = title
    .replace(/[\r\n\t]+/g, " ")
    // Anything a filesystem or a header could object to, including the ones that break the header.
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim()
  return cleaned || "waypoint-answer"
}
