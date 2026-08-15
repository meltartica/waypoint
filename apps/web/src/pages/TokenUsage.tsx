import { useMemo, useState } from "react"
import { useTokenUsage } from "@/hooks/useApi"
import { Activity, Zap, TrendingDown, DollarSign, Inbox } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TokenChart } from "@/components/token-chart"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { providerLabels, toUrlName } from "./Providers"

const RANGES = [
  { label: "7d", days: 7 },
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
]

interface TokenLog {
  id: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  savedTokens: number
  savingPercent: number
  cost: number
  timestamp: string
}

export default function TokenUsage() {
  const [days, setDays] = useState(30)
  const { data, isLoading, isError } = useTokenUsage(days)

  const totals = data?.totals

  const daily = useMemo(() => {
    const logs: TokenLog[] = data?.logs ?? []
    const byDay = new Map<string, { input: number; output: number; saved: number; cost: number }>()
    for (const log of logs) {
      const day = new Date(log.timestamp).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      })
      const cur = byDay.get(day) ?? { input: 0, output: 0, saved: 0, cost: 0 }
      cur.input += log.inputTokens
      cur.output += log.outputTokens
      cur.saved += log.savedTokens
      cur.cost += log.cost
      byDay.set(day, cur)
    }
    return Array.from(byDay.entries())
      .map(([day, v]) => ({ day, ...v }))
      .sort((a, b) => (a.day < b.day ? -1 : 1))
  }, [data])

  return (
    <div>
      <div className="flex gap-1 rounded-lg border p-1 w-fit mb-6">
        {RANGES.map((r) => (
          <Button
            key={r.days}
            variant={days === r.days ? "default" : "ghost"}
            size="sm"
            onClick={() => setDays(r.days)}
          >
            {r.label}
          </Button>
        ))}
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <StatCard
          label="Input Tokens"
          value={isLoading ? undefined : formatNumber(totals?.inputTokens ?? 0)}
          icon={<Activity size={20} />}
          error={isError}
        />
        <StatCard
          label="Output Tokens"
          value={isLoading ? undefined : formatNumber(totals?.outputTokens ?? 0)}
          icon={<Zap size={20} />}
          error={isError}
        />
        <StatCard
          label="Tokens Saved"
          value={isLoading ? undefined : formatNumber(totals?.savedTokens ?? 0)}
          icon={<TrendingDown size={20} />}
          error={isError}
        />
        <StatCard
          label="Total Cost"
          value={isLoading ? undefined : `$${(totals?.cost ?? 0).toFixed(4)}`}
          icon={<DollarSign size={20} />}
          error={isError}
        />
      </div>

      {/* Daily breakdown */}
      <h3 className="text-lg font-semibold mb-4">Daily Usage</h3>
      <div className="grid gap-4 mb-8 lg:grid-cols-2">
        <TokenChart
          title="Tokens Used"
          description="Input and output tokens per day"
          empty={daily.length === 0}
          loading={isLoading}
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
          description="Tokens saved by compression per day"
          empty={daily.length === 0}
          loading={isLoading}
          data={daily.map((d) => ({ day: d.day, saved: d.saved }))}
          config={{
            saved: { label: "Saved", color: "var(--primary)" },
          }}
          series={[{ key: "saved", fillId: "fillSaved" }]}
        />
      </div>

      {/* Logs */}
      <h3 className="text-lg font-semibold mb-4">Request Logs</h3>
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Provider</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Input</TableHead>
                <TableHead className="text-right">Output</TableHead>
                <TableHead className="text-right">Saved</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Time</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <TableRow key={i}>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-10 ml-auto" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-10 ml-auto" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-10 ml-auto" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-12 ml-auto" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-16 ml-auto" /></TableCell>
                  </TableRow>
                ))
              ) : isError ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                    Unable to load usage data
                  </TableCell>
                </TableRow>
              ) : (data?.logs ?? []).length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7}>
                    <Empty className="border-0">
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <Inbox />
                        </EmptyMedia>
                        <EmptyTitle>No usage yet</EmptyTitle>
                        <EmptyDescription>
                          Request logs will appear here once traffic flows through the gateway.
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  </TableCell>
                </TableRow>
              ) : (
                (data?.logs ?? []).map((log: TokenLog) => {
                  const urlName = toUrlName(log.provider)
                  return (
                    <TableRow key={log.id}>
                      <TableCell>
                        {providerLabels[urlName] ?? log.provider}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {log.model}
                      </TableCell>
                      <TableCell className="text-right">{formatNumber(log.inputTokens)}</TableCell>
                      <TableCell className="text-right">{formatNumber(log.outputTokens)}</TableCell>
                      <TableCell className="text-right">
                        {log.savedTokens > 0 ? (
                          <Badge variant="outline">{formatNumber(log.savedTokens)}</Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">${log.cost.toFixed(4)}</TableCell>
                      <TableCell className="text-right whitespace-nowrap text-muted-foreground">
                        {new Date(log.timestamp).toLocaleString(undefined, {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </TableCell>
                    </TableRow>
                  )
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  )
}

function StatCard({
  label,
  value,
  icon,
  error,
}: {
  label: string
  value?: string
  icon: React.ReactNode
  error?: boolean
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">
          {label}
        </CardTitle>
        <span className="text-muted-foreground">{icon}</span>
      </CardHeader>
      <CardContent>
        {value !== undefined ? (
          <div className="text-2xl font-bold">{value}</div>
        ) : error ? (
          <div className="text-2xl font-bold text-muted-foreground">—</div>
        ) : (
          <Skeleton className="h-8 w-20" />
        )}
      </CardContent>
    </Card>
  )
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
