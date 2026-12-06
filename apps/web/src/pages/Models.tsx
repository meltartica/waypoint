import * as React from "react"
import { Search, SlidersHorizontal } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { toast } from "@/lib/notify"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ModelList } from "@/components/model-list"
import { AliasesSection } from "@/components/aliases-section"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader } from "@/components/section"
import { useModelCatalog, useToggleModel, useBulkToggleModels } from "@/hooks/useApi"
import { ModelDetailSheet } from "@/components/model-detail-sheet"
import type { CatalogModelRow } from "@/hooks/useApi"
import { providerLabels, toUrlName } from "@/pages/Providers"

/**
 * The catalogue's two filters, as one unit so they can live in two places.
 *
 * They belong beside the page name on a desktop: the body then starts with the list
 * they filter rather than with a row of chrome. On a phone they cannot - the search
 * box and the provider select together were wider than the header, so the page name
 * was the thing that gave way and it rendered as "M...". Below `sm` they move into
 * the body, above it they portal into the header slot.
 *
 * Both copies are the same component over the same state, so the duplicate is
 * markup, not behaviour: typing in one is typing in the other.
 */
function CatalogueFilters({
  query,
  onQuery,
  provider,
  onProvider,
  providers,
}: {
  query: string;
  onQuery: (value: string) => void;
  provider: string;
  onProvider: (value: string) => void;
  providers: string[];
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="relative min-w-0 flex-1 basis-32 sm:max-w-56">
        <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Search models"
          aria-label="Search models"
          className="h-8 w-full ps-8"
        />
      </div>
      {/*
        `items` is what makes the closed trigger show "OpenCode Go" instead of the raw
        value "opencode_go": Base UI can only resolve the selected label if it is given
        the item list.
      */}
      <Select
        items={[
          { value: "all", label: "All providers" },
          ...providers.map((p) => ({ value: p, label: providerLabels[toUrlName(p)] ?? p })),
        ]}
        value={provider}
        onValueChange={(v) => v != null && onProvider(v)}
      >
        <SelectTrigger className="w-40 max-w-full min-w-0 shrink">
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
    </div>
  )
}

export default function Models() {
  const { data, isLoading, isError } = useModelCatalog()
  const toggle = useToggleModel()
  const bulk = useBulkToggleModels()
  const [query, setQuery] = React.useState("")
  const [provider, setProvider] = React.useState("all")
  /*
   * Two more filters, and the reason they are filters rather than sorts: the operator's questions
   * here are "what did I switch off" and "what costs nothing", and both are yes/no over the whole
   * catalogue. They also decide what the bulk buttons act on, which is why "enable all" is safe -
   * it means "all of what I am looking at".
   */
  const [status, setStatus] = React.useState<"all" | "enabled" | "disabled">("all")
  const [cost, setCost] = React.useState<"all" | "free" | "paid">("all")
  const [detail, setDetail] = React.useState<CatalogModelRow | null>(null)

  const rows = data ?? []
  const providers = React.useMemo(
    () => Array.from(new Set(rows.map((r) => r.provider))).sort(),
    [rows],
  )

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter((row) => {
      if (provider !== "all" && row.provider !== provider) return false
      if (status === "enabled" && !row.enabled) return false
      if (status === "disabled" && row.enabled) return false
      // "Free" is a rate of zero on both ends, which is what the gateway actually bills; a model
      // with no price row at all is unpriced, not free, and is excluded from both.
      const free = Number(row.pricing?.prompt) === 0 && Number(row.pricing?.completion) === 0
      if (cost === "free" && !free) return false
      if (cost === "paid" && free) return false
      if (!q) return true
      return (
        row.name.toLowerCase().includes(q) ||
        row.id.toLowerCase().includes(q) ||
        (row.family ?? "").toLowerCase().includes(q)
      )
    })
  }, [rows, provider, query, status, cost])

  const disabledCount = rows.filter((r) => !r.enabled).length
  const filters = {
    query,
    onQuery: setQuery,
    provider,
    onProvider: setProvider,
    providers,
  }

  return (
    <>
      {/*
        The bounded box holds ONLY the catalogue: it is the part of this page that
        manages its own scrolling, so a 230-model list cannot push the aliases around.

        The height is viewport arithmetic on purpose - it is the one height that does
        NOT grow with the content inside it, which is what lets the list scroll
        internally. Everything else on the page scrolls normally.
      */}
      <div className="flex h-[calc(100dvh-var(--header-height)-2rem)] min-h-0 flex-col">
        <PageHeaderActions>
          <div className="hidden min-w-0 items-center gap-2 sm:flex">
            <CatalogueFilters {...filters} />
          </div>
        </PageHeaderActions>

        <Section className="flex min-h-0 flex-1 flex-col">
          {/*
            No description: "Every model this gateway can route" costs three lines on
            a phone above the list it describes, and the count below already says the
            page is working. The off-state note lives with the switch in the list.
          */}
          <SectionHeader
            className="shrink-0"
            title="Catalogue"
            meta={
              <>
                {filtered.length} of {rows.length}
                {disabledCount > 0 && ` · ${disabledCount} disabled`}
              </>
            }
            actions={
              /*
                One menu, not five controls.
                
                Two selects and two bulk buttons sat beside the list, taking the top of a phone screen
                before a single model was visible - and "enable / disable" are actions on a FILTERED
                set, so their counts belong next to the filter that scopes them. The menu holds both:
                the two pick-one filters as radio groups, then the two bulk actions with the number
                they would touch.
              */
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" aria-label="Filters and bulk actions" />}>
                  <SlidersHorizontal className="size-3.5" />
                  Options
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  {/*
                    Each label lives inside its group: Base UI's `GroupLabel` reads a group context and
                    THROWS without one, which unmounts the whole page the moment this menu opens.
                  */}
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">State</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value={status} onValueChange={(value) => setStatus(value as typeof status)}>
                      <DropdownMenuRadioItem value="all">Any</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="enabled">Enabled</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="disabled">Disabled</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">Price</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value={cost} onValueChange={(value) => setCost(value as typeof cost)}>
                      <DropdownMenuRadioItem value="all">Any</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="free">Free</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="paid">Paid</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  {/*
                    Both act on the FILTERED set, never the catalogue: "enable all" has to mean "all
                    of what I am looking at", or the one control meant to fix a mistake can make a
                    much larger one.
                  */}
                  <DropdownMenuItem
                    disabled={bulk.isPending || filtered.every((row) => row.enabled)}
                    onClick={() =>
                      bulk.mutate(
                        {
                          items: filtered.filter((row) => !row.enabled).map((row) => ({ provider: row.provider, model: row.id })),
                          enabled: true,
                        },
                        { onSuccess: () => toast.success(`Enabled ${filtered.filter((row) => !row.enabled).length}`) },
                      )
                    }
                  >
                    Enable {filtered.filter((row) => !row.enabled).length || ""} filtered
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={bulk.isPending || filtered.every((row) => !row.enabled)}
                    onClick={() =>
                      bulk.mutate(
                        {
                          items: filtered.filter((row) => row.enabled).map((row) => ({ provider: row.provider, model: row.id })),
                          enabled: false,
                        },
                        { onSuccess: () => toast.success(`Disabled ${filtered.filter((row) => row.enabled).length}`) },
                      )
                    }
                  >
                    Disable {filtered.filter((row) => row.enabled).length || ""} filtered
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            }
          />

          {/* The phone filters. `sm:hidden` because the header carries them above it. */}
          <div className="flex shrink-0 items-center gap-2 sm:hidden">
            <CatalogueFilters {...filters} />
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            {isLoading ? (
              <div className="space-y-2">
                {Array.from({ length: 8 }).map((_, i) => (
                  <Skeleton key={i} className="h-12 w-full" />
                ))}
              </div>
            ) : isError ? (
              <p className="text-sm text-muted-foreground">Unable to load the model catalogue.</p>
            ) : filtered.length === 0 ? (
              <p className="rounded-xl border border-dashed px-4 py-10 text-center text-sm text-muted-foreground">
                No models match this filter.
              </p>
            ) : (
              <ModelList
                rows={filtered}
                busy={toggle.isPending || bulk.isPending}
                onOpen={setDetail}
                onToggle={(row, enabled) =>
                  toggle.mutate({ provider: row.provider, model: row.id, enabled })
                }
              />
            )}
          </div>
        </Section>
      </div>

      <ModelDetailSheet
        row={detail}
        busy={toggle.isPending}
        onClose={() => setDetail(null)}
        onToggle={(surface, enabled) => {
          if (!detail) return
          toggle.mutate({ provider: detail.provider, model: detail.id, enabled, surface })
          // The drawer reads its own row from state, so it has to learn the new value too.
          setDetail({
            ...detail,
            api: surface === "api" ? enabled : detail.api,
            chat: surface === "chat" ? enabled : detail.chat,
          })
        }}
      />

      {/* Aliases sit below the catalogue: they name models, they are not models */}
      <AliasesSection className="mt-8" />

    </>
  )
}
