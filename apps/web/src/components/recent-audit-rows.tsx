/**
 * Recent audit entries for the dashboard widget.
 *
 * Same compact row language as the Audit log page: tone bar, resource, actor/time
 * and the capitalized action badge. Shows the latest five with a link to the full log.
 */
import { Link } from "react-router-dom"
import { ArrowRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { auditTaskLabel, actionTone } from "@/lib/audit-labels"
import { cn } from "@/lib/utils"

export interface RecentAuditRow {
  id: string
  action: string
  targetType: string
  actorName?: string | null
  actorAvatar?: string | null
  coarse: boolean
  at: string
}

export function RecentAuditRows({
  rows,
  loading,
  limit = 5,
}: {
  rows: RecentAuditRow[]
  loading: boolean
  limit?: number
}) {
  if (loading) {
    return (
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: limit }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 px-3 py-2.5">
            <Skeleton className="h-6 w-0.5 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-2/5 max-w-44" />
              <Skeleton className="h-2.5 w-1/2 max-w-56" />
            </div>
            <Skeleton className="h-5 w-14 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    )
  }
  if (rows.length === 0) {
    return <p className="py-6 text-sm text-muted-foreground">No changes recorded yet.</p>
  }
  const visible = rows.slice(0, limit)
  return (
    <>
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {visible.map((row) => (
          <div key={row.id} className="flex items-center gap-3 px-3 py-2.5">
            <span
              aria-hidden
              className={cn("h-6 w-0.5 shrink-0 rounded-full", actionTone(row.action))}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {auditTaskLabel(row.action, row.targetType)}
              </p>
              <p className="truncate text-[11px] text-muted-foreground">
                {row.actorName ?? "Unknown user"}
                <span className="px-1 opacity-40">·</span>
                {new Date(row.at).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
            </div>
          </div>
        ))}
      </div>
      <Button variant="ghost" size="sm" className="mt-2 w-full text-muted-foreground" render={<Link to="/audit" />}>
        Show more
        <ArrowRight className="size-3.5" />
      </Button>
    </>
  )
}
