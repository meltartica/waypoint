/**
 * The audit page is compact and toolbar-driven: human labels, cursor "Show more",
 * date/type/action/source/actor filters, search, refresh, CSV download and a
 * detail drawer that keeps the coarse/redacted trail invariants.
 */
import { readFileSync } from "node:fs"
import { describe, expect, test } from "bun:test"
import { actionLabel, auditTaskLabel, sourceLabel, targetTypeLabel } from "../src/lib/audit-labels"

const page = readFileSync("apps/web/src/pages/Audit.tsx", "utf8")
const recent = readFileSync("apps/web/src/components/recent-audit-rows.tsx", "utf8")
const toolbar = readFileSync("apps/web/src/components/search-toolbar.tsx", "utf8")
const route = readFileSync("apps/api/src/routes/audit.ts", "utf8")

describe("audit labels", () => {
  test("capitalises stored category ids and actions", () => {
    expect(targetTypeLabel("gateway_key")).toBe("Gateway key")
    expect(targetTypeLabel("provider_config")).toBe("Provider config")
    expect(targetTypeLabel("conversation")).toBe("Conversation")
    expect(targetTypeLabel("scheduled_task")).toBe("Scheduled task")
    expect(actionLabel("create")).toBe("Created")
    expect(actionLabel("update")).toBe("Updated")
    expect(actionLabel("send")).toBe("Sent")
    expect(actionLabel("sync")).toBe("Synced")
    expect(actionLabel("some_custom_action")).toBe("Some Custom Action")
    expect(sourceLabel("dashboard")).toBe("Dashboard")
    expect(sourceLabel("key sk_abc")).toBe("API key (sk_abc)")
    expect(sourceLabel(null)).toBe("System")
  })

  test("builds task titles from action and target type", () => {
    expect(auditTaskLabel("create", "user")).toBe("Created user")
    expect(auditTaskLabel("update", "user")).toBe("Updated user")
    expect(auditTaskLabel("delete", "user")).toBe("Deleted user")
    expect(auditTaskLabel("rotate", "gateway_key")).toBe("Rotated gateway key")
  })
})

describe("audit page", () => {
  test("uses the standard search toolbar and has no recorded-count meta", () => {
    expect(page).toContain("<SearchToolbar")
    expect(page).toContain('placeholder="Search audit log"')
    expect(page).toContain('ariaLabel="Search audit log"')
    expect(toolbar).toContain('placeholder={isMobile ? "Search" : placeholder}')
    expect(toolbar).toContain('"relative min-w-[5.25rem] flex-1 transition-all duration-200"')
    expect(toolbar).toContain('expanded && "max-sm:hidden"')
    expect(toolbar).toContain("flex min-w-0 flex-wrap items-center gap-1.5")
    expect(toolbar).toContain("<Search ")
    expect(page).toContain("<SlidersHorizontal")
    expect(page).toContain("<DateRangeMenu")
    expect(page).toContain("<RefreshCw")
    expect(page).toContain("<Download")
    expect(page).toContain('label: "All time"')
    expect(page).toContain('label: "Last 7 days"')
    expect(page).toContain('label: "Last 30 days"')
    expect(page).toContain(">Type</DropdownMenuSubTrigger>")
    expect(page).toContain(">Action</DropdownMenuSubTrigger>")
    expect(page).toContain(">Source</DropdownMenuSubTrigger>")
    expect(page).toContain(">Changed by</DropdownMenuSubTrigger>")
    expect(page).not.toContain("meta=")
    expect(page).not.toMatch(/\$\{total\} recorded/)
  })

  test("uses request-log cards and a Show more button instead of Previous/Next", () => {
    expect(page).toContain("useInfiniteQuery")
    expect(page).toContain("Show more")
    expect(page).toContain("fetchNextPage")
    expect(page).toContain(
      "divide-y divide-border overflow-hidden rounded-xl border bg-card",
    )
    expect(page).toContain(
      "flex w-full items-center gap-3 px-3 py-2.5 text-start transition-colors hover:bg-accent/40",
    )
    expect(page).not.toContain("grid w-full grid-cols-[5.5rem")
    expect(page).not.toContain("Previous")
    expect(page).not.toContain(">Next</Button>")
    expect(page).not.toContain("row.coarse ? (")
  })

  test("keeps the coarse gap label, drawer details and copy controls", () => {
    expect(page).not.toContain("rowSubline")
    expect(page).not.toContain('"No field detail"')
    expect(page).toContain("No field details were recorded for this change.")
    expect(page).toContain("Changed by")
    expect(page).toContain("Resource type")
    expect(page).toContain("Resource ID")
    expect(page).toContain("Event ID")
    expect(page).toContain("Client IP")
    expect(page).toContain("CopyValue")
    expect(page).toContain("showCloseButton={false}")
    expect(recent).not.toContain("no field detail")
    expect(recent).not.toContain("No field detail")
  })

  test("matches the request detail drawer layout with ScrollArea as the only scroller", () => {
    expect(page).toContain('import { ScrollArea } from "@/components/ui/scroll-area"')
    expect(page).toContain('className="max-h-[85dvh] gap-0 p-0 sm:max-w-xl"')
    expect(page).toContain(
      'className="flex shrink-0 flex-row items-center justify-between gap-2 space-y-0 border-b px-3 py-3 text-start sm:px-4"',
    )
    expect(page).toContain(
      'className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] px-3 py-4 sm:px-4 sm:py-5"',
    )
    expect(page).toContain('<ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5" data-slot="audit-detail">')
    expect(page).toContain("<AuditDetail row={selected} />")
    expect(page).not.toContain("overflow-y-auto px-4")
    expect(page).not.toContain("sm:max-w-lg")
    expect(page).toContain('className={cn("h-6 w-0.5 shrink-0 rounded-full", actionTone(selected.action))}')
    expect(page).not.toContain('className={cn("size-2 shrink-0 rounded-full", actionTone(selected.action))}')
  })

  test("preserves audit detail fields in the restyled panels", () => {
    expect(page).toContain("Event time")
    expect(page).not.toContain(">Target</p>");
    expect(page).toContain("Source")
    expect(page).toContain("Resource type")
    expect(page).toContain("Changed by")
    expect(page).toContain("Resource ID")
    expect(page).toContain("Event ID")
    expect(page).toContain("Client IP")
    expect(page).toContain("actionLabel(selected.action)")
    expect(page).toContain("sourceLabel(row.via)")
    expect(page).toContain("targetTypeLabel(row.targetType)")
    expect(page).toContain("auditTaskLabel(row.action, row.targetType)")
    expect(page).not.toContain("row.targetLabel")
    expect(page).toContain("actorName: string | null")
    expect(page).toContain("actorAvatar: string | null")
    expect(page).toContain('row.actorName ?? "Unknown user"')
    expect(page).toContain("src={row.actorAvatar}")
    expect(page).toContain("{row.actorEmail}")
    expect(page).toContain("<span className=\"block break-all text-xs font-medium text-foreground\">{actor}</span>")
    expect(page).not.toContain("{row.actorEmail && row.actorId ? (")
    expect(page).not.toContain("row.actorEmail ?? row.actorId")
    expect(page).toContain('row.targetId ? <CopyValue label="Resource ID" value={row.targetId} /> : "-"')
    expect(page).toContain('<CopyValue label="Event ID" value={row.id} />')
    expect(page).toContain('{row.clientIp ?? "-"}')
    expect(page).toContain("{format(change.from)}")
    expect(page).toContain("{format(change.to)}")
  })

  test("dashboard recent audit rows use task titles and actor names", () => {
    expect(recent).toContain("actorName?: string | null")
    expect(recent).toContain("actorAvatar?: string | null")
    expect(recent).toContain("auditTaskLabel(row.action, row.targetType)")
    expect(recent).toContain('row.actorName ?? "Unknown user"')
    expect(recent).not.toContain("row.actorEmail")
    expect(recent).not.toContain("row.actorId")
    expect(recent).not.toContain("row.targetLabel")
    expect(recent).not.toContain("<Badge")
  })

  test("backend supports search, date range, facets and CSV export", () => {
    expect(route).toContain('const rangeSchema = z.enum(')
    expect(route).toContain("actorEmail: z.string().optional()")
    expect(route).toContain("via: z.string().optional()")
    expect(route).toContain("q: z.string()")
    expect(route).toContain('auditRoutes.get("/export"')
    expect(route).toContain("auditRangeSince")
    expect(route).toContain("presentAuditRow")
    expect(route).toContain("normalizeLegacyAuditRows")
    expect(route).toContain("Content-Disposition")
    expect(route).toContain("ReadableStream")
    expect(route).toContain("EXPORT_BATCH_SIZE")
    expect(route).not.toContain("take: 10_000")
    expect(route).not.toContain("shortcut: downloads")
  })
})
