import * as React from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { Check, Copy } from "lucide-react"

import { LinkPreview, CITATION_CHIP_CLASS } from "@/components/link-preview"
import { citeMarkdown, type CitationIndex } from "@/lib/citations"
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

/** A fenced code block with a copy button. */
function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = React.useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard can be unavailable (insecure context / denied permission);
      // failing silently beats throwing inside a render-free callback.
    }
  }

  return (
    <div className="not-prose group/code my-2 overflow-hidden rounded-lg border bg-muted/40">
      <div className="flex items-center justify-between border-b bg-muted/60 px-2.5 py-1">
        <span className="font-mono text-[11px] uppercase tracking-wide text-muted-foreground">
          {language || "text"}
        </span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground"
          aria-label={copied ? "Copied" : "Copy code"}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-xs leading-relaxed">
        <code className="font-mono">{code}</code>
      </pre>
    </div>
  )
}

/**
 * The turn's citation lookup, so the anchor renderer can tell a citation chip
 * from an ordinary link without every markdown component being rebuilt per turn
 * (a new `components` object would remount code blocks and lose their copied
 * state on each streaming delta).
 */
const CitationsContext = React.createContext<CitationIndex | null>(null)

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
  const citations = React.useContext(CitationsContext)
  const label = textOf(children)?.trim() ?? null
  const index = label && CITATION_LABEL.test(label) ? Number(label) : undefined
  const sources = index !== undefined ? citations?.get(index) : undefined

  if (href && index !== undefined && sources?.length) {
    return (
      <LinkPreview
        href={href}
        index={index}
        sources={sources}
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
      return <CodeBlock language={lang} code={code} />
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
}: {
  content: string
  className?: string
  citations?: CitationIndex
}) {
  const cited = React.useMemo(
    () => (citations?.size ? citeMarkdown(content, citations) : content),
    [content, citations],
  )

  return (
    <CitationsContext.Provider value={citations ?? null}>
      <div className={cn("min-w-0 break-words", className)}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {cited}
        </ReactMarkdown>
      </div>
    </CitationsContext.Provider>
  )
}
