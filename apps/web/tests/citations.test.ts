import { describe, expect, test } from "bun:test"

import {
  buildCitationIndex,
  citeMarkdown,
  parseCitationSources,
  primaryCitation,
  stripTrailingSourceList,
} from "../src/lib/citations"

/**
 * The real shape a `web_search` tool result arrives in, trimmed but otherwise
 * untouched — including the trailing instruction to the model, which must not be
 * mistaken for a source (it has no URL on the following line).
 */
const SEARCH_ONE = `Search results for "what is the latest Linus Tech Tips video?" (via searxng):

[1] Linus Tech Tips - YouTube
https://www.youtube.com/@LinusTechTips
2 hours ago ... 16.2M subscribers

[2] Latest upload from LTT
https://www.youtube.com/watch?v=abc123
1 day ago ... a video about a 3D printer

Cite the sources you use as [1], [2] and so on. If these do not answer the question, say so rather than guessing.
`

const SEARCH_TWO = `Search results for "when was that LTT video posted" (via searxng):

[1] LTT video page
https://www.youtube.com/watch?v=zzz999
3 days ago ... posted on a Tuesday

Cite the sources you use as [1], [2] and so on.
`

describe("parseCitationSources", () => {
  test("reads every numbered entry with the URL on the line below", () => {
    const sources = parseCitationSources(SEARCH_ONE)

    expect(sources).toEqual([
      {
        index: 1,
        title: "Linus Tech Tips - YouTube",
        url: "https://www.youtube.com/@LinusTechTips",
      },
      {
        index: 2,
        title: "Latest upload from LTT",
        url: "https://www.youtube.com/watch?v=abc123",
      },
    ])
  })

  test("does not read the trailing instruction as a source", () => {
    const sources = parseCitationSources(SEARCH_ONE)
    expect(sources).toHaveLength(2)
    expect(sources.some((s) => s.title.toLowerCase().startsWith("cite the sources"))).toBe(false)
  })

  test("drops a duplicate URL inside one result", () => {
    const sources = parseCitationSources(`[1] One\nhttps://example.com/a\n\n[2] One again\nhttps://example.com/a\n`)
    expect(sources).toHaveLength(1)
  })

  test("ignores a result with no numbered entries", () => {
    expect(parseCitationSources("Tool ran, no results.")).toEqual([])
  })
})

describe("buildCitationIndex", () => {
  test("keeps every candidate when two searches number their sources from one", () => {
    const index = buildCitationIndex([SEARCH_ONE, SEARCH_TWO])

    expect(index.get(1)).toHaveLength(2)
    expect(primaryCitation(index.get(1) ?? [])?.url).toBe("https://www.youtube.com/watch?v=zzz999")
    expect(index.get(2)).toHaveLength(1)
  })
})

describe("stripTrailingSourceList", () => {
  test("drops a model-written list that renumbers the app's sources", () => {
    const answer = [
      "Notes on reliability",
      "",
      "Sources: [1] mi.com/global/launch/xiaomi-launch-november-2026 and",
      "[2] mi.com/global/discover",
    ].join("\n")
    expect(stripTrailingSourceList(answer)).toBe("Notes on reliability")
  })

  test("drops the markdown-bold and heading spellings too", () => {
    expect(stripTrailingSourceList("Answer\n\n**Sources:**\n[1] https://example.com")).toBe("Answer")
    expect(stripTrailingSourceList("Answer\n\n## Sources\n[1] example.com/a")).toBe("Answer")
  })

  test("keeps a Sources sentence that is not a numbered list", () => {
    const prose = "Sources: the launch page and the newsroom both agree."
    expect(stripTrailingSourceList(prose)).toBe(prose)
  })
})

describe("citeMarkdown", () => {
  test("turns a bare citation into a real link", () => {
    const index = buildCitationIndex([SEARCH_ONE])

    expect(citeMarkdown("The newest one is [1] and the older one is [2].", index)).toBe(
      "The newest one is [1](https://www.youtube.com/@LinusTechTips) and the older one is [2](https://www.youtube.com/watch?v=abc123).",
    )
  })

  test("follows the most recent search for a number both searches used", () => {
    const index = buildCitationIndex([SEARCH_ONE, SEARCH_TWO])
    expect(citeMarkdown("See [1].", index)).toBe("See [1](https://www.youtube.com/watch?v=zzz999).")
  })

  test("links a run of adjacent citations, one after another", () => {
    const index = buildCitationIndex([SEARCH_ONE])
    // No space is inserted: the chips carry their own margins, and inventing
    // whitespace would reflow the sentence the model wrote.
    expect(citeMarkdown("roughly 1.2M views [1][2]", index)).toBe(
      "roughly 1.2M views [1](https://www.youtube.com/@LinusTechTips)[2](https://www.youtube.com/watch?v=abc123)",
    )
  })

  test("leaves a number no result claimed alone", () => {
    const index = buildCitationIndex([SEARCH_ONE])
    expect(citeMarkdown("Unclear, see [7].", index)).toBe("Unclear, see [7].")
  })

  test("leaves inline code and fenced blocks untouched", () => {
    const index = buildCitationIndex([SEARCH_ONE])
    const markdown = "Use `[1]` in code, and:\n\n```\nsee [1]\n```\n\nbut link [1] here."

    expect(citeMarkdown(markdown, index)).toBe(
      "Use `[1]` in code, and:\n\n```\nsee [1]\n```\n\nbut link [1](https://www.youtube.com/@LinusTechTips) here.",
    )
  })

  test("does not touch a citation that is already a link", () => {
    const index = buildCitationIndex([SEARCH_ONE])
    const already = "See [1](https://example.com/other)."
    expect(citeMarkdown(already, index)).toBe(already)
  })

  test("is a no-op while the turn has no sources yet", () => {
    expect(citeMarkdown("Just text with [1].", new Map())).toBe("Just text with [1].")
  })
})
