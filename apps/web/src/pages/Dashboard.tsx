import { useRef, useState } from "react"
import { Link } from "react-router-dom"
import { ArrowRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader } from "@/components/section"
import { StatStrip, Stat } from "@/components/stat-strip"
import { UsageOverTime } from "@/components/usage-over-time"
import { RangeSelector } from "@/components/range-selector"
import { UsageByModelCards } from "@/components/usage-by-model-cards"
import { UsageByUserCards } from "@/components/usage-by-user-cards"
import { RequestPulse } from "@/components/request-pulse"
import { RecentRequestRows } from "@/components/recent-request-rows"
import { useAnalytics, useMe, useRequests, type UsageRange } from "@/hooks/useApi"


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

  /*
   * The payload on screen lags the selector while a new range is in flight, so the chart's
   * granularity must follow the range the DATA was fetched for - otherwise day buckets would be
   * relabelled as months for a frame.
   */
  const payloadRange = useRef<UsageRange>(range)
  if (!isFetching) payloadRange.current = range
  const seriesUnit: "hour" | "day" | "month" =
    payloadRange.current === "hours" ? "hour" : payloadRange.current === "days" ? "day" : "month";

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

      </Section>

      <Section>
        <SectionHeader title="Usage over time" />
        {/*
          One chart, not two: two bar charts of the same range on different scales asked the reader to
          compare across axes, and neither had y labels to compare with. The metric switch keeps every
          bar on screen on one scale, and the tooltip still reports both numbers.
        */}
        <UsageOverTime
          series={(data?.series ?? []) as any[]}
          loading={isLoading}
          unit={seriesUnit}
        />
      </Section>

      {/* What the gateway answered itself, right below what it spent. It brings
          its own Section, which is also the container-query host its stat strip
          sizes itself against. */}

      <Section>
        <SectionHeader
          title="Models"
          meta={byModel.length > 0 ? `${byModel.length} in range` : undefined}
        />
        {/* Top five as cards; the long tail is one tap away rather than a sideways scroll. */}
        <UsageByModelCards rows={byModel} loading={isLoading} />
      </Section>

      {/* Per-user breakdown — admin only; the API omits it entirely otherwise */}
      {isAdmin && (
        <Section>
          <SectionHeader
            title="Users"
            meta={byUser.length > 0 ? `${byUser.length} in range` : undefined}
          />
          <UsageByUserCards rows={byUser} loading={isLoading} />
        </Section>
      )}

      <Section>
        <SectionHeader
          title="Request log"
          meta="Newest 50"
          actions={
            <Button variant="outline" size="sm" render={<Link to="/requests" />}>
              Details
              <ArrowRight className="size-3.5" />
            </Button>
          }
        />
        {/*
          The newest 50 requests, always - not the selected range. Tokens and cost together, because
          "what just happened" is one question, and a range aggregate above already answers the
          other one.
        */}
        <RequestPulse
          rows={((requestPage?.items ?? []) as any[]).filter((row) => row.provider && row.provider !== "unknown").slice(0, 50)}
          loading={reqLoading}
        />
        {reqError ? (
          <p className="px-1 py-6 text-sm text-muted-foreground">Unable to load requests.</p>
        ) : (
          /*
           * Model, status, when. The full row - tokens, latency, cost, attribution, the error text -
           * is on /requests, which this section is a summary of. Eight columns inside a page that
           * already scrolls is what made the phone layout unreadable.
           */
          <RecentRequestRows
            rows={((requestPage?.items ?? []) as any[]).filter((row) => row.provider && row.provider !== "unknown")}
            loading={reqLoading}
          />
        )}
      </Section>
    </div>
  )
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
