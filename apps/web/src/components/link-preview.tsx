import * as React from "react"
import { ArrowUpRight, Check, Copy } from "lucide-react"

import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useQuery } from "@tanstack/react-query"
import { useIsMobile } from "@/hooks/use-mobile"
import api from "@/lib/api"
import { primaryCitation, type CitationSource } from "@/lib/citations"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"

/**
 * A link with a preview card, and the citation chip that uses it.
 *
 * The card is built from the link itself plus whatever the turn's search results said about it, and -
 * once the card is OPENED - from the page's own `og:image` and title, asked of OUR API.
 *
 * Lazy is the whole design. A preview that fetched on render would turn a transcript full of links into
 * a burst of outbound requests as soon as it painted, each one telling a site the reader had loaded the
 * page; asking only when a card opens keeps the cost proportional to curiosity. The thumbnail is
 * proxied by the gateway (`/api/link-preview/image`), so no host learns the reader's address or Referer
 * from a hover, and the bytes are cached once for every reader.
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

/**
 * The site's own icon, with the monogram as its fallback.
 *
 * The fallback is not decoration: `/favicon.ico` does not exist on plenty of sites, and a broken image
 * box beside a title reads as a bug rather than as a missing icon.
 */
export function SiteIcon({ href, icon, className }: { href: string; icon?: string | null; className?: string }) {
  const [failed, setFailed] = React.useState(false)
  const host = hostOf(href)
  if (!icon || failed) return <Monogram host={host} className={cn("size-4 rounded", className)} />
  return (
    <img
      src={`/api${icon}`}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setFailed(true)}
      className={cn("size-4 shrink-0 rounded object-contain", className)}
    />
  )
}

/**
 * The site's favicon, fetched by host rather than by reading the whole page.
 *
 * Used where an icon is needed for EVERY reference (the stacked card and the drawer rows) and a
 * preview request per row would be wasteful. The public route folds the host into a DuckDuckGo icon
 * URL; a missing icon falls back to the same monogram `SiteIcon` uses.
 */
export function SiteFavicon({ href, className }: { href: string; className?: string }) {
  const [failed, setFailed] = React.useState(false)
  const host = hostOf(href)
  if (failed) return <Monogram host={host} className={cn("size-4 rounded", className)} />
  return (
    <img
      src={`/api/link-preview/favicon?url=${encodeURIComponent(href)}`}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setFailed(true)}
      className={cn("size-4 shrink-0 rounded object-contain", className)}
    />
  )
}

/**
 * The page's `og:image`, in a fixed 16:9 box.
 *
 * `bg-muted` shows through while it loads, and the box is rendered even before the preview arrives, so
 * the card does not jump as the picture lands. A failed image is hidden rather than left as a broken
 * box: plenty of pages publish an `og:image` that no longer resolves.
 */
export function PreviewThumbnail({ src, className }: { src?: string | null; className?: string }) {
  const [failed, setFailed] = React.useState(false)
  if (!src || failed) return null
  return (
    <img
      src={`/api${src}`}
      alt=""
      referrerPolicy="no-referrer"
      loading="lazy"
      onError={() => setFailed(true)}
      className={cn("aspect-[16/9] w-full rounded-md bg-muted object-cover", className)}
    />
  )
}

/** The card's footer actions, split out so the copy state stays local to them. */
export function CardActions({
  href,
  className,
  openLabel = "Open",
}: {
  href: string
  className?: string
  openLabel?: string
}) {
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
    /*
     * Right-aligned, no divider: the card is a preview of a page, not a form, and a rule across it made
     * a two-button footer look like a section boundary. Both actions are BUTTONS - `Open` renders as an
     * anchor so middle-click and keyboard still work, but it wears the same shape as `Copy link`
     * instead of reading as a second underlined link under a URL that is already one.
     */
    <div className={cn("flex items-center justify-end gap-1.5", className)}>
      <Button size="xs" variant="ghost" onClick={copy}>
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy link"}
      </Button>
      <Button
        size="xs"
        variant="outline"
        render={<a href={href} target="_blank" rel="noopener noreferrer" />}
      >
        {openLabel}
        <ArrowUpRight />
      </Button>
    </div>
  )
}

/**
 * The page's own preview, fetched when the card is opened.
 *
 * `staleTime` for an hour: a page's social image is not something that changes between two hovers, and
 * a card that refetched on every open would pay the round trip each time.
 */
export interface PagePreview {
  title: string | null
  description: string | null
  /** Signed same-origin paths, so an `<img>` needs no Authorization header. */
  image: string | null
  icon: string | null
}

export function usePagePreview(href: string, enabled: boolean) {
  const { data, isLoading } = useQuery({
    queryKey: ["link-preview", href],
    queryFn: () =>
      api.get("/link-preview", { params: { url: href } }).then((response) => response.data.data as PagePreview),
    enabled,
    staleTime: 60 * 60_000,
    retry: false,
  })
  // A cached preview paints immediately; only the first open of a URL has a loading phase.
  return { preview: data, loading: isLoading }
}

/**
 * The card while its page is being fetched.
 *
 * The same blocks the real card will paint - thumbnail, icon, title, host/url and actions - so the
 * card does not open empty and then jump to a different height. Both card variants render this, which
 * is what makes the placeholder apply to the WHOLE hover card rather than only the image.
 */
export function LinkPreviewSkeleton({ actions = true }: { actions?: boolean }) {
  return (
    <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading link preview">
      <Skeleton className="aspect-[16/9] w-full rounded-md" />
      <div className="flex items-start gap-2">
        <Skeleton className="mt-0.5 size-4 shrink-0 rounded" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-2.5 w-1/3" />
          <Skeleton className="h-2.5 w-full" />
        </div>
      </div>
      {actions ? (
        <div className="flex justify-end gap-1.5">
          <Skeleton className="h-7 w-20" />
          <Skeleton className="h-7 w-14" />
        </div>
      ) : null}
    </div>
  )
}

/**
 * The card's whole body, exported because the chat's source list owns its own trigger (a scroll target,
 * and on a phone a first tap that opens the card rather than navigating) while it should paint the SAME
 * card. Two hand-written bodies is how the source rows ended up without a thumbnail: the preview was
 * added to one of them.
 */
export function LinkPreviewBody({
  href,
  index,
  sources,
  opened,
}: {
  href: string
  index?: number
  sources?: CitationSource[]
  /** The card is visible: the only moment a page is allowed to be fetched. */
  opened: boolean
}) {
  const host = hostOf(href)
  const { preview, loading } = usePagePreview(href, opened)
  const candidates = sources ?? []
  const primary = candidates.length ? primaryCitation(candidates) : undefined

  if (loading) {
    return (
      <div className="p-2.5">
        <LinkPreviewSkeleton actions />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 p-2.5">
      {/*
        The page's own thumbnail, when it has one. `no-referrer` is belt and braces on a proxied path,
        and the aspect ratio is fixed so a tall image cannot grow the card under the pointer.
      */}
      <PreviewThumbnail src={preview?.image} />
      <div className="flex items-start gap-2 text-left">
        <SiteIcon href={href} icon={preview?.icon} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          {/* Title, then description, then the URL - all sharing the title's left edge. */}
          <div className="flex items-start gap-1.5">
            <p className="min-w-0 flex-1 break-words text-xs font-medium leading-relaxed [overflow-wrap:anywhere]">
              {preview?.title || primary?.title || host}
            </p>
            {index !== undefined && (
              <span className={cn(CITATION_CHIP_CLASS, "shrink-0")}>{index}</span>
            )}
          </div>
          {preview?.description ? (
            <p className="mt-1 line-clamp-2 break-words text-[11px] leading-relaxed text-muted-foreground/70 [overflow-wrap:anywhere]">
              {preview.description}
            </p>
          ) : null}
          <p className="mt-1 truncate text-[11px] leading-relaxed text-muted-foreground/60" title={href}>
            {href}
          </p>
        </div>
      </div>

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
  onActivate,
  openOnTap,
}: {
  href: string
  index?: number
  sources?: CitationSource[]
  className?: string
  children: React.ReactNode
  /**
   * Extra click handling on the anchor.
   *
   * A citation chip uses it to jump to its row in the source list instead of leaving the page - but a
   * modifier click must still open the URL, so the handler is given the event and decides. `noreferrer`
   * stays regardless.
   */
  onActivate?: (event: React.MouseEvent<HTMLAnchorElement>) => void
  /**
   * On a phone, the first tap opens the card instead of following the link.
   *
   * Set by a citation chip: a chip is not a destination, it is an aside, and a tap that navigated away
   * from the answer (or scrolled the transcript out from under the reader's thumb) was the one thing a
   * chip could not usefully do. An ordinary prose link is left alone - a tap on a link must go where it
   * says, or every link in a reply needs two taps.
   */
  openOnTap?: boolean
}) {
  /*
   * `open` is controlled here rather than left to the trigger, because the card's own body needs to
   * know whether it is visible: the page is fetched only once the card opens.
   */
  const [open, setOpen] = React.useState(false)
  const isMobile = useIsMobile()

  return (
    <HoverCard open={open} onOpenChange={setOpen}>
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
            onClick={(event) => {
              // Modifier and middle clicks keep the browser's own behaviour (open the URL).
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
              // A tap cannot hover, so the card is opened by the tap itself on a phone.
              if (openOnTap && isMobile) {
                event.preventDefault()
                setOpen(true)
                return
              }
              onActivate?.(event)
            }}
          />
        }
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent className="w-80 overflow-hidden p-0" side="top" align="start">
        <LinkPreviewBody href={href} index={index} sources={sources} opened={open} />
      </HoverCardContent>
    </HoverCard>
  )
}
