import * as React from "react"
import { ArrowUpRight, Check, Copy } from "lucide-react"

import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { Button } from "@/components/ui/button"
import { primaryCitation, type CitationSource } from "@/lib/citations"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"

/**
 * A link with a preview card, and the citation chip that uses it.
 *
 * The card is built from the link itself plus whatever the turn's search results
 * said about it. Nothing is fetched: a preview that quietly called out to a third
 * party for every URL a model wrote would leak the reader's IP and the fact that
 * they hovered it, to a host the reader never chose to visit. A monogram, the
 * host, the path and the real title are enough to decide whether to click.
 */

/**
 * The citation chip: a rounded square, in a gray LIGHTER than the surface it sits
 * on.
 *
 * The surface is the problem this solves. A reply bubble is painted `--muted`, and
 * `--accent` and `--secondary` resolve to that same `oklch(0.269 0 0)` in the dark
 * theme, so the chip's old `bg-muted` fill was invisible and its `hover:bg-accent`
 * did nothing at all: only the digits showed, and `[1][2][3][4]` read as one run
 * rather than four targets. `bg-foreground/10` is a step off the bubble in either
 * theme, and `bg-foreground/20` is a step off that on hover.
 *
 * The box is 18px with a 6px radius so it reads as a square rather than a pill,
 * and shared with the card's own badge so one number looks the same in both
 * places.
 */
export const CITATION_CHIP_CLASS =
  "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-sm bg-foreground/10 px-1 text-[11px] font-medium tabular-nums text-muted-foreground"

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "")
  } catch {
    return url
  }
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url)
    const rest = `${parsed.pathname}${parsed.search}`.replace(/\/$/, "")
    return rest || "/"
  } catch {
    return ""
  }
}

/** Same fold as the provider tiles, so a site keeps one colour everywhere. */
function hueOf(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) % 360
  return (hash * 47) % 360
}

function Monogram({ host, className }: { host: string; className?: string }) {
  const hue = hueOf(host)
  return (
    <span
      aria-hidden
      style={{
        background: `color-mix(in oklab, oklch(0.48 0.09 ${hue}) 22%, transparent)`,
        color: `oklch(0.78 0.09 ${hue})`,
      }}
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold uppercase",
        className,
      )}
    >
      {host.slice(0, 1)}
    </span>
  )
}

/** The card's footer actions, split out so the copy state stays local to them. */
function CardActions({ href }: { href: string }) {
  const [copied, setCopied] = React.useState(false)

  const copy = () => {
    navigator.clipboard.writeText(href).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () =>
        toast.error("Could not reach the clipboard. Select the link and copy it by hand."),
    )
  }

  return (
    <div className="flex items-center gap-1 border-t border-border pt-1.5">
      <Button size="xs" variant="ghost" onClick={copy}>
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        {copied ? "Copied" : "Copy link"}
      </Button>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        Open
        <ArrowUpRight className="size-3" />
      </a>
    </div>
  )
}

function PreviewBody({
  href,
  index,
  sources,
}: {
  href: string
  index?: number
  sources?: CitationSource[]
}) {
  const host = hostOf(href)
  const candidates = sources ?? []
  const primary = candidates.length ? primaryCitation(candidates) : undefined
  /*
   * The card's own link is the one the reader is hovering, so the alternates are
   * every OTHER candidate — newest first, matching the link's own choice.
   */
  const alternates = candidates
    .slice(0, -1)
    .reverse()
    .filter((source, position, all) => all.findIndex((s) => s.url === source.url) === position)
    .slice(0, 3)

  return (
    <div className="flex flex-col gap-2 p-2.5">
      <div className="flex items-start gap-2">
        <Monogram host={host} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-medium">{host}</span>
            {index !== undefined && (
              <span className={cn(CITATION_CHIP_CLASS, "shrink-0")}>{index}</span>
            )}
          </div>
          <div className="truncate text-[11px] text-muted-foreground/70">{pathOf(href)}</div>
        </div>
      </div>

      {primary?.title ? (
        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{primary.title}</p>
      ) : null}

      {alternates.length > 0 && (
        <div className="border-t border-border pt-2">
          {/*
            Said plainly rather than hidden: the model numbered each search from
            one, so a bare [3] genuinely has several possible homes in a long turn.
          */}
          <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
            Also numbered {index} in this turn
          </div>
          <div className="flex flex-col gap-0.5">
            {alternates.map((source) => (
              <a
                key={source.url}
                href={source.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded px-1 py-0.5 transition-colors hover:bg-accent"
              >
                <Monogram host={hostOf(source.url)} className="size-4 rounded text-[9px]" />
                <span className="truncate text-[11px] text-muted-foreground">
                  {hostOf(source.url)}
                </span>
              </a>
            ))}
          </div>
        </div>
      )}

      <CardActions href={href} />
    </div>
  )
}

/**
 * Wraps an anchor in a hover card. The anchor itself stays the trigger, so
 * clicking, middle-clicking and keyboard focus behave exactly as a link should.
 */
export function LinkPreview({
  href,
  index,
  sources,
  className,
  children,
}: {
  href: string
  index?: number
  sources?: CitationSource[]
  className?: string
  children: React.ReactNode
}) {
  return (
    <HoverCard>
      <HoverCardTrigger
        // The trigger owns both timings in base-ui (Root only owns open state).
        delay={150}
        closeDelay={100}
        render={
          <a
            href={href}
            target="_blank"
            // noreferrer as well as noopener: the destination should not learn
            // where the click came from, and reverse-tabnabbing is not the only
            // concern.
            rel="noopener noreferrer"
            className={className}
          />
        }
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent className="w-80 p-0" side="top" align="start">
        <PreviewBody href={href} index={index} sources={sources} />
      </HoverCardContent>
    </HoverCard>
  )
}
