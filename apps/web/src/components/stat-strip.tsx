import * as React from "react"

import { cn } from "@/lib/utils"

/*
 * Container first, viewport never.
 *
 * The breakpoints used to be `sm:` on the assumption that a page is the width of
 * the window. It is not: the console sidebar takes 288px, so a 1440px window
 * gives the content 1105px, and `sm:grid-cols-4` decided four columns from a
 * 640px viewport while the box it was laying out was EITHER 352px (sidebar open)
 * or 640px (sidebar collapsed). Measured at 640px: four cards of 140px holding
 * the "49.2% of prompt tokens · 0 written" hint - three characters per line
 * against a 121px card. That is the "crammed" report.
 *
 * Every column count is therefore a query against the strip's OWN width.
 *
 * The ladder is SYMMETRIC: a row is only ever 1xN or 2x2, never a partial row.
 * With N columns the breakpoints are spaced so that each step lands exactly when
 * the next arrangement has wider cards than the current one would:
 *
 *   - 2 columns holds a 16rem (256px) strip: two 120px cards.
 *   - 3 columns needs at least 2x2's card width, so it cannot start before
 *     32rem (512px). At 45rem (720px) the three cards are 229px, which is
 *     already wider than the 232px a fourth card would get at 46rem - so the
 *     fourth column is not yet worth taking.
 *   - 4 columns starts at 45rem, where four cards are 165px and the row is
 *     whole. There is deliberately no intervening 3-column state for a
 *     four-figure strip: 3-across leaves an orphan on a row of its own, which
 *     is the asymmetry being avoided.
 *
 * Below 256px one column is correct: a 140px card is not a smaller card, it is
 * a different, worse object.
 */
const COLUMN_RULES = {
  2: "@min-[16rem]/section:grid-cols-2",
  3: "@min-[32rem]/section:grid-cols-3",
  4: "@min-[16rem]/section:grid-cols-2 @min-[45rem]/section:grid-cols-4",
} as const

/**
 * A row of headline numbers, one card each.
 *
 * They were a single bordered strip, on the reasoning that numbers read together
 * should share one frame. In practice each figure is a separate reading (one
 * total, one count, one share) and the frame around all of them made them look
 * like one measurement with four parts. Separate cards, and the gap between them
 * is what says where one number stops and the next starts.
 *
 * Kept as a pair of helpers rather than four hand-written cards so the label and
 * value rhythm is identical everywhere a figure is quoted.
 */
export function StatStrip({
  columns = 4,
  className,
  children,
}: {
  columns?: 2 | 3 | 4
  className?: string
  children: React.ReactNode
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-1 gap-4",
        COLUMN_RULES[columns],
        className,
      )}
    >
      {children}
    </dl>
  )
}

/** One number card. Pair `label` with a preformatted `value`. */
export function Stat({
  label,
  value,
  hint,
  className,
}: {
  label: React.ReactNode
  value: React.ReactNode
  hint?: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-card px-4 py-3 shadow-xs",
        className,
      )}
    >
      <dt className="text-xs text-muted-foreground">{label}</dt>
      {/*
        `break-words` is the floor for a value that is a word rather than a
        figure ("Unavailable"): numbers already wrap at their own separators, but
        a single long token would otherwise push the card's own border out and
        the overflow would only be visible as a clipped word.
      */}
      <dd className="mt-1 text-2xl font-semibold tabular-nums break-words">{value}</dd>
      {hint ? <dd className="mt-1 text-xs/relaxed text-muted-foreground text-pretty">{hint}</dd> : null}
    </div>
  )
}
