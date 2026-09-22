import { UsageTable, formatCost, formatCount, type UsageColumn } from "@/components/usage-table"

export interface ModelUsageRow {
  model: string
  /** models.dev display name; falls back to the id when absent. */
  name?: string | null
  requests: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  cost: number
}

const columns: UsageColumn<ModelUsageRow>[] = [
  {
    key: "model",
    header: "Model Name",
    // Sorts on the label the user sees, so ordering matches reading order.
    sortValue: (r) => r.name ?? r.model,
    render: (r) => (
      <div className="flex flex-col">
        <span className="font-medium">{r.name ?? r.model}</span>
        {r.name && (
          <span className="font-mono text-xs text-muted-foreground">{r.model}</span>
        )}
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
]

export function UsageByModelTable({ rows, loading }: { rows: ModelUsageRow[]; loading: boolean }) {
  return (
    <UsageTable
      columns={columns}
      rows={rows}
      loading={loading}
      emptyLabel="No model usage recorded in this period."
      defaultSortKey="cost"
    />
  )
}
