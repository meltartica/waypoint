import { useEffect, useRef, useState } from "react"
import { useAccounts, useProviders, useSettings, useUpdateSettings } from "@/hooks/useApi"
import { Link } from "react-router-dom"
import { ChevronRight, Pin, Search } from "lucide-react"
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { healthDotClass, providerHealth } from "@/lib/provider-health"
import { Input } from "@/components/ui/input"

// Built from static asset imports so the URLs resolve in dev AND in the built
// dist/ (hardcoded "/src/..." paths 404 behind nginx). Imported here for
// local use and re-exported so existing `from "./Providers"` consumers keep
// working.
import { providerLogos, remoteLogo } from "@/lib/logos"
export { providerLogos }

/**
 * Labels come from the catalogue the API serves (`GET /providers`), not from a
 * local table: the same list already drives the endpoint pickers, and a second
 * copy is how a provider ends up labelled with its raw id on one page and its
 * proper name on another. `lib/provider-catalog.ts` holds the fallback.
 */
export { providerLabels } from "@/lib/provider-catalog"

/** Convert provider name from API (underscores) to URL (hyphens) */
export function toUrlName(name: string): string {
  return name.replace(/_/g, "-")
}

/** Convert provider name from URL (hyphens) back to API format (underscores) */
export function toApiName(name: string): string {
  return name.replace(/-/g, "_")
}

/**
 * The state indicator: grey, red or green, with the words in the accessible name and the tooltip.
 *
 * It replaced a `Configured` / `Not configured` badge on the tail and a bare green dot on the cards.
 * Both told half the story - "configured" says nothing about whether the credential still works, and
 * a dot with no colour other than green cannot express "nothing here" and "this is broken"
 * differently. Grey means no account, red means an account that cannot serve, green means ready.
 */
function HealthDot({ accounts }: { accounts: any[] | undefined }) {
  const health = providerHealth(accounts)
  return (
    <span
      role="img"
      aria-label={health.label}
      title={health.label}
      className={`size-2 shrink-0 rounded-full ${healthDotClass(health.tone)}`}
    />
  )
}

/**
 * One provider, one card shape - wherever it is listed.
 *
 * Configured, Personal and the A–Z tail all render this, so a provider never changes size or
 * information because of which section it landed in. The mark falls back to the gateway's cache of
 * models.dev's for a catalogue provider, and the id sits under the label because it is what an
 * account stores and what the URL path holds.
 */
function PinButton({
  provider,
  isPinned,
  onTogglePin,
}: {
  provider: any
  isPinned: boolean
  onTogglePin: () => void
}) {
  return (
    <button
      type="button"
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onTogglePin()
      }}
      title={isPinned ? "Unpin" : "Pin to the top"}
      aria-label={isPinned ? `Unpin ${provider.label}` : `Pin ${provider.label}`}
      aria-pressed={isPinned}
      className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      <Pin className={`size-3.5 ${isPinned ? "fill-current" : ""}`} />
    </button>
  )
}

/** The compact provider row used by the A–Z catalogue and narrow provider sections. */
function ProviderCompactRow({
  provider,
  pinned,
  onTogglePin,
}: {
  provider: any
  pinned?: boolean
  onTogglePin?: () => void
}) {
  const isPinned = pinned ?? provider.pinned === true
  return (
    <Link
      to={`/providers/${provider.urlName}`}
      className="flex items-center gap-3 px-3 py-2 transition-colors hover:bg-accent/40"
    >
      <img
        src={providerLogos[provider.urlName] ?? remoteLogo(provider.urlName)}
        alt=""
        className="size-4 shrink-0 object-contain dark:grayscale dark:brightness-0 dark:invert"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{provider.label}</p>
        <p className="truncate text-[11px] text-muted-foreground">
          {provider.name}
          {provider.defaultEndpoint ? ` · ${provider.defaultEndpoint}` : " · endpoint required"}
        </p>
      </div>
      {onTogglePin ? (
        <PinButton provider={provider} isPinned={isPinned} onTogglePin={onTogglePin} />
      ) : null}
      <HealthDot accounts={provider.accounts} />
      <ChevronRight size={14} className="shrink-0 text-muted-foreground" />
    </Link>
  )
}

function ProviderCard({
  provider,
  pinned,
  onTogglePin,
}: {
  provider: any
  /** Current state, so the star reads as a toggle rather than a link. */
  pinned?: boolean
  onTogglePin?: () => void
}) {
  const isPinned = pinned ?? provider.pinned === true
  return (
    <div className="h-full">
      <div className="md:hidden">
        <ProviderCompactRow provider={provider} pinned={isPinned} onTogglePin={onTogglePin} />
      </div>
      <Link to={`/providers/${provider.urlName}`} className="hidden h-full md:block">
        <Card className="h-full hover:border-primary/50 transition-colors cursor-pointer group">
          <CardHeader className="flex flex-row items-center gap-3 space-y-0">
            <img
              src={providerLogos[provider.urlName] ?? remoteLogo(provider.urlName)}
              alt=""
              className="h-5 w-5 shrink-0 object-contain dark:grayscale dark:brightness-0 dark:invert"
            />
            <div className="min-w-0 flex-1">
              <CardTitle className="truncate text-base">{provider.label}</CardTitle>
              <p className="truncate font-mono text-[11px] text-muted-foreground">{provider.name}</p>
            </div>
            <HealthDot accounts={provider.accounts} />
            {/* Inside the Link, so the click has to be stopped: pinning is not navigating. */}
            {onTogglePin ? (
              <PinButton provider={provider} isPinned={isPinned} onTogglePin={onTogglePin} />
            ) : null}
            <ChevronRight size={16} className="shrink-0 text-muted-foreground group-hover:text-foreground transition-colors" />
          </CardHeader>
        </Card>
      </Link>
    </div>
  )
}

export default function Providers() {
  const { data: accounts, isLoading, isError } = useAccounts()
  const { data: providers } = useProviders()

  /*
   * Pinning is a per-user preference, stored in the same `UserSettings.settings` blob as the
   * auto-sync list - a provider is instance-wide infrastructure, so "I care about this one" belongs
   * to the person, not to the gateway. No schema change and no new endpoint: `PATCH /settings`
   * merges a key.
   */
  const { data: settings } = useSettings()
  const updateSettings = useUpdateSettings()
  const pinned = (settings?.pinnedProviders as string[] | undefined) ?? []
  const togglePin = (name: string) => {
    const next = pinned.includes(name) ? pinned.filter((id) => id !== name) : [...pinned, name]
    updateSettings.mutate({ pinnedProviders: next })
  }

  /**
   * Multi-select filters. An empty set means "everything", which is the same rule the rest of the
   * app uses for an allowlist with no entries (empty = all), so a cleared filter never means "none".
   */
  const [filters, setFilters] = useState<Set<string>>(new Set())
  const toggleFilter = (key: string) => {
    setFilters((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  /**
   * `deepseek_web` is a routing target, not a provider the operator picks: it is
   * reached by choosing "Web" under DeepSeek, which the add dialog translates
   * into this id. Listing it here would offer a card whose Add Account button
   * has nothing to ask for, so it is filtered out of both this page and the
   * dialog's provider list.
   */
  const allProviders = (providers ?? [])
    .filter((p: any) => p.name !== "deepseek_web")
    .map((p: any) => {
      // Every account of this provider: the dot reports whether ROUTING will work, which one
      // healthy credential answers and a single `.find()` cannot (it may be the expired one).
      const own = (accounts ?? []).filter((a: any) => a.provider === p.name)
      return { ...p, accounts: own, account: own[0], urlName: toUrlName(p.name), pinned: pinned.includes(p.name) }
    })

  /*
   * Two lists, one search.
   *
   * `primary` is what the gateway supports plus the promoted catalogue entries (Zhipu's two GLM
   * account types): cards, because each is a provider someone is expected to configure.
   * `catalogue` is every other id models.dev publishes, reachable through the generic
   * OpenAI-compatible adapter. The search filters BOTH - a person looking for a provider does not
   * know which of the two lists it is in, so making them use the wrong one first is the whole bug.
   */
  /*
   * Three groups, no duplicates between them.
   *
   * `connected` is what the operator already runs - the first thing they open this page for is to
   * see whether a provider is set up, not to browse 331 ids. `personal` is the starting grid:
   * everything the gateway expects you to configure first. `catalogue` is the alphabetical tail,
   * including the spec'd providers that read as "paste this key into your client" rather than
   * "configure this" (`primary: false` on the server).
   */
  const byLabel = (a: any, b: any) => a.label.localeCompare(b.label)
  /** Pinned first, in pin order - the whole point of pinning is that it is not alphabetical. */
  const pinnedProviders = pinned
    .map((name) => allProviders.find((p: any) => p.name === name))
    .filter(Boolean) as any[]

  /*
   * Membership, not subtraction: a provider can be pinned AND configured, and the filters are
   * independent questions ("show me what I starred", "show me what is set up"). The groups below
   * subtract by priority so a card is rendered once - Pinned, then Configured, then Personal, then
   * the tail - and the filters decide which of those groups are visible.
   */
  const connected = allProviders
    .filter((p: any) => p.account && p.pinned !== true)
    .sort(byLabel)
  const personal = allProviders
    .filter(
      (p: any) =>
        !p.account &&
        p.pinned !== true &&
        (p.promoted === true || (p.configured !== false && p.primary !== false)),
    )
    .sort(byLabel)
  const catalogue = allProviders
    .filter((p: any) => !p.account && p.pinned !== true && !personal.includes(p))
    .sort(byLabel)

  // Measure the actual content width (sidebar included) and pick 1-5 columns
  // so cards stay ~280px+. ResizeObserver reacts to window and sidebar changes.
  /**
   * One search for both lists, and the tail's "show more" step: 300+ rows at once is a scroll, not a
   * list. Lettering the tail is what makes it navigable when the search is empty.
   */
  const [query, setQuery] = useState("")
  const [catalogueLimit, setCatalogueLimit] = useState(60)

  const matches = (provider: any) => {
    const needle = query.trim().toLowerCase()
    if (!needle) return true
    return (
      provider.label.toLowerCase().includes(needle) ||
      provider.name.toLowerCase().includes(needle) ||
      (provider.doc ?? "").toLowerCase().includes(needle)
    )
  }

  const providerMatches = matches
  const filteredConnected = connected.filter(matches)
  const filteredPersonal = personal.filter(matches)
  const filteredCatalogue = catalogue.filter(matches)

  /**
   * The tail grouped under A–Z headers.
   *
   * Sorted by label already; `sections` adds the first letter and skips empty buckets, so the
   * letters follow the data instead of printing a full alphabet nobody can scroll past. A leading
   * non-letter (a digit, an emoji) goes under "#" rather than inventing a heading for it.
   */
  const sections = filteredCatalogue.slice(0, catalogueLimit).reduce<
    { letter: string; rows: any[] }[]
  >((groups, provider) => {
    const letter = provider.label.charAt(0).toUpperCase()
    const key = /[A-Z]/.test(letter) ? letter : "#"
    const last = groups[groups.length - 1]
    if (last?.letter === key) last.rows.push(provider)
    else groups.push({ letter: key, rows: [provider] })
    return groups
  }, [])

  const gridRef = useRef<HTMLDivElement>(null)
  const [cols, setCols] = useState(1)
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    const update = () => setCols(Math.max(1, Math.min(5, Math.floor(el.clientWidth / 280))))
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const gridCols = ["grid-cols-1", "grid-cols-2", "grid-cols-3", "grid-cols-4", "grid-cols-5"][cols - 1]
  // One compact list on a phone (same rows as the A–Z tail), the card grid on wider screens.
  const providerGrid = `grid max-md:grid-cols-1! ${gridCols} gap-0 divide-y divide-border overflow-hidden rounded-xl border bg-card md:gap-4 md:divide-y-0 md:overflow-visible md:rounded-none md:border-0 md:bg-transparent`

  return (
    <div ref={gridRef}>
      {/*
        No heading, no lede, no "5 of 11 connected" tally: the app header already says
        "Providers", the grid is the page, and a filled dot needs no sentence to explain
        it - the count restated what the grid shows. Routing lives in Settings: which
        account pays is an operating decision, not a property of this list.
      */}

      {/*
        One search, at the top, above both lists: a person looking for a provider does not know
        whether the gateway supports it or merely can reach it, and a search that only filtered the
        tail made the supported cards look absent from the results.
      */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {/*
          Multi-select, union semantics: chips narrow WHICH groups render, and none selected means
          everything. `array`-of-chips rather than a select because there are three of them and the
          state is visible while you use it.
        */}
        {[
          { key: "pinned", label: "Pinned" },
          { key: "configured", label: "Configured" },
          { key: "personal", label: "Personal" },
          { key: "catalogue", label: "Catalogue" },
        ].map((chip) => {
          const active = filters.has(chip.key)
          return (
            <Button
              key={chip.key}
              type="button"
              size="sm"
              variant={active ? "secondary" : "outline"}
              aria-pressed={active}
              onClick={() => toggleFilter(chip.key)}
              className="h-7 rounded-full px-2.5 text-xs"
            >
              {chip.label}
            </Button>
          )
        })}
        {filters.size > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setFilters(new Set())}
            className="h-7 px-2 text-xs text-muted-foreground"
          >
            Clear
          </Button>
        ) : null}
      </div>

      <div className="mb-4 flex items-center gap-2">
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search providers"
            aria-label="Search providers"
            // `pe-20`: room for the count inside the field, so the text cannot run under it.
            className="h-8 ps-8 pe-20"
          />
          {/*
            The count belongs to the field, not beside it: sitting outside, it read as an unrelated
            caption and pushed the input to a fixed width on a phone. Inside, it is what the search
            just did, in the place the eye already is.
          */}
          {query.trim() ? (
            <span
              aria-live="polite"
              className="pointer-events-none absolute end-2.5 top-1/2 -translate-y-1/2 text-[11px] tabular-nums text-muted-foreground"
            >
              {filteredConnected.length + filteredPersonal.length + filteredCatalogue.length} matched
            </span>
          ) : null}
        </div>
      </div>

      {isError ? (
        <Card>
          <CardContent className="text-center py-12 text-muted-foreground">
            Unable to load providers
          </CardContent>
        </Card>
      ) : isLoading ? (
        <div className={`grid ${gridCols} gap-4`}>
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i}>
              <CardHeader className="flex flex-row items-center gap-3 space-y-0">
                <Skeleton className="h-5 w-5" />
                <Skeleton className="h-5 w-24" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-5 w-16" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <>
          {/*
            Configured first: the page's first question is "what am I already running". Then the
            starting grid, then the tail. Desktop cards share one shape; on a phone the first
            groups collapse into the same compact rows as the A–Z tail, so a provider never changes
            size because of which list it landed in - and `space-y-8` spaces the groups, so a
            section cannot end up hugging the one above it because it was the one that forgot `mt`.
          */}
          <div className="space-y-8">
          {pinnedProviders.length > 0 && (filters.size === 0 || filters.has("pinned")) ? (
            <section>
              <h2 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
                <Pin className="size-3.5 text-muted-foreground" />
                Pinned
              </h2>
              <div className={providerGrid}>
                {pinnedProviders
                  .filter((provider) => providerMatches(provider))
                  .map((provider) => (
                    <ProviderCard
                      key={provider.name}
                      provider={provider}
                      pinned
                      onTogglePin={() => togglePin(provider.name)}
                    />
                  ))}
              </div>
            </section>
          ) : null}

          {filteredConnected.length > 0 && (filters.size === 0 || filters.has("configured")) ? (
            <section>
              <h2 className="mb-2 text-sm font-medium">Configured</h2>
              <div className={providerGrid}>
                {filteredConnected.map((provider: any) => (
                  <ProviderCard key={provider.name} provider={provider} onTogglePin={() => togglePin(provider.name)} />
                ))}
              </div>
            </section>
          ) : null}

          {filteredPersonal.length > 0 && (filters.size === 0 || filters.has("personal")) ? (
            <section className="mt-8">
              <h2 className="mb-2 text-sm font-medium">Personal</h2>
              <div className={providerGrid}>
                {filteredPersonal.map((provider: any) => (
                  <ProviderCard key={provider.name} provider={provider} onTogglePin={() => togglePin(provider.name)} />
                ))}
              </div>
            </section>
          ) : null}

          {filteredConnected.length === 0 && filteredPersonal.length === 0 && query.trim() ? (
            <p className="text-sm text-muted-foreground">No configured provider matches that search.</p>
          ) : null}
          </div>
        </>
      )}

      {/*
        Everything else models.dev knows, lettered A-Z. No heading: the search above already scopes
        it, and "Also available" plus a count was a second title over a list whose first letter is
        the only navigation it needs. A row without a documented base URL still opens the add dialog
        - the endpoint field is the same one every api-key provider has.
      */}
      {filteredCatalogue.length > 0 && (filters.size === 0 || filters.has("catalogue")) ? (
        <section className="mt-8 space-y-4">
          {sections.map((group) => (
            <div key={group.letter}>
              <h2 className="sticky top-0 z-10 mb-1 bg-background/95 px-1 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground backdrop-blur">
                {group.letter}
              </h2>
              <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
                {group.rows.map((provider: any) => (
                  <ProviderCompactRow
                    key={provider.name}
                    provider={provider}
                    onTogglePin={() => togglePin(provider.name)}
                  />
                ))}
              </div>
            </div>
          ))}
          {filteredCatalogue.length > catalogueLimit ? (
            <Button
              variant="ghost"
              size="sm"
              className="w-full text-muted-foreground"
              onClick={() => setCatalogueLimit((n) => n + 60)}
            >
              Show {Math.min(60, filteredCatalogue.length - catalogueLimit)} more
            </Button>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
