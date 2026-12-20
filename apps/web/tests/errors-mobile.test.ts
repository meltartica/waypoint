/**
 * Mobile status cards on the Errors page stay compact in two columns without
 * dropping fields or the vertical tone bar.
 */
import { readFileSync } from "node:fs"
import { describe, expect, test } from "bun:test"

const page = readFileSync("apps/web/src/pages/Errors.tsx", "utf8")

describe("errors page status cards", () => {
  test("uses a compact two-column grid and smaller mobile typography", () => {
    expect(page).toContain(
      'className="grid grid-cols-2 gap-2 sm:grid-cols-2 sm:gap-3 lg:grid-cols-3"',
    )
    expect(page).toContain(
      'className="flex min-w-0 items-stretch gap-2 rounded-xl border bg-card p-3 sm:gap-3 sm:p-4"',
    )
    expect(page).toContain("text-lg font-semibold leading-none tabular-nums sm:text-2xl")
    expect(page).toContain(
      'className="shrink-0 text-[10px] capitalize text-muted-foreground sm:text-[11px]"',
    )
    expect(page).toContain(
      'className="mt-1 truncate text-xs text-muted-foreground sm:text-sm"',
    )
    expect(page).toContain(
      'className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px] tabular-nums sm:mt-3 sm:text-xs"',
    )
    expect(page).toContain("TONES[status.category]")
    expect(page).toContain("status.code")
    expect(page).toContain("status.category")
    expect(page).toContain("status.label")
    expect(page).toContain("status.count.toLocaleString()")
    expect(page).toContain("shareLabel(status.share)")
    const rail = readFileSync("apps/web/src/components/outcome-rail.tsx", "utf8")
    expect(page).toContain("import { OUTCOME_TONES as TONES, OutcomeRail } from \"@/components/outcome-rail\"")
    expect(page).toContain("<OutcomeRail series={data?.series ?? []} unit={unit} />")
    expect(page).not.toContain("recharts")
    expect(page).not.toContain("ChartContainer")
    expect(page).not.toContain("totalsOf")
    expect(page).not.toContain("className=\"mt-4 flex flex-wrap gap-x-6 gap-y-2 text-xs\"")
    expect(rail).toContain("OUTCOME_CATEGORIES.map")
  })
})
