/**
 * Citation parsing for chat replies.
 *
 * Nothing in a gateway response is a structured citation. A `web_search` tool
 * result is a *numbered plain-text list* of sources, and the model then cites
 * them inside its own prose as `[1]`, `[2]`, `[3]`. Markdown has no idea what
 * those brackets mean, so they arrive in the transcript as dead text — which is
 * exactly how they looked.
 *
 * The hard part is that numbering restarts at `[1]` for EVERY search in a turn.
 * A turn with four searches can hold four different `[3]`s, and the model's own
 * text does not say which list it read from. So an index maps to a LIST of
 * candidates rather than one URL: the rendered link follows the most recent
 * candidate (the result the model read last, the likeliest origin of the number)
 * and the hover card lists the rest instead of hiding the ambiguity.
 */

export interface CitationSource {
  /** The `[N]` the model wrote. */
  index: number
  /** Title from the result list; falls back to the URL when the list omits one. */
  title: string
  url: string
}

/** Citation number -> every candidate any search result attributed to it. */
export type CitationIndex = Map<number, CitationSource[]>

/** One numbered entry: `[N] Title`, with its URL on one of the next lines. */
const ENTRY = /^\[(\d{1,3})\]\s*(\S.*)$/
const IS_URL = /^https?:\/\/\S+$/i

/**
 * The source whose URL a citation link should follow.
 *
 * Last, not first: searches are appended to the turn in the order they ran, and
 * a model that has just read a result is the most likely one to cite it.
 */
export function primaryCitation(sources: CitationSource[]): CitationSource | undefined {
  return sources[sources.length - 1]
}

/** Strips the punctuation a URL picks up from being surrounded by prose. */
function cleanUrl(raw: string): string {
  return raw.replace(/[.,;:]+$/, "").replace(/>+$/, "")
}

/**
 * The numbered sources inside one tool result.
 *
 * The list ends with an instruction to the model ("Cite the sources you use as
 * [1], [2] and so on") — that line carries no URL on the following line, so it
 * cannot be mistaken for an entry.
 */
export function parseCitationSources(content: string): CitationSource[] {
  const sources: CitationSource[] = []
  const seen = new Set<string>()
  const lines = content.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const entry = ENTRY.exec(lines[i].trim())
    if (!entry) continue

    // The URL is never on the entry line itself; allow a small window so a
    // wrapped title does not hide it. A second entry ends the search.
    let url: string | undefined
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      const candidate = lines[j].trim()
      if (IS_URL.test(candidate)) {
        url = cleanUrl(candidate)
        break
      }
      if (ENTRY.test(candidate)) break
    }

    if (!url || seen.has(url)) continue
    seen.add(url)
    sources.push({
      index: Number(entry[1]),
      title: entry[2].trim() || url,
      url,
    })
  }

  return sources
}

/**
 * Merge the sources of every tool result in a turn into one lookup.
 *
 * Duplicate URLs within a single result are dropped; the same URL reached by two
 * different searches is kept once per search, because the reader is being told
 * which list a number came from, not which URLs exist in the world.
 */
/**
 * Drop a trailing "Sources:" section the model wrote itself.
 *
 * The interface already renders the canonical list, numbered from the same search results the inline
 * chips use. A model-written list renumbers them in its own order, so `[1]` in the prose pointed at one
 * URL while the card and the list below pointed at another. The list the app renders is the only one
 * that can stay in step with the chips, so the duplicate is removed rather than renumbered.
 */
export function stripTrailingSourceList(markdown: string): string {
  return markdown
    .replace(
      /\n\s*(?:#{1,6}\s*)?(?:\*\*)?Sources?(?:\*\*)?[*:\s]*(?=\[\d+\]|https?:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}\/)[\s\S]*$/i,
      "",
    )
    .trimEnd()
}

export function buildCitationIndex(contents: string[]): CitationIndex {
  const index: CitationIndex = new Map()
  for (const content of contents) {
    for (const source of parseCitationSources(content ?? "")) {
      const bucket = index.get(source.index)
      if (bucket) bucket.push(source)
      else index.set(source.index, [source])
    }
  }
  return index
}

/**
 * `[3]` with nothing after the bracket, and the FULLWIDTH spelling `【3】`.
 *
 * The second one is not decoration: a model writing Chinese (or one that simply picked up the style)
 * emits U+3010/U+3011, and a citation the parser does not recognise is dead text in the middle of a
 * reply - the reported "there is a [4] but it is not linked to the sources".
 */
const BARE_BRACKET = /(?:\[|\u3010)(\d{1,3})(?:\]|\u3011)(?!\()/g

/**
 * Turn the model's bare `[1]`, `[2]` tokens into real markdown links.
 *
 * Rewriting the markdown (rather than post-processing the React tree) is what
 * gives the numbers a genuine `href`: the same anchor can then be link-checked,
 * copied, opened in a new tab and previewed like any other link.
 *
 * Fenced blocks and inline code are left alone — a `[1]` inside a code sample is
 * part of the sample. An unterminated fence during streaming is skipped too,
 * because the split only recognises closed fences and the whole remainder is one
 * chunk starting with a backtick.
 *
 * The character before the bracket is checked in the callback rather than with a
 * lookbehind around the pattern: a consuming `(^|[^!\\])` prefix makes the regex
 * eat the closing bracket of a citation that precedes this one, which is exactly
 * the real shape — models write `[1][2][3][4]` in a row — and it silently linked
 * only every second number.
 */
export function citeMarkdown(markdown: string, index: CitationIndex): string {
  if (index.size === 0) return markdown

  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((chunk) => {
      if (chunk.startsWith("`")) return chunk
      return chunk.replace(BARE_BRACKET, (match, digits: string, offset: number) => {
        const before = chunk[offset - 1]
        if (before === "!" || before === "\\") return match
        const source = primaryCitation(index.get(Number(digits)) ?? [])
        if (!source) return match
        // Always re-emitted with ASCII brackets: the chips are the app's, not the model's.
        return `[${digits}](${source.url})`
      })
    })
    .join("")
}
