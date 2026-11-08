import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ScrollText, AlertTriangle } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader } from "@/components/section"
import api from "@/lib/api"

interface AuditRow {
  id: string
  actorId: string | null
  actorEmail: string | null
  targetType: string
  targetId: string | null
  targetLabel: string | null
  action: string
  changes: Record<string, { from: unknown; to: unknown }> | null
  via: string | null
  clientIp: string | null
  coarse: boolean
  at: string
}

/**
 * The audit trail.
 *
 * Two things the page has to make obvious, because they are the difference between
 * a log an operator trusts and one they merely see:
 *
 *  - **A `coarse` entry is a gap, not a record.** It means a mutation happened that
 *    no handler described, so it is labelled rather than rendered like a diff.
 *  - **Redacted values are redacted, not absent.** Credential fields appear with
 *    `[redacted]` on both sides, so "this key's API key was changed" is visible
 *    without the page ever holding the value.
 *
 * The entries are one list, not one card each: an audit trail is read top to
 * bottom, and a card per row turns a scroll into a stack of unrelated boxes. The
 * filter sits in the page header because it scopes the whole page, exactly like
 * the Dashboard's range selector.
 */
export default function Audit() {
  const [targetType, setTargetType] = useState("all")
  const query = targetType === "all" ? "" : targetType
  const { data, isLoading, isError } = useQuery({
    queryKey: ["audit", query],
    queryFn: () =>
      api
        .get("/audit", { params: query ? { targetType: query } : {} })
        .then((r) => ({
          rows: r.data.data as AuditRow[],
          stats: r.data.stats as { pending: number; written: number; dropped: number },
        })),
    refetchInterval: 15 * 1000,
  })

  const { data: facets } = useQuery({
    queryKey: ["audit-facets"],
    queryFn: () => api.get("/audit/facets").then((r) => r.data.data as { targetTypes: { value: string; count: number }[] }),
  })

  const rows = data?.rows ?? []
  const stats = data?.stats

  return (
    <div className="w-full space-y-8">
      <PageHeaderActions>
        <Select value={targetType} onValueChange={(value) => setTargetType(value ?? "all")}>
          <SelectTrigger size="sm" className="w-44 max-w-full" aria-label="Filter by target">
            <SelectValue placeholder="Everything" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Everything</SelectItem>
            {(facets?.targetTypes ?? []).map((t) => (
              <SelectItem key={t.value} value={t.value}>
                {t.value} ({t.count})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </PageHeaderActions>

      <Section>
        <SectionHeader
          title={query ? `Entries for ${query}` : "Recent entries"}
          description="Who changed what, through which credential. Entries are written where the change is made, and a mutation no handler described still gets a coarse entry rather than none."
          meta={
            stats
              ? `${stats.written} written since this process started${
                  stats.dropped > 0 ? `, ${stats.dropped} dropped` : ""
                }${stats.pending > 0 ? `, ${stats.pending} queued` : ""}`
              : undefined
          }
        />

        {isError ? (
          <Empty className="border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangle />
              </EmptyMedia>
              <EmptyTitle>Could not load the audit log</EmptyTitle>
              <EmptyDescription>This page needs permission to manage settings.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : rows.length === 0 ? (
          <Empty className="border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ScrollText />
              </EmptyMedia>
              <EmptyTitle>Nothing recorded yet</EmptyTitle>
              <EmptyDescription>
                Changing a role, a key, an account, a quota, the routing strategy or a provider
                endpoint will appear here.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {rows.map((row) => (
              <article key={row.id} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={row.action === "delete" ? "destructive" : "outline"}>{row.action}</Badge>
                  <span className="text-sm font-medium">{row.targetLabel ?? row.targetId ?? row.targetType}</span>
                  <Badge variant="secondary">{row.targetType}</Badge>
                  {row.coarse ? <Badge variant="ghost">no field detail</Badge> : null}
                  <time className="ml-auto text-xs text-muted-foreground tabular-nums">
                    {new Date(row.at).toLocaleString()}
                  </time>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {row.actorEmail ?? row.actorId ?? "unknown actor"}
                  {row.via ? ` | via ${row.via}` : ""}
                  {row.clientIp ? ` | ${row.clientIp}` : ""}
                </p>
                <div className="mt-2">
                  {row.changes && Object.keys(row.changes).length > 0 ? (
                    <dl className="space-y-0.5">
                      {Object.entries(row.changes).map(([field, change]) => (
                        <div key={field} className="flex flex-wrap items-baseline gap-2 text-xs">
                          <dt className="font-mono font-medium">{field}</dt>
                          <dd className="text-muted-foreground">
                            {format(change.from)}
                            <span className="mx-1.5 text-border">→</span>
                            <span className="text-foreground">{format(change.to)}</span>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {row.coarse
                        ? "The handler did not describe which fields moved. The request log has the request itself."
                        : "No fields recorded for this action."}
                    </p>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </Section>
    </div>
  )
}

function format(value: unknown): string {
  if (value === null || value === undefined) return "-"
  if (typeof value === "string") return value
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}
