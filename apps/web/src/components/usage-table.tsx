import * as React from "react"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
  type AppColumnDef,
} from "@/components/data-table"

export interface UsageColumn<T> {
  key: string
  header: string
  align?: "left" | "right"
  /** Value used for ordering when the header is pressed. */
  sortValue: (row: T) => number | string
  render: (row: T) => React.ReactNode
}

/**
 * Sortable table for usage breakdowns.
 *
 * Keeps its declarative `UsageColumn<T>` API — callers describe a column, not a
 * TanStack column definition — while the sorting, sticky header, scroll cap and
 * empty state come from the shared `DataTable`. It previously hand-rolled all of
 * that with its own `sortKey`/`direction` state, which is why its headers behaved
 * differently from the request log's.
 */
export function UsageTable<T extends object>({
  columns,
  rows,
  loading,
  emptyLabel,
  defaultSortKey,
}: {
  columns: UsageColumn<T>[]
  rows: T[]
  loading: boolean
  emptyLabel: string
  defaultSortKey?: string
}) {
  const appColumns = React.useMemo(() => {
    const helper = createAppColumnHelper<T>()
    return columns.map((column) =>
      helper.accessor(column.sortValue, {
        id: column.key,
        header: ({ column: col }) => (
          <SortableHeader column={col} title={column.header} align={column.align} />
        ),
        cell: ({ row }) => (
          <div className={column.align === "right" ? "text-right tabular-nums" : undefined}>
            {column.render(row.original)}
          </div>
        ),
      }),
    ) as AppColumnDef<T>[]
  }, [columns])

  return (
    <DataTable
      columns={appColumns}
      data={rows}
      loading={loading}
      emptyLabel={emptyLabel}
      initialSorting={
        defaultSortKey ? [{ id: defaultSortKey, desc: true }] : []
      }
      /* Name plus five numeric columns. */
      minWidth={700}
      /* Required once the breakdown can exceed the page size — DataTable slices
         rows regardless but only renders a pager when this is set. */
      pagination
      initialPageSize={25}
    />
  )
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function formatCost(n: number): string {
  return `$${n.toFixed(4)}`
}
