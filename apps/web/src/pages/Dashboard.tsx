import { useMemo, useState } from "react"
import { Activity, DollarSign, Zap } from "lucide-react"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { TokenChart } from "@/components/token-chart"
import { RangeSelector } from "@/components/range-selector"
import { UsageByModelTable } from "@/components/usage-by-model-table"
import { UsageByUserTable } from "@/components/usage-by-user-table"
import { RecentRequestsDataTable } from "@/components/recent-requests-table"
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

export default function Dashboard() {
  const [range, setRange] = useState<UsageRange>("days")
  const { data: me } = useMe()
  const isAdmin = me?.role === "admin"

  const { data, isLoading, isError } = useAnalytics(range, isAdmin)
  // The log is capped at the newest 200 rows for the selected range; the API
  // supports paging beyond that if the log needs to grow later.
  const { data: requestPage, isLoading: reqLoading, isError: reqError } = useRequests(range, 1, 200)

  const series = useMemo(
    () =>
      (data?.series ?? []).map((point: any) => ({
        day: formatBucket(point.bucket, range),
        cost: point.cost,
        tokens: point.input + point.output,
      })),
    [data, range],
  )

  const totals = data?.totals
  const byModel = data?.byModel ?? []
  const byUser = data?.byUser ?? []

  return (
    <div>
      {/* Headline cards — all follow the selected range */}
      <div className="mb-6 grid grid-cols-1 gap-4 *:data-[slot=card]:bg-gradient-to-t *:data-[slot=card]:from-primary/5 *:data-[slot=card]:to-card *:data-[slot=card]:shadow-xs @xl/main:grid-cols-3 dark:*:data-[slot=card]:bg-card">
        <StatCard
          label="Cost"
          value={isLoading ? undefined : `$${(totals?.cost ?? 0).toFixed(4)}`}
          error={isError}
          footerTitle="Aggregate spend"
          footerNote="Across all providers and models"
          icon={<DollarSign className="size-4" />}
        />
        <StatCard
          label="Requests"
          value={isLoading ? undefined : formatNumber(totals?.requests ?? 0)}
          error={isError}
          footerTitle="Requests routed"
          footerNote="Completed gateway calls in range"
          icon={<Activity className="size-4" />}
        />
        <StatCard
          label="Tokens"
          value={isLoading ? undefined : formatNumber(totals?.tokens ?? 0)}
          error={isError}
          footerTitle="Input + output"
          footerNote="Cache tokens are reported per model and user"
          icon={<Zap className="size-4" />}
        />
      </div>

      {!isLoading && (totals?.unpriced ?? 0) > 0 && (
        <p className="mb-6 text-sm text-muted-foreground">
          {totals?.unpriced} request{totals?.unpriced === 1 ? "" : "s"} in this range had no
          models.dev price and {totals?.unpriced === 1 ? "is" : "are"} excluded from the Cost total.
        </p>
      )}

      <div className="mb-6">
        <RangeSelector value={range} onChange={setRange} />
      </div>

      {/* Graphs */}
      <div className="mb-8 grid gap-4 lg:grid-cols-2">
        <TokenChart
          title="Cost"
          description="Spend per bucket in the selected range"
          empty={series.length === 0}
          loading={isLoading}
          data={series}
          config={{ cost: { label: "Cost", color: "var(--primary)" } }}
          series={[{ key: "cost", fillId: "fillCost" }]}
        />
        <TokenChart
          title="Tokens"
          description="Input + output tokens per bucket"
          empty={series.length === 0}
          loading={isLoading}
          data={series}
          config={{ tokens: { label: "Tokens", color: "var(--chart-2)" } }}
          series={[{ key: "tokens", fillId: "fillTokens" }]}
        />
      </div>

      {/* Per-model breakdown */}
      <h3 className="mb-4 text-lg font-semibold">Usage by Model</h3>
      <div className="mb-8">
        <UsageByModelTable rows={byModel} loading={isLoading} />
      </div>

      {/* Per-user breakdown — admin only; the API omits it entirely otherwise */}
      {isAdmin && (
        <>
          <h3 className="mb-4 text-lg font-semibold">Usage by User</h3>
          <div className="mb-8">
            <UsageByUserTable rows={byUser} loading={isLoading} />
          </div>
        </>
      )}

      {/* Request log */}
      <h3 className="mb-4 text-lg font-semibold">Request Log</h3>
      <RecentRequestsDataTable
        data={(requestPage?.items ?? []) as any}
        loading={reqLoading}
        error={reqError}
      />
    </div>
  )
}

function StatCard({
  label,
  value,
  icon,
  error,
  footerTitle,
  footerNote,
}: {
  label: string
  value?: string
  icon: React.ReactNode
  error?: boolean
  footerTitle: string
  footerNote: string
}) {
  return (
    <Card className="@container/card">
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        {value !== undefined ? (
          <CardTitle className="text-2xl font-semibold tabular-nums @[250px]/card:text-3xl">
            {value}
          </CardTitle>
        ) : error ? (
          <CardTitle className="text-2xl font-semibold tabular-nums text-muted-foreground @[250px]/card:text-3xl">
            —
          </CardTitle>
        ) : (
          <Skeleton className="h-8 w-24" />
        )}
        <CardAction>
          <Badge variant="outline">
            {icon}
            {label}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardFooter className="flex-col items-start gap-1.5 text-sm">
        <div className="line-clamp-1 flex gap-2 font-medium">{footerTitle}</div>
        <div className="text-muted-foreground">{footerNote}</div>
      </CardFooter>
    </Card>
  )
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
