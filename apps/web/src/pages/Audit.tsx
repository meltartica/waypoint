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
 * Rows stay compact like the request log: time, action and resource. The field
 * diff and provenance live in the detail drawer.
 */
import { useEffect, useState } from "react"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import {
  ArrowRight,
  Check,
  Copy,
  Download,
  Inbox,
  RefreshCw,
  ScrollText,
  SlidersHorizontal,
  User,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Section } from "@/components/section"
import { DateRangeMenu } from "@/components/date-range-menu"
import { SearchToolbar } from "@/components/search-toolbar"
import { AuditSkeleton } from "@/components/page-skeletons"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import {
  actionLabel,
  actionTone,
  auditTaskLabel,
  sourceLabel,
  targetTypeLabel,
} from "@/lib/audit-labels"

const PAGE_SIZE = 50

type AuditRange = "all" | "24h" | "7d" | "30d" | "90d"

const RANGES: { value: AuditRange; label: string }[] = [
  { value: "all", label: "All time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
]

interface AuditRow {
  id: string
  actorId: string | null
  actorEmail: string | null
  actorName: string | null
  actorAvatar: string | null
  targetType: string
  targetId: string | null
  action: string
  changes: Record<string, { from: unknown; to: unknown }> | null
  via: string | null
  clientIp: string | null
  coarse: boolean
  at: string
}

interface FacetBucket {
  value: string
  count: number
}

interface Facets {
  targetTypes: FacetBucket[]
  actions: FacetBucket[]
  sources: FacetBucket[]
  actors: FacetBucket[]
}

interface AuditPage {
  rows: AuditRow[]
  nextCursor: string | null
}

function formatWhen(value: string): string {
  const date = new Date(value)
  const day = date.toLocaleDateString([], { month: "short", day: "numeric" })
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  return `${day}, ${time}`
}

export default function Audit() {
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  const [range, setRange] = useState<AuditRange>("all")
  const [targetType, setTargetType] = useState("all")
  const [action, setAction] = useState("all")
  const [source, setSource] = useState("all")
  const [actorEmail, setActorEmail] = useState("all")
  const [refreshKey, setRefreshKey] = useState(0)
  const [selected, setSelected] = useState<AuditRow | null>(null)
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [search])

  const params = {
    ...(query ? { q: query } : {}),
    ...(range !== "all" ? { range } : {}),
    ...(targetType !== "all" ? { targetType } : {}),
    ...(action !== "all" ? { action } : {}),
    ...(source !== "all" ? { via: source } : {}),
    ...(actorEmail !== "all" ? { actorEmail } : {}),
  }

  const { data, isLoading, isError, isFetching, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useInfiniteQuery({
      queryKey: ["audit", refreshKey, query, range, targetType, action, source, actorEmail],
      initialPageParam: undefined as string | undefined,
      queryFn: ({ pageParam }) =>
        api
          .get("/audit", {
            params: { ...params, limit: PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) },
          })
          .then((r) => ({
            rows: r.data.data as AuditRow[],
            nextCursor: (r.data.nextCursor ?? null) as string | null,
          })),
      getNextPageParam: (last: AuditPage) => last.nextCursor ?? undefined,
    })

  const { data: facets } = useQuery({
    queryKey: ["audit-facets", range, refreshKey],
    queryFn: () =>
      api
        .get("/audit/facets", { params: range !== "all" ? { range } : {} })
        .then((r) => r.data.data as Facets),
    staleTime: 60_000,
  })

  const rows = data?.pages.flatMap((page) => page.rows) ?? []
  const activeFilters = [targetType, action, source, actorEmail].filter((value) => value !== "all").length
  const filtered = activeFilters > 0 || query.length > 0

  function clearFilters() {
    setTargetType("all")
    setAction("all")
    setSource("all")
    setActorEmail("all")
  }

  async function downloadCsv() {
    setDownloading(true)
    try {
      const response = await api.get("/audit/export", { params, responseType: "blob" })
      const url = URL.createObjectURL(new Blob([response.data], { type: "text/csv;charset=utf-8" }))
      const link = document.createElement("a")
      link.href = url
      link.download = `waypoint-audit-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
      toast.success("Audit log downloaded")
    } catch {
      toast.error("Could not download the audit log.")
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div className="w-full space-y-6">
      <Section>
        <SearchToolbar
          value={search}
          onChange={(value) => {
            setSearch(value)
            if (!value) setQuery("")
          }}
          placeholder="Search audit log"
          ariaLabel="Search audit log"
        >
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="outline" className="gap-1.5 px-2.5 text-xs sm:text-sm" />}
            >
              <SlidersHorizontal className="size-3.5" />
              View
              {activeFilters > 0 ? (
                <span className="rounded-full bg-foreground/10 px-1.5 text-[10px] leading-4 tabular-nums">
                  {activeFilters}
                </span>
              ) : null}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Type</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                  <FilterOption
                    selected={targetType === "all"}
                    label="All types"
                    onSelect={() => setTargetType("all")}
                  />
                  {[...(facets?.targetTypes ?? [])]
                    .sort((a, b) => targetTypeLabel(a.value).localeCompare(targetTypeLabel(b.value)))
                    .map((entry) => (
                      <FilterOption
                        key={entry.value}
                        selected={targetType === entry.value}
                        label={targetTypeLabel(entry.value)}
                        count={entry.count}
                        onSelect={() => setTargetType(entry.value)}
                      />
                    ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Action</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                  <FilterOption
                    selected={action === "all"}
                    label="All actions"
                    onSelect={() => setAction("all")}
                  />
                  {[...(facets?.actions ?? [])]
                    .sort((a, b) => actionLabel(a.value).localeCompare(actionLabel(b.value)))
                    .map((entry) => (
                      <FilterOption
                        key={entry.value}
                        selected={action === entry.value}
                        label={actionLabel(entry.value)}
                        count={entry.count}
                        onSelect={() => setAction(entry.value)}
                      />
                    ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Source</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                  <FilterOption
                    selected={source === "all"}
                    label="All sources"
                    onSelect={() => setSource("all")}
                  />
                  {[...(facets?.sources ?? [])]
                    .sort((a, b) => sourceLabel(a.value).localeCompare(sourceLabel(b.value)))
                    .map((entry) => (
                      <FilterOption
                        key={entry.value}
                        selected={source === entry.value}
                        label={sourceLabel(entry.value)}
                        count={entry.count}
                        onSelect={() => setSource(entry.value)}
                      />
                    ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>Changed by</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 w-64 overflow-y-auto">
                  <FilterOption
                    selected={actorEmail === "all"}
                    label="Anyone"
                    onSelect={() => setActorEmail("all")}
                  />
                  {[...(facets?.actors ?? [])]
                    .sort((a, b) => a.value.localeCompare(b.value))
                    .map((entry) => (
                      <FilterOption
                        key={entry.value}
                        selected={actorEmail === entry.value}
                        label={entry.value}
                        count={entry.count}
                        onSelect={() => setActorEmail(entry.value)}
                      />
                    ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {activeFilters > 0 ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={clearFilters}>Clear filters</DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>

          <DateRangeMenu value={range} options={RANGES} onChange={setRange} />

          <Button
            variant="outline"
            size="icon"
            aria-label="Refresh audit log"
            title="Refresh"
            onClick={() => setRefreshKey((value) => value + 1)}
          >
            <RefreshCw className={cn("size-3.5", isFetching ? "animate-spin" : "")} />
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label="Download audit log as CSV"
            title="Download CSV"
            disabled={downloading}
            onClick={() => void downloadCsv()}
          >
            {downloading ? <Spinner className="size-3.5" /> : <Download className="size-3.5" />}
          </Button>
        </SearchToolbar>

        {isError ? (
          <p className="px-1 py-8 text-sm text-muted-foreground">Unable to load the audit log.</p>
        ) : isLoading ? (
          <AuditSkeleton toolbar={false} />
        ) : rows.length === 0 ? (
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {filtered ? <Inbox /> : <ScrollText />}
              </EmptyMedia>
              <EmptyTitle>{filtered ? "Nothing matches these filters" : "Nothing recorded yet"}</EmptyTitle>
              <EmptyDescription>
                {filtered
                  ? "Try a different search, date range or filter."
                  : "Changing a role, a key, an account, a quota, the routing strategy or a provider endpoint will appear here."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
            {rows.map((row) => {
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => setSelected(row)}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-start transition-colors hover:bg-accent/40"
                >
                  <span
                    aria-hidden
                    className={cn("h-6 w-0.5 shrink-0 rounded-full", actionTone(row.action))}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {auditTaskLabel(row.action, row.targetType)}
                    </p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {formatWhen(row.at)}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
        )}

        {hasNextPage ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2 w-full text-muted-foreground"
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
          >
            {isFetchingNextPage ? <Spinner className="size-3.5" /> : null}
            Show more
            <ArrowRight className="size-3.5" />
          </Button>
        ) : null}
      </Section>

      {selected ? (
        <ResponsiveDialog open onOpenChange={(next) => !next && setSelected(null)}>
          <ResponsiveDialogContent
            showCloseButton={false}
            className="max-h-[85dvh] gap-0 p-0 sm:max-w-xl"
          >
            <ResponsiveDialogHeader className="flex shrink-0 flex-row items-center justify-between gap-2 space-y-0 border-b px-3 py-3 text-start sm:px-4">
              <ResponsiveDialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
                <span
                  aria-hidden
                  className={cn("h-6 w-0.5 shrink-0 rounded-full", actionTone(selected.action))}
                />
                <span className="truncate">{actionLabel(selected.action)}</span>
              </ResponsiveDialogTitle>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Close"
                onClick={() => setSelected(null)}
              >
                <X className="size-4" />
              </Button>
            </ResponsiveDialogHeader>
            <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] px-3 py-4 sm:px-4 sm:py-5">
              <ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5" data-slot="audit-detail">
                <AuditDetail row={selected} />
              </ScrollArea>
            </div>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}
    </div>
  )
}

function FilterOption({
  selected,
  label,
  count,
  onSelect,
}: {
  selected: boolean
  label: string
  count?: number
  onSelect: () => void
}) {
  return (
    <DropdownMenuItem onClick={onSelect}>
      {selected ? (
        <Check className="size-3.5 shrink-0" />
      ) : (
        <span aria-hidden className="size-3.5 shrink-0" />
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined ? (
        <span className="ms-auto text-[11px] tabular-nums text-muted-foreground">{count}</span>
      ) : null}
    </DropdownMenuItem>
  )
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] leading-4 text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm font-medium tabular-nums text-foreground">
        {value ?? "-"}
      </dd>
    </div>
  )
}

function MetaItem({
  label,
  value,
  mono,
  className,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
  className?: string
}) {
  return (
    <div className={`min-w-0 rounded-lg bg-muted/40 px-3 py-2 ${className ?? ""}`}>
      <dt className="text-[11px] leading-4 text-muted-foreground">{label}</dt>
      <dd
        className={`mt-0.5 break-words text-foreground ${
          mono ? "font-mono text-xs leading-5" : "text-xs font-medium"
        }`}
      >
        {value ?? "-"}
      </dd>
    </div>
  )
}

function AuditDetail({ row }: { row: AuditRow }) {
  const changes = row.changes ? Object.entries(row.changes) : []
  const actor = row.actorName ?? "Unknown user"

  return (
    <div className="min-w-0 space-y-4">
      <section className="min-w-0 rounded-xl border border-border/80 bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-muted-foreground">Event time</p>
            <p className="mt-1 text-sm font-medium tabular-nums">
              {new Date(row.at).toLocaleString([], {
                year: "numeric",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </p>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2.5 min-[420px]:grid-cols-3">
          <Stat label="Source" value={sourceLabel(row.via)} />
          <Stat label="Resource type" value={targetTypeLabel(row.targetType)} />
          <Stat label="Fields" value={changes.length > 0 ? String(changes.length) : "-"} />
        </dl>
      </section>

      <section className="min-w-0 rounded-xl border border-border/80 bg-card p-4">
        <div className="flex items-baseline justify-between gap-2">
          <h4 className="text-sm font-semibold tracking-tight text-foreground">Changes</h4>
          {changes.length > 0 ? (
            <span className="text-[11px] text-muted-foreground">{changes.length}</span>
          ) : null}
        </div>
        {changes.length > 0 ? (
          <div className="mt-3 overflow-hidden rounded-lg border border-border/70 bg-muted/30">
            <dl className="divide-y divide-border/60 font-mono text-[11px] leading-5">
              {changes.map(([field, change]) => (
                <div
                  key={field}
                  className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-0.5 px-3 py-1.5 sm:grid-cols-[minmax(7rem,11rem)_minmax(0,1fr)]"
                >
                  <dt className="min-w-0 break-words text-muted-foreground">{field}</dt>
                  <dd className="min-w-0 break-words tabular-nums">
                    <span className="text-muted-foreground">{format(change.from)}</span>
                    <span className="mx-1.5 text-muted-foreground">→</span>
                    <span className="font-medium text-foreground">{format(change.to)}</span>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">
            {row.coarse
              ? "No field details were recorded for this change. The request log has the request itself."
              : "No fields recorded for this action."}
          </p>
        )}
      </section>

      <section className="min-w-0 rounded-xl border border-border/80 bg-card p-4">
        <h4 className="text-sm font-semibold tracking-tight text-foreground">Details</h4>
        <dl className="mt-3 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="min-w-0 rounded-lg bg-muted/40 px-3 py-2 sm:col-span-2">
            <dt className="text-[11px] leading-4 text-muted-foreground">Changed by</dt>
            <dd className="mt-1 flex min-w-0 items-center gap-2">
              {row.actorAvatar ? (
                <img
                  src={row.actorAvatar}
                  alt=""
                  className="size-10 shrink-0 rounded-full object-cover"
                />
              ) : (
                <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-background text-muted-foreground">
                  <User className="size-5" aria-hidden />
                </span>
              )}
              <span className="min-w-0">
                <span className="block break-all text-xs font-medium text-foreground">{actor}</span>
                {row.actorEmail ? (
                  <span className="mt-0.5 block break-all text-[11px] text-muted-foreground">
                    {row.actorEmail}
                  </span>
                ) : null}
              </span>
            </dd>
          </div>
          <MetaItem
            label="Resource ID"
            value={row.targetId ? <CopyValue label="Resource ID" value={row.targetId} /> : "-"}
            mono
            className="sm:col-span-2"
          />
          <MetaItem
            label="Event ID"
            value={<CopyValue label="Event ID" value={row.id} />}
            mono
            className="sm:col-span-2"
          />
          <MetaItem
            label="Client IP"
            value={row.clientIp ?? "-"}
            mono
            className="sm:col-span-2"
          />
        </dl>
      </section>
    </div>
  )
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)

  function copy() {
    navigator.clipboard.writeText(value).then(
      () => {
        setCopied(true)
        toast.success(`${label} copied`)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () => toast.error("Could not reach the clipboard. Select the value and copy it by hand."),
    )
  }

  return (
    <span className="flex min-w-0 items-start gap-1">
      <span className="min-w-0 break-all font-mono text-[11px]">{value}</span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0"
        aria-label={`Copy ${label}`}
        title={`Copy ${label}`}
        onClick={copy}
      >
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      </Button>
    </span>
  )
}

function format(value: unknown): string {
  if (value === null || value === undefined) return "None"
  if (typeof value === "boolean") return value ? "On" : "Off"
  if (typeof value === "string") return value
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}
