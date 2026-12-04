import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import { Stat, StatStrip } from "@/components/stat-strip"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

interface CacheEntry {
  id: string
  model: string
  provider: string
  hits: number
  savedUsd: number
  promptPreview: string
  createdAt: string
  expiresAt: string
}

interface CacheOverview {
  enabled: boolean
  ttlMs: number
  maxEntries: number
  entries: number
  expired: number
  hits: number
  savedUsd: number
  entriesList: CacheEntry[]
}

const usd = (value: number) =>
  `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`

/**
 * The prompt cache.
 *
 * Only deterministic requests are cached (an explicit `temperature: 0`), so this section
 * is about money rather than about configuration: what the gateway answered without
 * calling a provider, and what that avoided. Purging is a section-level action, so it
 * sits on the section header next to the state it acts on.
 */
export function PromptCacheCard() {
  const qc = useQueryClient()
  const { data, isLoading, isError } = useQuery({
    queryKey: ["prompt-cache"],
    queryFn: () => api.get("/cache").then((r) => r.data.data as CacheOverview),
    refetchInterval: 30_000,
  })

  const purge = useMutation({
    mutationFn: () => api.delete("/cache").then((r) => r.data.data as { removed: number }),
    onSuccess: (result) => {
      toast.success(`Cleared ${result.removed} cached ${result.removed === 1 ? "answer" : "answers"}`)
      qc.invalidateQueries({ queryKey: ["prompt-cache"] })
    },
    onError: () => toast.error("Could not clear the cache."),
  })

  return (
    <Section>
      <SectionHeader
        title="Prompt cache"
        description="Explicit temperature 0 requests are answered here. Hits log zero tokens and zero cost."
        actions={
          data && data.entries > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => purge.mutate()}
              disabled={purge.isPending}
            >
              <Trash2 className="size-3.5" />
              {purge.isPending ? "Clearing..." : "Clear cache"}
            </Button>
          ) : null
        }
      />

      {isError ? (
        <p className="text-sm text-destructive">Could not load the cache.</p>
      ) : isLoading ? (
        <Skeleton className="h-20 w-full" />
      ) : !data ? null : (
        <>
          <StatStrip columns={3}>
            <Stat label="Cached answers" value={data.entries.toLocaleString()} />
            <Stat label="Hits" value={data.hits.toLocaleString()} />
            <Stat
              label="Saved"
              value={usd(data.savedUsd)}
              hint="Estimated from the original tokens"
            />
          </StatStrip>

          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="secondary">TTL {Math.round(data.ttlMs / 60000)} min</Badge>
            <Badge variant="secondary">Cap {data.maxEntries.toLocaleString()}</Badge>
            {data.expired > 0 ? <span>{data.expired} expired, awaiting sweep</span> : null}
          </div>

          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {data.entriesList.length > 0 ? (
              <ul className="divide-y divide-border">
                {data.entriesList.slice(0, 8).map((entry) => (
                  <li key={entry.id} className="flex items-baseline gap-3 px-4 py-2 text-xs">
                    <span className="w-8 shrink-0 font-mono tabular-nums">{entry.hits}x</span>
                    <Badge variant="outline" className="shrink-0">
                      {entry.model}
                    </Badge>
                    <span className="truncate text-muted-foreground">{entry.promptPreview}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty className="border-0 px-4 py-6">
                <EmptyHeader>
                  <EmptyTitle>Nothing cached yet</EmptyTitle>
                  <EmptyDescription>
                    A client sending the same request twice with <code>temperature: 0</code> will
                    only pay for the first one.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>

          <SectionNote>
            Only requests with temperature 0 are cached. Anything else is never stored or served.
          </SectionNote>
        </>
      )}
    </Section>
  )
}

