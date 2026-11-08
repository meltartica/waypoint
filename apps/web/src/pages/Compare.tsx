import { useCallback, useMemo, useState } from "react"
import { useRoutableModels } from "@/hooks/useApi"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { createAppColumnHelper, DataTable, SortableHeader } from "@/components/data-table"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import { Play, Search, X } from "lucide-react"
import { toast } from "@/lib/notify"
import api from "@/lib/api"

interface Entry {
  id: string
  name?: string
  owned_by?: string
  pricing?: { input?: number; output?: number }
}

interface Column {
  model: string
  status: "pending" | "done" | "error"
  text?: string
  error?: string
  provider?: string
  latencyMs?: number
  inputTokens?: number
  outputTokens?: number
  cost?: number
}

/**
 * Compare the same prompt across several models, side by side.
 *
 * ## What this is, and what it is not
 *
 * Each column is a SEPARATE, BILLED request that counts against your usage like any other.
 * That is stated on the page rather than left to be discovered in the usage export, because
 * "compare" reads like a view of something rather than four purchases.
 *
 * Deliberately not streamed: a comparison is judged after all of it has arrived, and N
 * concurrent streams animate at different speeds, which makes the columns impossible to
 * read while they fill. The prompt is also sent verbatim to every model, with no system
 * prompt added, so what differs between the columns is the model and nothing else.
 *
 * The picker was a scrolling cloud of every routable model, which is a hundred chips and no
 * way to find one: it is a searchable list now, and the selection is shown as chips you can
 * remove without hunting for the row again.
 */
const MAX_COLUMNS = 4

export default function Compare() {
  const { data: models } = useRoutableModels()
  const [prompt, setPrompt] = useState("")
  const [modelFilter, setModelFilter] = useState("")
  const [selected, setSelected] = useState<string[]>([])
  const [columns, setColumns] = useState<Column[]>([])
  const [running, setRunning] = useState(false)

  const catalog = useMemo(() => (models ?? []) as Entry[], [models])

  const visible = useMemo(() => {
    const needle = modelFilter.trim().toLowerCase()
    if (needle === "") return catalog
    return catalog.filter((model) =>
      [model.id, model.name, model.owned_by]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(needle)),
    )
  }, [catalog, modelFilter])

  /*
   * The list and the table's checkbox column both come through here, so the cap
   * is enforced in one place: a fifth pick gets a warning toast rather than
   * being dropped without explanation.
   */
  const toggle = useCallback((id: string) => {
    setSelected((current) => {
      if (current.includes(id)) return current.filter((m) => m !== id)
      if (current.length >= MAX_COLUMNS) {
        toast.error(`Up to ${MAX_COLUMNS} models at once, so one run stays readable and affordable.`)
        return current
      }
      return [...current, id]
    })
  }, [])

  /*
   * The picker's columns.
   *
   * Selection is a checkbox the table renders in a custom column, because the
   * shared table has no notion of a selected row: the checkbox is the control,
   * and `selected` stays the single source of truth for both it and the chips
   * above the list.
   */
  const modelColumns = useMemo(() => {
    const helper = createAppColumnHelper<Entry>()
    return helper.columns([
      helper.display({
        id: "select",
        meta: { className: "w-[8%]" },
        header: () => null,
        cell: ({ row }) => (
          <Checkbox
            checked={selected.includes(row.original.id)}
            onCheckedChange={() => toggle(row.original.id)}
            aria-label={`Compare ${row.original.name ?? row.original.id}`}
          />
        ),
        enableSorting: false,
        enableHiding: false,
      }),
      helper.accessor((row) => row.name ?? row.id, {
        id: "model",
        header: ({ column }) => <SortableHeader column={column} title="Model" />,
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col">
            <span className="truncate font-medium">{row.original.name ?? row.original.id}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">
              {row.original.id}
            </span>
          </div>
        ),
      }),
      helper.accessor((row) => row.owned_by ?? "", {
        id: "provider",
        meta: { className: "w-[18%]" },
        header: ({ column }) => <SortableHeader column={column} title="Provider" />,
        cell: ({ row }) =>
          row.original.owned_by ? (
            <Badge variant="secondary" className="shrink-0">
              {row.original.owned_by}
            </Badge>
          ) : (
            <span className="text-muted-foreground">-</span>
          ),
      }),
      helper.accessor((row) => row.pricing?.input ?? 0, {
        id: "price",
        meta: { className: "w-[26%] text-right" },
        header: ({ column }) => (
          <SortableHeader column={column} title="Price per 1M" align="right" />
        ),
        cell: ({ row }) => (
          <div className="text-right text-xs text-muted-foreground tabular-nums">
            {row.original.pricing
              ? `$${row.original.pricing.input ?? 0} in / $${row.original.pricing.output ?? 0} out`
              : "no price"}
          </div>
        ),
      }),
    ])
  }, [selected, toggle])

  const run = async () => {
    if (!prompt.trim() || selected.length === 0) return
    setRunning(true)
    setColumns(selected.map((model) => ({ model, status: "pending" })))

    /*
     * All columns fire at once, and each settles on its own. Waiting for the batch would
     * make one slow model look like a hung page, and the point of the view is to see which
     * is slow.
     */
    await Promise.all(
      selected.map(async (model) => {
        const started = Date.now()
        try {
          const response = await api.post(
            "/v1/chat/completions",
            { model, messages: [{ role: "user", content: prompt }] },
            { baseURL: "/api" },
          )
          const body = response.data
          setColumns((current) =>
            current.map((column) =>
              column.model === model
                ? {
                    ...column,
                    status: "done",
                    text: body?.choices?.[0]?.message?.content ?? "",
                    provider: body?.provider ?? body?.model,
                    latencyMs: Date.now() - started,
                    inputTokens: body?.usage?.prompt_tokens,
                    outputTokens: body?.usage?.completion_tokens,
                    cost: body?.cost,
                  }
                : column,
            ),
          )
        } catch (error: any) {
          setColumns((current) =>
            current.map((column) =>
              column.model === model
                ? {
                    ...column,
                    status: "error",
                    latencyMs: Date.now() - started,
                    error: error.response?.data?.error?.message ?? error.message,
                  }
                : column,
            ),
          )
        }
      }),
    )
    setRunning(false)
  }

  const priceOf = (id: string) => catalog.find((m) => m.id === id)?.pricing
  const canRun = !running && prompt.trim() !== "" && selected.length > 0

  return (
    <div className="w-full space-y-8">
      <PageHeaderActions>
        <div className="flex items-center gap-2">
          {columns.length > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => setColumns([])} disabled={running}>
              <X className="size-3.5" />
              Clear
            </Button>
          ) : null}
          <Button size="sm" onClick={run} disabled={!canRun}>
            <Play className="size-3.5" />
            {running ? "Running..." : "Run comparison"}
          </Button>
        </div>
      </PageHeaderActions>

      <Section>
        <SectionHeader
          title="Prompt"
          description="Sent verbatim to every selected model. No system prompt is added, so the only thing that differs between the columns is the model."
        />
        <Textarea
          className="max-w-3xl"
          placeholder="What should every model answer?"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <SectionNote>
          Every column is a separate request that is billed and counted in your usage like any
          other.
        </SectionNote>
      </Section>

      <Section>
        <SectionHeader
          title="Models"
          description={`Pick up to ${MAX_COLUMNS}. Remove one from the row above the list.`}
          meta={
            selected.length === 0
              ? "None selected"
              : `${selected.length} of ${MAX_COLUMNS} selected`
          }
          actions={
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 w-64 pl-8"
                placeholder="Search models"
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                aria-label="Search models"
              />
            </div>
          }
        />

        {selected.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {selected.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => toggle(id)}
                className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 py-0.5 pr-1.5 pl-2.5 text-xs font-medium transition-colors hover:bg-primary/20"
              >
                {id}
                <X className="size-3 text-muted-foreground" />
                <span className="sr-only">Remove {id}</span>
              </button>
            ))}
          </div>
        ) : null}

        {/*
          The shared `DataTable`, replacing the hand-rolled button list. It keeps
          the search filter (fed through `data`), the provider badge and the price
          column, and brings the sticky header, sorting and one shell for every
          table in the app.

          `fill` hands scrolling to the table's own `ScrollArea` (the library
          scroll area), and this `h-80` flex column bounds it the way the old
          `max-h-80` did. A second `ScrollArea` wrapped around it would not work:
          its viewport is `overflow: scroll` unconditionally, so the table's
          sticky header would attach to a viewport that never scrolls and the
          header would slide away with the list.
        */}
        <div className="flex h-80 flex-col overflow-hidden rounded-xl border border-border bg-card">
          <DataTable
            columns={modelColumns}
            data={visible}
            loading={catalog.length === 0}
            emptyLabel={`No model matches "${modelFilter}".`}
            /* Ids are not unique across providers, so the pair is the identity. */
            getRowId={(row) => `${row.owned_by ?? ""}:${row.id}`}
            /*
             * Both props are load-bearing. The table slices its rows to the page
             * size whether or not a pager is drawn, but it only draws one when
             * `pagination` is set: without them this list showed the default ten
             * of a 91-model catalogue with nothing to click, which reads as "the
             * gateway only knows ten models". 25 matches the other catalogues --
             * enough to scan, short enough to page.
             */
            pagination
            initialPageSize={25}
            fill
            className="border-0"
            minWidth={520}
          />
        </div>
        <SectionNote>Prices are USD per 1M tokens.</SectionNote>
      </Section>

      {columns.length > 0 ? (
        <Section>
          <SectionHeader
            title="Answers"
            description={`${columns.length} request${columns.length === 1 ? "" : "s"} to ${
              columns.length === 1 ? "one model" : "separate models"
            }, fired at the same time.`}
          />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {columns.map((column) => (
              <Card key={column.model} className="flex flex-col">
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center justify-between gap-2 text-sm">
                    <span className="truncate font-mono">{column.model}</span>
                    {column.status === "done" ? (
                      <Badge variant="secondary" className="shrink-0 tabular-nums">
                        {column.latencyMs}ms
                      </Badge>
                    ) : null}
                  </CardTitle>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                    {column.status === "pending" ? <span>Waiting...</span> : null}
                    {column.provider ? <span>via {column.provider}</span> : null}
                    {column.outputTokens != null ? (
                      <span>
                        {column.inputTokens ?? 0} in, {column.outputTokens} out
                      </span>
                    ) : null}
                    {column.cost != null ? <span>${Number(column.cost).toFixed(6)}</span> : null}
                    {column.cost == null && priceOf(column.model) ? (
                      <span>
                        ${priceOf(column.model)?.input ?? 0} / ${priceOf(column.model)?.output ?? 0} per 1M
                      </span>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent>
                  {column.status === "pending" ? (
                    <div className="space-y-2">
                      <Skeleton className="h-4 w-full" />
                      <Skeleton className="h-4 w-5/6" />
                      <Skeleton className="h-4 w-2/3" />
                    </div>
                  ) : column.status === "error" ? (
                    <p className="text-sm text-destructive">{column.error}</p>
                  ) : (
                    // `whitespace-pre-wrap` because a model's answer uses newlines and code
                    // fences, and collapsing them makes every column look like one paragraph.
                    <p className="whitespace-pre-wrap text-sm">{column.text || "(empty answer)"}</p>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        </Section>
      ) : null}
    </div>
  )
}

