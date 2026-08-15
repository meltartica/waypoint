import { useTokenUsage, useRecentRequests } from "@/hooks/useApi"
import {
  Activity,
  DollarSign,
  Zap,
  TrendingDown,
} from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"

export default function Dashboard() {
  const { data: usage, isLoading: usageLoading, isError: usageError } = useTokenUsage()
  const { data: requests, isLoading: reqLoading, isError: reqError } = useRecentRequests()

  return (
    <div>
      <h2 className="text-2xl font-bold mb-6">Dashboard</h2>

      {/* Stats cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <StatCard
          label="Input Tokens"
          value={usageLoading ? undefined : formatNumber(usage?.totals?.inputTokens ?? 0)}
          icon={<Activity size={20} />}
          error={usageError}
        />
        <StatCard
          label="Output Tokens"
          value={usageLoading ? undefined : formatNumber(usage?.totals?.outputTokens ?? 0)}
          icon={<Zap size={20} />}
          error={usageError}
        />
        <StatCard
          label="Tokens Saved"
          value={usageLoading ? undefined : formatNumber(usage?.totals?.savedTokens ?? 0)}
          icon={<TrendingDown size={20} />}
          error={usageError}
        />
        <StatCard
          label="Total Cost"
          value={usageLoading ? undefined : `$${(usage?.totals?.cost ?? 0).toFixed(4)}`}
          icon={<DollarSign size={20} />}
          error={usageError}
        />
      </div>

      {/* Recent requests */}
      <h3 className="text-lg font-semibold mb-4">Recent Requests</h3>
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Provider</TableHead>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
                <TableHead className="text-right">Latency</TableHead>
                <TableHead className="text-right">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {reqLoading ? (
                Array.from({ length: 3 }).map((_, i) => (
                  <TableRow key={i}>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-12 ml-auto" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-14 ml-auto" /></TableCell>
                    <TableCell className="text-right"><Skeleton className="h-4 w-16 ml-auto" /></TableCell>
                  </TableRow>
                ))
              ) : reqError ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                    Unable to load requests
                  </TableCell>
                </TableRow>
              ) : (requests ?? []).length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center py-8 text-muted-foreground">
                    No requests yet
                  </TableCell>
                </TableRow>
              ) : (
                (requests ?? []).slice(0, 20).map((req: any) => (
                  <TableRow key={req.id}>
                    <TableCell className="font-medium">{req.provider}</TableCell>
                    <TableCell className="text-muted-foreground">{req.model}</TableCell>
                    <TableCell className="text-right">
                      {formatNumber(req.inputTokens + req.outputTokens)}
                    </TableCell>
                    <TableCell className="text-right">{req.latencyMs}ms</TableCell>
                    <TableCell className="text-right">
                      <Badge variant={req.status === "success" ? "default" : "destructive"}>
                        {req.status}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))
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
