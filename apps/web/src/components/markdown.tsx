import * as React from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"

import "katex/dist/katex.min.css"

import { InteractiveHtml } from "@/components/interactive-html"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import { LinkPreview, CITATION_CHIP_CLASS } from "@/components/link-preview"
import { citeMarkdown, type CitationIndex } from "@/lib/citations"
import { normalizeMath } from "@/lib/math"
import { cn } from "@/lib/utils"

/**
 * Markdown rendering for chat replies.
 *
 * Model output arrives as **partial** markdown — a ```` ``` ```` fence is opened
 * many frames before it closes, a `**` may land one delta ahead of its partner.
 * `react-markdown` is used rather than a string-to-HTML converter precisely
 * because it parses to a React tree and tolerates incomplete input instead of
 * throwing or emitting half an element: an unterminated fence simply renders as
 * a code block for the rest of the current text, which is the right behaviour
 * while streaming.
 *
 * No raw HTML is allowed. `react-markdown` does not render embedded HTML unless
 * `rehype-raw` is added, and it is deliberately not added here: replies are
 * untrusted model output, so `<script>`/`<img onerror=…>` in a response must stay
 * inert text. Do not add `rehype-raw` without also adding a sanitiser.
 */

/*
 * Fenced code and raw text both render through the shared `CodeBlock`
 * primitive, the same one the chat transcript uses for tool payloads. There used
 * to be a local implementation here with its own header and copy button: two
 * copies of the same control drifted (this one had no language on the copy
 * label, no scroll fade, and its own 1500ms "Copied" timeout) and only one of
 * them got the focus ring. One implementation, one behaviour.
 */
/**
 * The turn's citation lookup, so the anchor renderer can tell a citation chip
 * from an ordinary link without every markdown component being rebuilt per turn
 * (a new `components` object would remount code blocks and lose their copied
 * state on each streaming delta).
 */
const CitationsContext = React.createContext<{
  index: CitationIndex
  /**
   * The turn's id, so a chip can scroll to the row it names.
   *
   * A chip that opens a URL is a link; a chip that jumps to the source list is a citation. The user
   * asked for the second, and the row id is built from this so two turns citing `[4]` do not share a
   * target.
   */
  messageId?: string
} | null>(null)

/** `[3]` in a reply, once `citeMarkdown` has given it a real href. */
const CITATION_LABEL = /^\d{1,3}$/

/**
 * The anchor's own text, when it is a single plain string.
 *
 * `react-markdown` hands children through as either a string or a one-element
 * array depending on how the node was built, and a citation chip that silently
 * degraded to a plain link because of that difference would be a bug nobody
 * could see in the source.
 */
function textOf(children: React.ReactNode): string | null {
  if (typeof children === "string") return children
  const parts = React.Children.toArray(children)
  if (parts.length === 1 && (typeof parts[0] === "string" || typeof parts[0] === "number")) {
    return String(parts[0])
  }
  return null
}

/**
 * Every anchor in a reply.
 *
 * A numeric label with a known source is a citation: it renders as a chip and
 * carries the source list in its hover card. Everything else is an ordinary
 * link that happens to get the same preview treatment.
 */
function MarkdownAnchor({ href, children }: { href?: string; children?: React.ReactNode }) {
  const context = React.useContext(CitationsContext)
  const label = textOf(children)?.trim() ?? null
  const index = label && CITATION_LABEL.test(label) ? Number(label) : undefined
  const sources = index !== undefined ? context?.index.get(index) : undefined
  const sourceId = index !== undefined && context?.messageId ? `source-${context.messageId}-${index}` : null

  if (href && index !== undefined && sources?.length) {
    return (
      <LinkPreview
        href={href}
        index={index}
        sources={sources}
        /*
         * A tap on a chip opens the card. The scroll it does on a pointer device is not a phone gesture:
         * it moves the answer out from under the reader, and the card is what the number promised.
         */
        openOnTap
        /*
         * Clicking a citation jumps to its row in the source list, which is what "cited as [4]"
         * promises. A modifier click still opens the URL, so the link is not lost - and the hover
         * card carries the URL either way.
         */
        onActivate={(event) => {
          if (!sourceId) return
          const target = document.getElementById(sourceId)
          if (!target) return
          event.preventDefault()
          target.scrollIntoView({ behavior: "smooth", block: "center" })
          target.focus({ preventScroll: true })
        }}
        className={cn(
          CITATION_CHIP_CLASS,
          // 3px a side, so two neighbouring tokens sit 6px apart and are picked
          // apart by eye as well as by pointer.
          "mx-[3px] align-super no-underline transition-colors hover:bg-foreground/20 hover:text-foreground",
        )}
      >
        {index}
      </LinkPreview>
    )
  }

  if (!href) return <span>{children}</span>

  return (
    <LinkPreview
      href={href}
      className="font-medium underline underline-offset-2 hover:text-foreground"
    >
      {children}
    </LinkPreview>
  )
}

const components: Components = {
  // Fenced blocks arrive as <pre><code class="language-x">; unwrap so the copy
  // button can live in a header row rather than floating over the <pre>.
  pre({ children }) {
    const child = React.Children.toArray(children)[0]
    if (React.isValidElement(child)) {
      const props = child.props as { className?: string; children?: React.ReactNode }
      const lang = /language-(\w+)/.exec(props.className ?? "")?.[1] ?? ""
      const code = String(props.children ?? "").replace(/\n$/, "")
      if (lang === "html" && code.trim()) return <InteractiveHtml html={code} />
      return (
        <CodeBlock size="sm" className="not-prose my-2">
          <CodeBlockHeader>
            <CodeBlockTitle className="font-mono text-[11px] tracking-wide text-muted-foreground uppercase">
              {lang || "text"}
            </CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={code} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent>{code}</CodeBlockContent>
        </CodeBlock>
      )
    }
    return <pre className="overflow-x-auto">{children}</pre>
  },
  code({ className, children }) {
    // Inline code only — block code is handled by `pre` above.
    return (
      <code
        className={cn(
          "rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] break-words",
          className,
        )}
      >
        {children}
      </code>
    )
  },
  a({ href, children }) {
    return <MarkdownAnchor href={href}>{children}</MarkdownAnchor>
  },
  p({ children }) {
    return <p className="my-1.5 first:mt-0 last:mb-0">{children}</p>
  },
  ul({ children }) {
    return <ul className="my-1.5 ms-4 list-disc space-y-0.5 first:mt-0 last:mb-0">{children}</ul>
  },
  ol({ children }) {
    return <ol className="my-1.5 ms-4 list-decimal space-y-0.5 first:mt-0 last:mb-0">{children}</ol>
  },
  li({ children }) {
    return <li className="ps-0.5 [&>p]:my-0">{children}</li>
  },
  h1: ({ children }) => <h3 className="mt-3 mb-1.5 text-base font-semibold first:mt-0">{children}</h3>,
  h2: ({ children }) => <h3 className="mt-3 mb-1.5 text-base font-semibold first:mt-0">{children}</h3>,
  h3: ({ children }) => <h4 className="mt-3 mb-1 text-sm font-semibold first:mt-0">{children}</h4>,
  h4: ({ children }) => <h4 className="mt-3 mb-1 text-sm font-semibold first:mt-0">{children}</h4>,
  blockquote({ children }) {
    return (
      <blockquote className="my-2 border-s-2 border-muted-foreground/30 ps-3 text-muted-foreground italic">
        {children}
      </blockquote>
    )
  },
  hr() {
    return <hr className="my-3 border-border" />
  },
  // GFM tables (remark-gfm). Wrapped so a wide table scrolls instead of
  // stretching the bubble past its max width.
  table({ children }) {
    return (
      <div className="my-2 overflow-x-auto">
        <table className="w-full border-collapse text-xs">{children}</table>
      </div>
    )
  },
  th({ children }) {
    return <th className="border border-border bg-muted/50 px-2 py-1 text-start font-medium">{children}</th>
  },
  td({ children }) {
    return <td className="border border-border px-2 py-1 align-top">{children}</td>
  },
}

/**
 * Renders assistant markdown.
 *
 * `whitespace-pre-line` is deliberately NOT used here (unlike the plain-text
 * path): markdown treats a single newline as a soft wrap, so preserving raw
 * newlines would double every line break the parser already handles.
 *
 * `citations` is the turn's source lookup. When present, the model's bare `[1]`
 * tokens are rewritten into real links before parsing — see `citeMarkdown`.
 */
export function Markdown({
  content,
  className,
  citations,
  messageId,
}: {
  content: string
  className?: string
  citations?: CitationIndex
  /** The turn this reply belongs to; see `CitationsContext`. */
  messageId?: string
}) {
  const cited = React.useMemo(
    () => (citations?.size ? citeMarkdown(content, citations) : content),
    [content, citations],
  )
  // Math before markdown, because markdown eats the backslash in `\[` and a
  // formula then arrives as literal brackets. See lib/math.ts.
  const source = React.useMemo(() => normalizeMath(cited), [cited])

  return (
    <CitationsContext.Provider value={citations ? { index: citations, messageId } : null}>
      <div className={cn("min-w-0 break-words", className)}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false }]]}
          components={components}
        >
          {source}
        </ReactMarkdown>
      </div>
    </CitationsContext.Provider>
  )
}
