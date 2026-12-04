import * as React from "react"
import { cn } from "@/lib/utils"

/**
 * A page is a stack of these, one per question the page answers.
 *
 * The app header already prints the page name, so a page must NOT repeat it in
 * an `<h1>`. What belongs here is the *section* title: the part of the page you
 * are looking at ("Roles", "Request log"). Before this existed each page invented
 * its own heading level, margin and description width, which is what made two
 * pages showing the same kind of thing look different.
 *
 * Containment is deliberately NOT part of `Section`. A section holds content; a
 * `Card` or the shared `DataTable` (which draws its own border) holds the frame.
 * Putting a table inside a `Card` is what produced the card-in-card look on the
 * Users page, so the rule is: one frame per section, at most.
 *
 * A section is also a CONTAINER QUERY host (`@container/section`). The page
 * width is the wrong question for anything sitting inside a section: the same
 * page at the same viewport shows one column in a narrow pane and two in a wide
 * one, because the sidebar is open or collapsed. `@container/main` was already the
 * host for the page frame, but nothing inside a section could query it and stay
 * honest once a section stops spanning the full width. Every responsive grid in
 * this app should size itself against this box, not against the viewport.
 */
export function Section({ className, ...props }: React.ComponentProps<"section">) {
  return <section className={cn("@container/section space-y-4", className)} {...props} />
}

export function SectionHeader({
  title,
  description,
  meta,
  actions,
  className,
}: {
  title: React.ReactNode
  /** One sentence. A paragraph belongs in the docs, not on the page. */
  description?: React.ReactNode
  /** A quiet right-aligned figure ("5 of 11 connected"). */
  meta?: React.ReactNode
  actions?: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-4 gap-y-2",
        className,
      )}
    >
      <div className="min-w-0 space-y-1">
        <h2 className="text-lg font-semibold tracking-tight text-balance">{title}</h2>
        {description ? (
          <p className="max-w-3xl text-sm/relaxed text-muted-foreground text-pretty">{description}</p>
        ) : null}
      </div>
      {meta || actions ? (
        <div className="flex shrink-0 items-center gap-2 empty:hidden">
          {meta ? <span className="text-sm text-muted-foreground tabular-nums">{meta}</span> : null}
          {actions}
        </div>
      ) : null}
    </div>
  )
}

/**
 * A quiet line under a section: a caveat that applies to the whole section.
 *
 * Not a `Card` and not an alert. A card around one sentence reads as a thing to
 * interact with, and an alert for a permanent note ("prices come from
 * models.dev") trains people to ignore alerts.
 */
export function SectionNote({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      className={cn("max-w-3xl text-xs/relaxed text-muted-foreground text-pretty", className)}
      {...props}
    />
  )
}
