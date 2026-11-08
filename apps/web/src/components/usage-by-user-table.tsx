import { UsageTable, formatCost, formatCount, type UsageColumn } from "@/components/usage-table"

export interface UserUsageRow {
  id: string
  user: string
  email: string
  requests: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  cost: number
  lastUsed: string | null
}

const columns: UsageColumn<UserUsageRow>[] = [
  {
    key: "user",
    header: "User",
    sortValue: (r) => r.user,
    render: (r) => (
      <div className="flex flex-col">
        <span className="font-medium">{r.user}</span>
        <span className="text-xs text-muted-foreground">{r.email}</span>
      </div>
    ),
  },
  {
    key: "requests",
    header: "Requests",
    align: "right",
    sortValue: (r) => r.requests,
    render: (r) => formatCount(r.requests),
  },
  {
    key: "input",
    header: "Input",
    align: "right",
    sortValue: (r) => r.input,
    render: (r) => formatCount(r.input),
  },
  {
    key: "cacheRead",
    header: "Cache Read",
    align: "right",
    sortValue: (r) => r.cacheRead,
    render: (r) => formatCount(r.cacheRead),
  },
  {
    key: "cacheWrite",
    header: "Cache Write",
    align: "right",
    sortValue: (r) => r.cacheWrite,
    render: (r) => formatCount(r.cacheWrite),
  },
  {
    key: "output",
    header: "Output",
    align: "right",
    sortValue: (r) => r.output,
    render: (r) => formatCount(r.output),
  },
  {
    key: "cost",
    header: "Cost",
    align: "right",
    sortValue: (r) => r.cost,
    render: (r) => formatCost(r.cost),
  },
  {
    key: "lastUsed",
    header: "Last Used",
    align: "right",
    sortValue: (r) => (r.lastUsed ? new Date(r.lastUsed).getTime() : 0),
    render: (r) =>
      r.lastUsed ? (
        <span className="whitespace-nowrap text-muted-foreground">
          {new Date(r.lastUsed).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </span>
      ) : (
        <span className="text-muted-foreground">-</span>
      ),
  },
]

export function UsageByUserTable({ rows, loading }: { rows: UserUsageRow[]; loading: boolean }) {
  return (
    <UsageTable
      columns={columns}
      rows={rows}
      loading={loading}
      emptyLabel="No user usage recorded in this period."
      defaultSortKey="cost"
    />
  )
}
