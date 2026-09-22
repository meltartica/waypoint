import * as React from "react"
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Skeleton } from "@/components/ui/skeleton"

export interface UsageColumn<T> {
  key: string
  header: string
  align?: "left" | "right"
  /** Value used for ordering when the header is pressed. */
  sortValue: (row: T) => number | string
  render: (row: T) => React.ReactNode
}

/**
 * Small sortable table for usage breakdowns. Sorting is local state rather than
 * @tanstack/react-table v9's header-sort surface, which differs from the API the
 * older request-log table was written against.
 */
export function UsageTable<T>({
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
  const [sortKey, setSortKey] = React.useState(defaultSortKey ?? columns[0]?.key ?? "")
  const [direction, setDirection] = React.useState<"asc" | "desc">("desc")

  const sorted = React.useMemo(() => {
    const column = columns.find((c) => c.key === sortKey)
    if (!column) return rows
    const factor = direction === "asc" ? 1 : -1
    return [...rows].sort((a, b) => {
      const av = column.sortValue(a)
      const bv = column.sortValue(b)
      const cmp =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv))
      return cmp * factor
    })
  }, [rows, columns, sortKey, direction])

  function toggle(key: string) {
    if (key === sortKey) {
      setDirection((d) => (d === "asc" ? "desc" : "asc"))
    } else {
      setSortKey(key)
      setDirection("desc")
    }
  }

  if (loading) {
    return (
      <div className="space-y-3 p-4">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    )
  }

  if (rows.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-muted-foreground">{emptyLabel}</div>
    )
  }

  return (
    <div className="overflow-x-auto rounded-lg border">
      <Table>
        <TableHeader className="bg-muted">
          <TableRow>
            {columns.map((column) => {
              const active = column.key === sortKey
              const Icon = !active ? ArrowUpDown : direction === "asc" ? ArrowUp : ArrowDown
              return (
                <TableHead
                  key={column.key}
                  className={column.align === "right" ? "text-right" : undefined}
                >
                  <button
                    type="button"
                    onClick={() => toggle(column.key)}
                    title={`Sort by ${column.header}`}
                    className={`inline-flex items-center gap-1 font-medium hover:text-foreground ${
                      active ? "text-foreground" : "text-muted-foreground"
                    } ${column.align === "right" ? "flex-row-reverse" : ""}`}
                  >
                    <span>{column.header}</span>
                    <Icon className="size-3.5" />
                  </button>
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sorted.map((row, index) => (
            <TableRow key={index}>
              {columns.map((column) => (
                <TableCell
                  key={column.key}
                  className={column.align === "right" ? "text-right tabular-nums" : undefined}
                >
                  {column.render(row)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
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
