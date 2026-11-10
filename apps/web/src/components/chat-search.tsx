"use client"

import * as React from "react"
import {
  FileText,
  MessagesSquare,
  MessageSquare,
  Search as SearchIcon,
  X,
} from "lucide-react"

import api from "@/lib/api"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"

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
 * The shell is the repo's `ResponsiveDialog`: a centred dialog on a desktop, a
 * bottom drawer on a phone, with snap points so the sheet can sit at half height
 * while typing and be pulled up to read results.
 */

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

function cacheKey(scope: SearchScope, query: string): string {
  return `${scope}:${query.trim().toLowerCase()}`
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

const SCOPES: { id: SearchScope; label: string; hint: string }[] = [
  { id: "all", label: "All", hint: "Search chats, messages and documents" },
  { id: "chats", label: "Chats", hint: "Search conversation titles" },
  { id: "messages", label: "Messages", hint: "Search what was said in every conversation" },
  { id: "documents", label: "Documents", hint: "Search your knowledge entries" },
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

function ResultRow({
  item,
  query,
  onOpen,
}: {
  item: SearchItem
  query: string
  onOpen: (item: SearchItem) => void
}) {
  const Icon = item.kind === "document" ? FileText : item.kind === "message" ? MessageSquare : MessagesSquare
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className="flex w-full items-start gap-3 rounded-md px-2 py-2 text-start transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
    >
      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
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
      <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">{formatResultDate(item.date)}</span>
    </button>
  )
}

function SkeletonRows() {
  return (
    <div className="space-y-1 px-1">
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="flex items-start gap-3 px-1 py-2">
          <Skeleton className="size-8 shrink-0 rounded-md" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-2/5 rounded-sm" />
            <Skeleton className="h-3 w-4/5 rounded-sm" />
          </div>
          <Skeleton className="h-3 w-10 shrink-0 rounded-sm" />
        </div>
      ))}
    </div>
  )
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
  const [scope, setScope] = React.useState<SearchScope>("all")
  const [query, setQuery] = React.useState("")
  const [items, setItems] = React.useState<SearchItem[] | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const requestSeq = React.useRef(0)

  React.useEffect(() => {
    hydrateCache()
  }, [])

  /*
   * One effect owns the fetch: it reads the cache first (synchronously, so a hit
   * paints in the same frame) and only then schedules the debounced request.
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

    const key = cacheKey(scope, trimmed)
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
        const res = await api.get("/conversations/search", {
          params: { q: trimmed, scope },
        })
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
  }, [open, scope, query])

  const handleOpen = (item: SearchItem) => {
    onOpenChange(false)
    if (item.conversationId) onOpenConversation(item.conversationId)
    else onOpenDocument(item.id)
  }

  const activeScope = SCOPES.find((s) => s.id === scope) ?? SCOPES[0]

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} snapPoints={[0.5, 0.92]}>
      <ResponsiveDialogContent className="sm:max-w-xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>Search</ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        <div className="flex min-h-0 flex-col gap-3 px-4 pb-4">
          {/*
            The scope filters come BEFORE the field: which corpus you are
            searching decides what a result even means, so it is picked first.

            A `ToggleGroup`, not a `ButtonGroup`: these buttons toggle a STATE
            (which scope is active) rather than performing an action, and the
            component docs draw exactly that line. `spacing={0}` joins the
            segments into one control, and the group is single-select so a scope
            is always chosen - clicking the active segment must not clear it.
          */}
          <ToggleGroup
            aria-label="Search scope"
            value={[scope]}
            onValueChange={(value) => {
              if (value.length > 0) setScope(value[0] as SearchScope)
            }}
            variant="outline"
            spacing={0}
            className="w-full"
          >
            {SCOPES.map((entry) => (
              <ToggleGroupItem
                key={entry.id}
                value={entry.id}
                title={entry.hint}
                className="flex-1"
              >
                {entry.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>

          <div className="relative flex items-center">
            <SearchIcon className="pointer-events-none absolute start-2.5 size-4 text-muted-foreground" />
            <Input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={activeScope.hint}
              aria-label={activeScope.hint}
              className="ps-8 pe-9"
            />
            {query.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="absolute end-1"
                onClick={() => setQuery("")}
                aria-label="Clear"
                title="Clear"
              >
                <X className="size-4" />
              </Button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <SkeletonRows />
            ) : failed ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                Search failed. Try again.
              </p>
            ) : items === null ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                Type to search {activeScope.label.toLowerCase()}.
              </p>
            ) : items.length === 0 ? (
              <p className={cn("px-2 py-6 text-center text-xs text-muted-foreground")}>
                Nothing matches &ldquo;{query.trim()}&rdquo; in {activeScope.label.toLowerCase()}.
              </p>
            ) : (
              <div className="space-y-0.5">
                {items.map((item) => (
                  <ResultRow key={`${item.kind}:${item.id}`} item={item} query={query} onOpen={handleOpen} />
                ))}
              </div>
            )}
          </div>
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
