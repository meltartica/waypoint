import { useMemo } from "react"
import { useTokenUsage, useRecentRequests } from "@/hooks/useApi"
import {
  Activity,
  DollarSign,
  Zap,
  TrendingDown,
} from "lucide-react"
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
import { RecentRequestsDataTable } from "@/components/recent-requests-table"

export default function Dashboard() {
  const { data: usage, isLoading: usageLoading, isError: usageError } = useTokenUsage()
  const { data: requests, isLoading: reqLoading, isError: reqError } = useRecentRequests()

  const daily = useMemo(() => {
    const logs: any[] = usage?.logs ?? []
    const byMonth = new Map<string, { key: string; input: number; output: number; saved: number }>()
    for (const log of logs) {
      const d = new Date(log.timestamp)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
      const cur = byMonth.get(key) ?? {
        key,
        input: 0,
        output: 0,
        saved: 0,
      }
      cur.input += log.inputTokens
      cur.output += log.outputTokens
      cur.saved += log.savedTokens
      byMonth.set(key, cur)
    }
    return Array.from(byMonth.values())
      .map((m) => ({
        ...m,
        day: new Date(`${m.key}-01`).toLocaleDateString(undefined, { month: "short" }),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : 1))
  }, [usage])

  return (
    <div>
      {/* Stats cards */}
      <div className="grid grid-cols-1 gap-4 mb-8 *:data-[slot=card]:bg-gradient-to-t *:data-[slot=card]:from-primary/5 *:data-[slot=card]:to-card *:data-[slot=card]:shadow-xs @xl/main:grid-cols-2 @5xl/main:grid-cols-4 dark:*:data-[slot=card]:bg-card">
        <StatCard
          label="Input Tokens"
          value={usageLoading ? undefined : formatNumber(usage?.totals?.inputTokens ?? 0)}
          error={usageError}
          footerTitle="Tokens sent to providers"
          footerNote="Total input across all requests"
          icon={<Activity className="size-4" />}
        />
        <StatCard
          label="Output Tokens"
          value={usageLoading ? undefined : formatNumber(usage?.totals?.outputTokens ?? 0)}
          error={usageError}
          footerTitle="Tokens returned by providers"
          footerNote="Total output across all requests"
          icon={<Zap className="size-4" />}
        />
        <StatCard
          label="Tokens Saved"
          value={usageLoading ? undefined : formatNumber(usage?.totals?.savedTokens ?? 0)}
          error={usageError}
          footerTitle="Saved via compression"
          footerNote="Tokens cut by the compression pipeline"
          icon={<TrendingDown className="size-4" />}
        />
        <StatCard
          label="Total Cost"
          value={usageLoading ? undefined : `$${(usage?.totals?.cost ?? 0).toFixed(4)}`}
          error={usageError}
          footerTitle="Aggregate spend"
          footerNote="Across all providers and models"
          icon={<DollarSign className="size-4" />}
        />
      </div>

      {/* Charts */}
      <div className="grid gap-4 mb-8 lg:grid-cols-2">
        <TokenChart
          title="Tokens Used"
          description="Input and output tokens per month"
          empty={daily.length === 0}
          loading={usageLoading}
          data={daily.map((d) => ({ day: d.day, input: d.input, output: d.output }))}
          config={{
            input: { label: "Input", color: "var(--primary)" },
            output: { label: "Output", color: "var(--chart-2)" },
          }}
          series={[
            { key: "input", fillId: "fillInput" },
            { key: "output", fillId: "fillOutput" },
          ]}
        />
        <TokenChart
          title="Tokens Saved"
          description="Tokens saved by compression per month"
          empty={daily.length === 0}
          loading={usageLoading}
          data={daily.map((d) => ({ day: d.day, saved: d.saved }))}
          config={{
            saved: { label: "Saved", color: "var(--primary)" },
          }}
          series={[{ key: "saved", fillId: "fillSaved" }]}
        />
      </div>

      {/* Recent requests */}
      <h3 className="text-lg font-semibold mb-4">Recent Requests</h3>
      <RecentRequestsDataTable
        data={(requests ?? []) as any}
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
        <div className="line-clamp-1 flex gap-2 font-medium">
          {footerTitle}
        </div>
        <div className="text-muted-foreground">
          {footerNote}
        </div>
      </CardFooter>
    </Card>
  )
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
