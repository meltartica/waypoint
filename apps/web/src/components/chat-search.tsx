"use client"

import * as React from "react"
import { FileText, Filter, MessagesSquare, MessageSquare, X } from "lucide-react"

import api from "@/lib/api"
import { cn } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command"

/*
 * Chat search.
 *
 * One dialog, three scopes, and a cache in front of the network:
 *
 *  - `chats` matches conversation titles, `messages` matches what was said in a
 *    conversation (with the surrounding line), `documents` matches the user's
 *    knowledge entries.
 *  - The server bounds every scope at 20 rows, so the dialog never renders an
 *    unbounded list and the query stays a single indexed read per scope.
 *  - Results are cached per (scope, query) for five minutes in memory AND in
 *    sessionStorage, so reopening the dialog or retyping a query costs no round
 *    trip. The storage copy is capped at 40 entries and is dropped entirely if
 *    the quota rejects it - a search cache is never worth an exception.
 *  - Requests are debounced (200ms) and stale ones are aborted by sequence
 *    number, so a fast typist never sees an older answer overwrite a newer one.
 *
 * The shell is a `CommandDialog` - a command palette, not a drawer.
 *
 * Two reasons. The drawer existed to host a scope picker above a text field, and that picker was the
 * wrong control: a person searching for "hydrogen" does not know whether it was in a title, a message
 * or a document, and choosing first means guessing before seeing. A palette searches EVERY scope at
 * once and groups the answer by kind, which is both fewer taps and the idiom the component is for.
 * And `Command` brings arrow-key navigation, Enter to open, and `⌘K`-style focus management that the
 * hand-rolled rows never had.
 */

/** The API still takes a scope; the palette always asks for `all` and groups the answer. */
export type SearchScope = "all" | "chats" | "messages" | "documents"

export interface SearchItem {
  kind: "chat" | "message" | "document"
  id: string
  conversationId: string | null
  title: string
  snippet: string | null
  role?: string | null
  date: string
}

const CACHE_TTL_MS = 5 * 60_000
const CACHE_STORAGE_KEY = "waypoint.chatsearch.v1"
const CACHE_MAX_ENTRIES = 40

type CacheEntry = { at: number; items: SearchItem[] }

const memoryCache = new Map<string, CacheEntry>()
let cacheHydrated = false

function cacheKey(query: string): string {
  return query.trim().toLowerCase()
}

function hydrateCache(): void {
  if (cacheHydrated) return
  cacheHydrated = true
  try {
    const raw = window.sessionStorage.getItem(CACHE_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, CacheEntry>
    const now = Date.now()
    for (const [key, entry] of Object.entries(parsed)) {
      if (entry && now - entry.at < CACHE_TTL_MS) memoryCache.set(key, entry)
    }
  } catch {
    /* A corrupt or absent cache is simply an empty cache. */
  }
}

function persistCache(): void {
  try {
    const now = Date.now()
    const entries = [...memoryCache.entries()]
      .filter(([, entry]) => now - entry.at < CACHE_TTL_MS)
      .slice(-CACHE_MAX_ENTRIES)
    window.sessionStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    /* Quota or a privacy mode that refuses storage; the memory copy still works. */
  }
}

/** Today shows a time, anything older a short date - the same rule the history rows use. */
function formatResultDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  return sameDay
    ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

/** One group per kind, in the order a search should read: the thread, then what was said, then notes. */
const GROUPS: { kind: SearchItem["kind"]; heading: string }[] = [
  { kind: "chat", heading: "Chats" },
  { kind: "message", heading: "Messages" },
  { kind: "document", heading: "Documents" },
]

/**
 * The matched keyword, marked inside a result.
 *
 * Case-insensitive and every occurrence, because the server matched
 * case-insensitively and a row that highlighted only the first hit would make
 * the others look like a different word. `mark` rather than a styled span: it is
 * the element for exactly this, and assistive tech announces it as marked text.
 */
function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim()
  if (!needle) return <>{text}</>

  const lowerText = text.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: React.ReactNode[] = []
  let cursor = 0
  let key = 0

  while (cursor < text.length) {
    const at = lowerText.indexOf(lowerNeedle, cursor)
    if (at < 0) {
      parts.push(text.slice(cursor))
      break
    }
    if (at > cursor) parts.push(text.slice(cursor, at))
    parts.push(
      <mark key={key++} className="rounded-sm bg-primary/25 px-0.5 text-foreground">
        {text.slice(at, at + needle.length)}
      </mark>,
    )
    cursor = at + needle.length
  }

  return <>{parts}</>
}



export function ChatSearchDialog({
  open,
  onOpenChange,
  onOpenConversation,
  onOpenDocument,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenConversation: (id: string) => void
  onOpenDocument: (id: string) => void
}) {
  const [query, setQuery] = React.useState("")
  /**
   * Which kind is being shown, or null for all of them.
   *
   * A filter of the palette rather than of the server: `scope=all` already returned every kind in one
   * round trip (that is what made this a palette), so narrowing to Chats is a local decision that costs
   * nothing and can be undone without another request. The badge on the input says which filter is in
   * force, because a list that is quietly missing rows is the worst kind of filter.
   */
  const [filter, setFilter] = React.useState<SearchItem["kind"] | null>(null)
  const [items, setItems] = React.useState<SearchItem[] | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const requestSeq = React.useRef(0)

  React.useEffect(() => {
    hydrateCache()
  }, [])

  /*
   * One effect owns the fetch: it reads the cache first (synchronously, so a hit paints in the same
   * frame) and only then schedules the debounced request.
   */
  React.useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      setItems(null)
      setLoading(false)
      setFailed(false)
      return
    }

    const key = cacheKey(trimmed)
    const hit = memoryCache.get(key)
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      setItems(hit.items)
      setLoading(false)
      setFailed(false)
      return
    }

    const seq = ++requestSeq.current
    setLoading(true)
    setFailed(false)

    const timer = window.setTimeout(async () => {
      try {
        // `scope: "all"` always: the palette groups by kind instead of asking which corpus first.
        const res = await api.get("/conversations/search", { params: { q: trimmed, scope: "all" } })
        if (seq !== requestSeq.current) return
        const next = (res.data?.data?.items ?? []) as SearchItem[]
        memoryCache.set(key, { at: Date.now(), items: next })
        persistCache()
        setItems(next)
      } catch {
        if (seq !== requestSeq.current) return
        setFailed(true)
        setItems([])
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    }, 200)

    return () => window.clearTimeout(timer)
  }, [open, query])

  const handleOpen = (item: SearchItem) => {
    onOpenChange(false)
    if (item.conversationId) onOpenConversation(item.conversationId)
    else onOpenDocument(item.id)
  }

  const matching = (items ?? []).filter((item) => !filter || item.kind === filter)
  const grouped = GROUPS.map((group) => ({
    ...group,
    rows: matching.filter((item) => item.kind === group.kind),
  })).filter((group) => group.rows.length > 0)

  const filterLabel = filter ? (GROUPS.find((group) => group.kind === filter)?.heading ?? filter) : null
  const filterGroups = GROUPS.filter(
    (group) => group.kind !== filter && (items ?? []).some((item) => item.kind === group.kind),
  )

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search"
      description="Search chats, messages and documents"
      className="sm:max-w-xl [&_[data-slot=dialog-content]]:p-0"
    >
      {/*
        `shouldFilter={false}`: the results are the SERVER's. cmdk's own filter is a substring match
        over rendered text, which would hide a row the server matched on a word the snippet trimmed.

        `Command` is the context every part below needs - `CommandDialog` only supplies the dialog.
      */}
      <Command shouldFilter={false}>
      <div className="relative">
        <CommandInput
          value={query}
          onValueChange={setQuery}
          // Room for the badge, so typed text never runs under it.
          className={filter ? "pe-24" : undefined}
          placeholder="Search chats, messages and documents…"
        />
        {/* The applied filter, where the query is - with its own way out. */}
        {filterLabel ? (
          /*
           * The overlay spans the input row (the wrapper has `p-1 pb-0`), so `items-center` is what
           * centres the badge. `top-1/2` measured the wrapper's uneven padding and sat 2px high.
           */
          <div className="pointer-events-none absolute inset-x-0 top-1 bottom-0 flex items-center justify-end pe-2">
            <Badge
              variant="secondary"
              className="pointer-events-auto gap-1 text-[10px] font-normal"
            >
              {filterLabel}
              <button
                type="button"
                onClick={() => setFilter(null)}
                aria-label={`Clear the ${filterLabel} filter`}
                className="rounded-sm opacity-70 transition-opacity hover:opacity-100"
              >
                <X className="size-3" />
              </button>
            </Badge>
          </div>
        ) : null}
      </div>
      {/*
        `shouldFilter={false}`: the results are the SERVER's. Command's own filter is a substring match
        over the rendered text, which would hide a row the server matched on a word in a message body
        that the snippet happens to have trimmed.
      */}
      <CommandList className="max-h-[50dvh] max-md:max-h-none! max-md:min-h-0 max-md:flex-1">
        {/*
          The filters are items, not chips above the field: the palette is keyboard-driven, and an item
          is reachable with the arrow keys like every row below it. Only the kinds actually present are
          offered, so a filter that would empty the list is never proposed.
        */}
        {!loading && filterGroups.length > 0 ? (
          <CommandGroup heading="Filter">
            {filterGroups.map((group) => (
              <CommandItem
                key={`filter:${group.kind}`}
                value={`filter:${group.kind}`}
                onSelect={() => setFilter(group.kind)}
                className="gap-2"
              >
                <Filter className="size-3.5 text-muted-foreground" />
                Only {group.heading.toLowerCase()}
                {/* `CommandShortcut` hides the invisible selection check, so the count meets the edge. */}
                <CommandShortcut className="text-[11px] tracking-normal tabular-nums">
                  {(items ?? []).filter((item) => item.kind === group.kind).length}
                </CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}

        {loading ? (
          <div className="py-6 text-center text-xs text-muted-foreground">Searching…</div>
        ) : failed ? (
          <CommandEmpty>Search failed. Try again.</CommandEmpty>
        ) : items === null ? (
          <CommandEmpty>Type to search chats, messages and documents.</CommandEmpty>
        ) : items.length === 0 ? (
          <CommandEmpty>Nothing matches “{query.trim()}”.</CommandEmpty>
        ) : matching.length === 0 ? (
          <CommandEmpty>
            Nothing in {filterLabel?.toLowerCase() ?? "this filter"} matches “{query.trim()}”.
          </CommandEmpty>
        ) : (
          grouped.map((group, index) => (
            <React.Fragment key={group.kind}>
              {index > 0 ? <CommandSeparator /> : null}
              <CommandGroup heading={group.heading}>
                {group.rows.map((item) => {
                  const Icon =
                    item.kind === "document" ? FileText : item.kind === "message" ? MessageSquare : MessagesSquare
                  return (
                    <CommandItem
                      key={`${item.kind}:${item.id}`}
                      value={`${item.kind}:${item.id}`}
                      onSelect={() => handleOpen(item)}
                      className="items-start gap-3 py-2"
                    >
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                        <Icon className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          <Highlight text={item.title} query={query} />
                        </span>
                        {item.snippet ? (
                          <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                            <Highlight text={item.snippet} query={query} />
                          </span>
                        ) : null}
                      </span>
                      <CommandShortcut className="shrink-0 pt-0.5 text-xs tracking-normal">
                        {formatResultDate(item.date)}
                      </CommandShortcut>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            </React.Fragment>
          ))
        )}
      </CommandList>
      </Command>
    </CommandDialog>
  )
}
