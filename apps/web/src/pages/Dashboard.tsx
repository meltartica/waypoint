import { useMemo, useRef, useState } from "react"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import { StatStrip, Stat } from "@/components/stat-strip"
import { TokenChart } from "@/components/token-chart"
import { RangeSelector } from "@/components/range-selector"
import { UsageByModelTable } from "@/components/usage-by-model-table"
import { UsageByUserTable } from "@/components/usage-by-user-table"
import { RecentRequestsDataTable } from "@/components/recent-requests-table"
import { PromptCacheCard } from "@/components/prompt-cache-card"
import { useAnalytics, useMe, useRequests, type UsageRange } from "@/hooks/useApi"

function formatBucket(bucket: string, range: UsageRange): string {
  if (range === "total") return "Total"
  const date = new Date(bucket)
  if (range === "hours") {
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
  }
  if (range === "months") {
    return date.toLocaleDateString(undefined, { month: "short", year: "numeric" })
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

/**
 * The usage surface. Every number on the page is derived from the same request
 * rows, so the page is one stack of sections over one range: the range selector
 * scopes all of them and lives on the page-title row rather than in a section of
 * its own.
 */
export default function Dashboard() {
  const [range, setRange] = useState<UsageRange>("days")
  const { data: me } = useMe()
  const isAdmin = me?.role === "admin"

  // Both queries keep the previous range's payload while the next one loads
  // (see useApi), so switching ranges updates the numbers in place instead of
  // blanking every figure, chart and table.
  const { data, isLoading, isFetching, isError } = useAnalytics(range, isAdmin)
  // The log is capped at the newest 200 rows for the selected range; the API
  // supports paging beyond that if the log needs to grow later.
  const {
    data: requestPage,
    isLoading: reqLoading,
    isError: reqError,
  } = useRequests(range, 1, 200)

  // The payload on screen lags the selector while a new range is in flight, so
  // bucket labels must follow the range the data was fetched for — otherwise
  // day buckets would briefly be relabelled as months (or vice versa).
  const payloadRange = useRef<UsageRange>(range)
  if (!isFetching) payloadRange.current = range

  const series = useMemo(
    () =>
      (data?.series ?? []).map((point: any) => ({
        day: formatBucket(point.bucket, payloadRange.current),
        cost: point.cost,
        tokens: point.input + point.output,
      })),
    [data, range],
  )

  const totals = data?.totals
  const byModel = data?.byModel ?? []
  const byUser = data?.byUser ?? []

  return (
    <div className="w-full space-y-8">
      {/* The range scopes every section below, so it belongs on the page-title
          row rather than in a section of its own. The spinner marks an in-flight
          refetch while the previous range's numbers stay on screen.

          On a phone the title row already holds the menu button, the page name
          and the bell: four range tabs there left the title truncated to "Over".
          So the slot keeps it from `sm` up, and the copy below carries it on a
          narrow screen. Two instances of one presentational component sharing
          the page's state, not two sources of truth. */}
      <PageHeaderActions>
        <div className="hidden items-center gap-2 sm:flex">
          <RangeSelector value={range} onChange={setRange} />
          {isFetching && <Spinner className="size-4 text-muted-foreground" />}
        </div>
      </PageHeaderActions>

      <div className="flex items-center gap-2 sm:hidden">
        <RangeSelector value={range} onChange={setRange} />
        {isFetching && <Spinner className="size-4 text-muted-foreground" />}
      </div>

      <Section>
        <SectionHeader title="Overview" />
        <StatStrip columns={4}>
          <Stat
            label="Cost"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                `$${(totals?.cost ?? 0).toFixed(4)}`
              )
            }
          />
          <Stat
            label="Requests"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                formatNumber(totals?.requests ?? 0)
              )
            }
          />
          <Stat
            label="Tokens"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                formatNumber(totals?.tokens ?? 0)
              )
            }
          />
          {/* Cache tokens are recorded per request and were never shown, so the
              one number that explains a falling cost-per-token was invisible.
              The share of prompt tokens it used to carry as a hint is gone: it
              was the only card with a second line, so the four figures stopped
              reading as a set, and it was the text that set the 140px card
              floor. The share is still available where it belongs, on the
              Prompt cache section below. */}
          <Stat
            label="Cache read"
            value={
              isLoading ? (
                <Skeleton className="h-6 w-20" />
              ) : isError ? (
                "-"
              ) : (
                formatNumber(totals?.cacheReadTokens ?? 0)
              )
            }
          />
        </StatStrip>

        {/* An exclusion, not a warning: it says why the Cost figure is smaller
            than the request count implies. */}
        {!isLoading && !isError && (totals?.unpriced ?? 0) > 0 && (
          <SectionNote>
            {totals?.unpriced} request{totals?.unpriced === 1 ? "" : "s"} in this range had no
            models.dev price and {totals?.unpriced === 1 ? "is" : "are"} excluded from the Cost
            total.
          </SectionNote>
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Usage over time"
          description="Cost and tokens per bucket."
        />
        <div className="grid gap-4 lg:grid-cols-2">
          <TokenChart
            title="Cost"
            description="Spend per bucket in the selected range"
            empty={series.length === 0}
            loading={isLoading}
            data={series}
            config={{ cost: { label: "Cost", color: "var(--primary)" } }}
            series={[{ key: "cost" }]}
          />
          <TokenChart
            title="Tokens"
            description="Input + output tokens per bucket"
            empty={series.length === 0}
            loading={isLoading}
            data={series}
            config={{ tokens: { label: "Tokens", color: "var(--chart-2)" } }}
            series={[{ key: "tokens" }]}
          />
        </div>
      </Section>

      {/* What the gateway answered itself, right below what it spent. It brings
          its own Section, which is also the container-query host its stat strip
          sizes itself against. */}
      <PromptCacheCard />

      <Section>
        <SectionHeader title="Usage by model" />
        <UsageByModelTable rows={byModel} loading={isLoading} />
      </Section>

      {/* Per-user breakdown — admin only; the API omits it entirely otherwise */}
      {isAdmin && (
        <Section>
          <SectionHeader title="Usage by user" />
          <UsageByUserTable rows={byUser} loading={isLoading} />
        </Section>
      )}

      <Section>
        <SectionHeader
          title="Request log"
          description="The newest 200 requests in this range."
        />
        <RecentRequestsDataTable
          data={(requestPage?.items ?? []) as any}
          loading={reqLoading}
          error={reqError}
        />
      </Section>
    </div>
  )
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
