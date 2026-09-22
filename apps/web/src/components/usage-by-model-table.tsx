import { UsageTable, formatCost, formatCount, type UsageColumn } from "@/components/usage-table"

export interface ModelUsageRow {
  model: string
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
    sortValue: (r) => r.model,
    render: (r) => <span className="font-mono text-xs">{r.model}</span>,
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
