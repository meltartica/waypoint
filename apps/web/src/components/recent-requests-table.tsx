"use client"

import * as React from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
import { RequestDetailPanel } from "@/components/request-detail-panel"
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import { providerLabels, providerLogos, toUrlName } from "@/pages/Providers"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Inbox } from "lucide-react"

export interface RecentRequest {
  id: string
  provider: string
  model: string
  /** models.dev display name; null when the catalog does not know this model. */
  name?: string | null
  inputTokens: number
  outputTokens: number
  cost: number
  /** True when no catalog price matched, so cost is 0 rather than an estimate. */
  unpriced?: boolean
  status: string
  /** HTTP-style status: 200 on success, the upstream code on failure. */
  statusCode?: number | null
  /** Upstream error message, present only on failed rows. */
  error?: string | null
  latencyMs: number
  /** Time to first visible token, ms — streamed requests only. */
  ttftMs?: number | null
  /** Output tokens per second over the generation window; null when unknown. */
  tokensPerSecond?: number | null
  /** Which gateway key made the call. Null for a dashboard JWT. */
  gatewayKeyPrefix?: string | null
  /** Caller address, and their `User-Agent`. */
  clientIp?: string | null
  userAgent?: string | null
  timestamp: string
}

const columnHelper = createAppColumnHelper<RecentRequest>()

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function ProviderCell({ provider }: { provider: string }) {
  const urlName = toUrlName(provider)
  const logo = providerLogos[urlName]
  return (
    <div className="flex items-center gap-2">
      {logo && (
        <img
          src={logo}
          alt=""
          className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
        />
      )}
      <span className="font-medium">{providerLabels[urlName] ?? provider}</span>
    </div>
  )
}

/**
 * Renders a request's HTTP-style status. Rows predating status codes fall back to
 * the status string (the API derives a code for them, so this is a safety net).
 */
function StatusCodeBadge({ code, fallback }: { code?: number | null; fallback?: string }) {
  if (code == null) return <Badge variant="outline">{fallback ?? "-"}</Badge>
  return (
    <Badge variant={code < 400 ? "default" : "destructive"} className="tabular-nums">
      {code}
    </Badge>
  )
}

function RequestDrawer({ req }: { req: RecentRequest }) {
  // Show the display name ("DeepSeek V4 Flash") rather than the routable id;
  // fall back to the id when the catalog has no name for it.
  const modelLabel = req.name ?? req.model
  return (
    <Drawer swipeDirection="right">
      <DrawerTrigger render={<Button variant="link" className="w-fit px-0 text-left text-foreground" />}>
        {modelLabel}
      </DrawerTrigger>
      {/*
        The shared drawer defaults to 24rem on sm+, which is too narrow for the
        detail panel's label/value rows. Overriding the width custom property
        rather than the component keeps other drawers unchanged.
      */}
      <DrawerContent className="sm:[--drawer-content-width:30rem]">
        <DrawerHeader className="sr-only">
          <DrawerTitle>{modelLabel}</DrawerTitle>
          <DrawerDescription>Request detail</DrawerDescription>
        </DrawerHeader>
        {/* The panel renders its own header (status, model, actions). */}
        <div className="min-h-0 flex-1">
          <RequestDetailPanel req={req} />
        </div>
        <DrawerFooter>
          <DrawerClose render={<Button variant="outline" />}>
            Close
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

const columns = columnHelper.columns([
  columnHelper.accessor("provider", {
    header: ({ column }) => <SortableHeader column={column} title="Provider" />,
    cell: ({ row }) => <ProviderCell provider={row.original.provider} />,
    enableHiding: false,
  }),
  columnHelper.accessor("model", {
    header: ({ column }) => <SortableHeader column={column} title="Model" />,
    cell: ({ row }) => <RequestDrawer req={row.original} />,
  }),
  columnHelper.accessor(
    (row) => row.inputTokens + row.outputTokens,
    {
      id: "tokens",
        meta: { className: "w-[9%]" },
      header: ({ column }) => <SortableHeader column={column} title="Tokens" align="right" />,
      cell: ({ row }) => (
        <div className="text-right tabular-nums">
          {formatNumber(row.original.inputTokens + row.original.outputTokens)}
        </div>
      ),
    },
  ),
  columnHelper.accessor("latencyMs", {
    header: ({ column }) => <SortableHeader column={column} title="Duration" align="right" />,
    cell: ({ row }) => (
      <div className="text-right tabular-nums">{row.original.latencyMs}ms</div>
    ),
  }),
  // Average output tokens/second across the whole request (see the API's
  // analytics.tokensPerSecond). `-1` for unknown keeps sorting stable and places
  // rows with no measurement (e.g. before the request finished) at one end.
  columnHelper.accessor((row) => row.tokensPerSecond ?? -1, {
    id: "speed",
        meta: { className: "w-[9%]" },
    header: ({ column }) => <SortableHeader column={column} title="Speed" align="right" />,
    cell: ({ row }) => (
      <div className="text-right tabular-nums">
        {row.original.tokensPerSecond != null
          ? `${row.original.tokensPerSecond.toFixed(0)} tok/s`
          : "-"}
      </div>
    ),
  }),
  columnHelper.accessor("cost", {
    header: ({ column }) => <SortableHeader column={column} title="Cost" align="right" />,
    cell: ({ row }) => (
      <div className="text-right tabular-nums">
        {row.original.unpriced ? (
          <Badge variant="outline">unpriced</Badge>
        ) : (
          `$${row.original.cost.toFixed(4)}`
        )}
      </div>
    ),
  }),
  columnHelper.accessor((row) => row.statusCode ?? 0, {
    id: "status",
        meta: { className: "w-[8%]" },
    header: ({ column }) => <SortableHeader column={column} title="Status" align="right" />,
    cell: ({ row }) => (
      <div className="text-right">
        <StatusCodeBadge code={row.original.statusCode} fallback={row.original.status} />
      </div>
    ),
  }),
  columnHelper.accessor("timestamp", {
    header: ({ column }) => <SortableHeader column={column} title="Time" align="right" />,
    cell: ({ row }) => (
      <div className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
        {new Date(row.original.timestamp).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </div>
    ),
  }),
])

export function RecentRequestsDataTable({
  data,
  loading,
  error,
}: {
  data: RecentRequest[]
  loading: boolean
  error: boolean
}) {
  if (error) {
    return (
      <div className="p-8 text-center text-sm text-muted-foreground">
        Unable to load requests
      </div>
    )
  }

  if (!loading && data.length === 0) {
    return (
      <Empty className="border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Inbox />
          </EmptyMedia>
          <EmptyTitle>No requests yet</EmptyTitle>
          <EmptyDescription>
            Requests made through the gateway will appear here.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  /*
   * Pagination and the column menu are enabled here and nowhere else: this is
   * the one table long enough to need them. Everything else — sorting, the
   * sticky header, the scroll cap, the loading skeleton — comes from the shared
   * `DataTable`, which is where this table's original implementation now lives.
   */
  return (
    <DataTable
      columns={columns}
      data={data}
      loading={loading}
      emptyLabel="No requests."
      getRowId={(row) => row.id}
      pagination
      columnToggle
      initialPageSize={10}
      /*
       * The widest table in the app: model, provider, tokens, duration, speed,
       * cost, status and time. A phone cannot show eight columns legibly, so it
       * scrolls sideways rather than squeezing each one into unreadability.
       */
      minWidth={980}
    />
  )
}
