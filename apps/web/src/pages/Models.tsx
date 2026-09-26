import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { useModelCatalog, useToggleModel, type CatalogModelRow } from "@/hooks/useApi"
import { providerLabels, providerLogos, toUrlName } from "@/pages/Providers"
import {
  AudioLines,
  Brain,
  Check,
  CircleDollarSignIcon,
  Copy,
  Eye,
  FileText,
  Image as ImageIcon,
  Search,
  Video,
  Wrench,
} from "lucide-react"
import { toast } from "sonner"

/**
 * Capability icons, mirroring the opencode console table. Each flag comes from
 * the models.dev config; a model whose catalog entry does not advertise one
 * simply shows fewer icons rather than a "no" mark, because absence in the
 * catalog means unknown, not disabled.
 */
function FeatureIcon({ label, active, children }: { label: string; active: boolean; children: React.ReactNode }) {
  if (!active) return null
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="box-border flex size-5 flex-none items-center justify-center rounded-[4px] text-muted-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
    >
      {children}
    </span>
  )
}

/**
 * Capability icons for one model.
 *
 * Every declared capability is rendered — nothing is truncated behind a "+N"
 * chip. The model list's own columns are fixed, so overflowing feature icons
 * cost only whitespace, whereas hiding them costs information: `mimo-v2.6-flash`
 * declares pdf, and a chip reading "+2" gives no way to tell whether the hidden
 * two are pdf/video or something irrelevant.
 *
 * Each flag is derived from the models.dev config. Absence means the catalog
 * does not advertise the capability, which is reported by showing no icon
 * rather than a negative mark.
 */
function Features({ row }: { row: CatalogModelRow }) {
  const input = row.modalities?.input ?? []
  const output = row.modalities?.output ?? []
  const accepts = (m: string) => input.includes(m)

  const flags = [
    { label: "Reasoning", active: row.reasoning, icon: <Brain className="size-3.5" /> },
    { label: "Tool calling", active: row.toolCall, icon: <Wrench className="size-3.5" /> },
    { label: "Image input", active: accepts("image") || row.attachment, icon: <Eye className="size-3.5" /> },
    { label: "PDF input", active: accepts("pdf"), icon: <FileText className="size-3.5" /> },
    { label: "Audio input", active: accepts("audio"), icon: <AudioLines className="size-3.5" /> },
    { label: "Video input", active: accepts("video"), icon: <Video className="size-3.5" /> },
    { label: "Image output", active: output.includes("image"), icon: <ImageIcon className="size-3.5" /> },
    { label: "Audio output", active: output.includes("audio"), icon: <AudioLines className="size-3.5" /> },
  ].filter((f) => f.active)

  if (flags.length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {flags.map((flag) => (
        <FeatureIcon key={flag.label} label={flag.label} active>
          {flag.icon}
        </FeatureIcon>
      ))}
    </div>
  )
}

/**
 * Cost is USD per 1M tokens; a missing rate renders as "—", never as $0. A rate
 * that is genuinely zero is labelled free.
 */
function price(value: string | undefined): string {
  if (value === undefined) return "—"
  const n = Number.parseFloat(value)
  if (!Number.isFinite(n)) return "—"
  if (n === 0) return "Free"
  // Sub-cent rates (cache reads are often $0.003) need more than 2 decimals.
  // The leading `$` is a literal in the template — it must stay doubled, or the
  // price renders as a bare number.
  return n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`
}

function ModelId({ id }: { id: string }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <span className="truncate font-mono text-xs text-muted-foreground" title={id}>
        {id}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Copy model ID"
        title="Copy model ID"
        className="shrink-0 opacity-0 transition-opacity group-hover/model:opacity-100 focus-visible:opacity-100"
        onClick={() => {
          navigator.clipboard
            .writeText(id)
            .then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
            .catch(() => toast.error("Could not access the clipboard"))
        }}
      >
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      </Button>
    </div>
  )
}

/**
 * The catalogue table, as column definitions.
 *
 * Sorting comes from the shared data-table rather than being hand-rolled, so the
 * price columns order numerically (not lexically, which would put "$0.003" after
 * "$1"), and the header behaves the same as every other table in the dashboard.
 */
function useModelColumns(toggle: ReturnType<typeof useToggleModel>) {
  return React.useMemo(() => {
    const helper = createAppColumnHelper<CatalogModelRow>()
    const right = (node: React.ReactNode) => <div className="text-right tabular-nums">{node}</div>

    return helper.columns([
      helper.accessor("name", {
        id: "model",
        header: ({ column }) => <SortableHeader column={column} title="Model" />,
        cell: ({ row }) => {
          const urlName = toUrlName(row.original.provider)
          const logo = providerLogos[urlName]
          return (
            <div className={`min-w-0 ${row.original.enabled ? "" : "opacity-55"}`}>
              {/* The provider name lives in its own column now, so this cell
                  carries only the logo — a badge here would say it twice. */}
              <div className="flex min-w-0 items-center gap-1.5 font-medium">
                {logo && (
                  <img
                    src={logo}
                    alt=""
                    className="size-4 shrink-0 object-contain dark:grayscale dark:brightness-0 dark:invert"
                  />
                )}
                <span className="truncate">{row.original.name}</span>
              </div>
              <ModelId id={row.original.id} />
            </div>
          )
        },
        enableHiding: false,
      }),
      helper.accessor("provider", {
        id: "provider",
        meta: { className: "w-[12%]" },
        header: ({ column }) => <SortableHeader column={column} title="Provider" />,
        cell: ({ row }) => (
          <span className="whitespace-nowrap">
            {providerLabels[toUrlName(row.original.provider)] ?? row.original.provider}
          </span>
        ),
      }),
      helper.display({
        id: "features",
        meta: { className: "w-[16%]" },
        header: () => <span>Features</span>,
        cell: ({ row }) => <Features row={row.original} />,
        enableSorting: false,
      }),
      helper.accessor((row) => row.pricing?.prompt ?? -1, {
        id: "input",
        meta: { className: "w-[9%]" },
        header: ({ column }) => <SortableHeader column={column} title="Input" align="right" />,
        cell: ({ row }) => right(price(row.original.pricing?.prompt)),
      }),
      helper.accessor((row) => row.pricing?.completion ?? -1, {
        id: "output",
        meta: { className: "w-[9%]" },
        header: ({ column }) => <SortableHeader column={column} title="Output" align="right" />,
        cell: ({ row }) => right(price(row.original.pricing?.completion)),
      }),
      helper.accessor((row) => row.pricing?.cache_read ?? -1, {
        id: "cacheRead",
        meta: { className: "w-[9%]" },
        header: ({ column }) => <SortableHeader column={column} title="Cache Read" align="right" />,
        cell: ({ row }) => right(price(row.original.pricing?.cache_read)),
      }),
      helper.accessor((row) => row.pricing?.cache_write ?? -1, {
        id: "cacheWrite",
        meta: { className: "w-[9%]" },
        header: ({ column }) => <SortableHeader column={column} title="Cache Write" align="right" />,
        cell: ({ row }) => right(price(row.original.pricing?.cache_write)),
      }),
      helper.accessor((row) => (row.enabled ? 1 : 0), {
        id: "enabled",
        meta: { className: "w-[8%]" },
        header: ({ column }) => <SortableHeader column={column} title="Enabled" align="right" />,
        cell: ({ row }) => (
          <div className="flex justify-end">
            <Switch
              checked={row.original.enabled}
              disabled={toggle.isPending}
              aria-label={`${row.original.name} enabled`}
              onCheckedChange={(enabled) =>
                toggle.mutate({ provider: row.original.provider, model: row.original.id, enabled })
              }
            />
          </div>
        ),
      }),
    ])
  }, [toggle])
}

export default function Models() {
  const { data, isLoading, isError } = useModelCatalog()
  const toggle = useToggleModel()
  const [query, setQuery] = React.useState("")
  const [provider, setProvider] = React.useState("all")

  const rows = data ?? []
  const providers = React.useMemo(
    () => Array.from(new Set(rows.map((r) => r.provider))).sort(),
    [rows],
  )

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => {
      if (provider !== "all" && row.provider !== provider) return false
      if (!q) return true
      return (
        row.name.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q) ||
        (row.family ?? "").toLowerCase().includes(q)
      )
    })
  }, [rows, provider, query])

  const disabledCount = rows.filter((r) => !r.enabled).length
  const columns = useModelColumns(toggle)

  return (
    /*
     * `h-full min-h-0 flex flex-col` — the page fills its parent and lets the
     * TABLE be the part that scrolls.
     *
     * Without this the page grew to its content height and the table simply ran
     * off the bottom of the viewport with no way to reach the lower rows: the
     * shared `DataTable` caps its own height through `useFillHeight`, and that cap
     * is measured from an enclosing scroller. A page that never establishes a
     * bounded height gives it nothing to measure against.
     */
    <div className="flex h-full min-h-0 flex-col">
      {/* `shrink-0`: the filter row keeps its height so the table absorbs the
          remaining space rather than the controls being squeezed. */}
      <div className="mb-4 flex shrink-0 flex-wrap items-center gap-3">
        <div className="relative min-w-60 flex-1">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search models by name, id or family"
            className="ps-8"
          />
        </div>
        {/*
          `items` + `itemToStringLabel` is what makes the trigger show
          "OpenCode Go" instead of the raw value "opencode_go".

          Base UI derives the closed trigger's text from the selected item's
          label, which it can only resolve if it is given either the item list or
          a label function. Without them it falls back to stringifying the value —
          hence the underscore id appearing in the UI while the dropdown itself
          showed the right names.
        */}
        <Select
          /*
           * `items` gives Base UI the value→label mapping it needs for the closed
           * trigger. Without it the trigger stringifies the raw value, which is
           * why "opencode_go" appeared in the UI while the open dropdown correctly
           * showed "OpenCode Go" — the items rendered their own children, but the
           * trigger had nothing to resolve a label from.
           */
          items={[
            { value: "all", label: "All providers" },
            ...providers.map((p) => ({
              value: p,
              label: providerLabels[toUrlName(p)] ?? p,
            })),
          ]}
          value={provider}
          onValueChange={(v) => v != null && setProvider(v)}
        >
          <SelectTrigger className="w-48">
            <SelectValue placeholder="All providers" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All providers</SelectItem>
            {providers.map((p) => (
              <SelectItem key={p} value={p}>
                {providerLabels[toUrlName(p)] ?? p}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="text-sm text-muted-foreground tabular-nums">
          {filtered.length} of {rows.length}
          {disabledCount > 0 && ` · ${disabledCount} disabled`}
        </div>
      </div>

      {/*
        `min-h-0 flex-1 flex flex-col` — and the `flex` is the load-bearing part.

        `min-h-0 flex-1` alone gives this box a definite height (552px measured),
        but as a BLOCK its child simply grows past it: the DataTable inside
        rendered 692px tall and overflowed, clipping the last rows with no
        scrollbar. Making this a flex COLUMN is what lets the table be told
        "you get the rest of this box, no more", which is the whole precondition
        for its inner ScrollArea to have anything to scroll.
      */}
      <div className="flex min-h-0 flex-1 flex-col">
        {isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="text-sm text-muted-foreground">Unable to load the model catalogue.</p>
        ) : (
          <DataTable
            columns={columns}
            data={filtered}
            emptyLabel="No models match this filter."
            getRowId={(row) => `${row.provider}:${row.id}`}
            columnToggle
            /*
             * The page owns its height (the `h-full min-h-0 flex-col` root above),
             * so the table takes the remaining space and scrolls inside it.
             *
             * Without this the table capped itself at 85% of the VIEWPORT — 626px —
             * while the flex child holding it was only 552px, so the last rows were
             * clipped with no scrollbar. Two independent height calculations, and
             * the smaller one was not the one in charge.
             */
            fill
          />
        )}
      </div>

      {/*
        The pricing caveat, as an `Item` rather than a bare paragraph.
        Matches the console-cookie note on Quota, so the explanatory notes across
        the dashboard share one shape instead of each page inventing its own.
      */}
      <Item variant="outline" size="sm" className="mt-4 shrink-0">
        <ItemMedia>
          <CircleDollarSignIcon className="size-4" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>Prices come from models.dev</ItemTitle>
          <ItemDescription>
            USD per 1M tokens. Switching a model off removes it from <code>/v1/models</code> and
            every listing surface, so clients stop offering it. A missing rate shows “—” rather
            than $0, so an unpriced model is never mistaken for a free one.
          </ItemDescription>
        </ItemContent>
      </Item>
    </div>
  )
}