import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus, Tag, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

interface Alias {
  alias: string
  target: string
  provider: string | null
  description: string | null
  enabled: boolean
}

interface AliasPayload {
  aliases: Alias[]
  models: { id: string; name: string; provider: string }[]
  providers: string[]
}

/** A `null` provider means "any capable provider"; a Select cannot carry `null` as a value. */
const ANY_PROVIDER = "any"

/**
 * Model aliases: a stable name a client can send instead of a real model id.
 *
 * The list is saved as a whole, so an edit cannot half-apply - and both failure modes
 * are stated on the section rather than discovered at request time: an alias cannot
 * shadow a real model id, and it cannot point at another alias (a chain would need
 * following, and a cycle between two would deadlock routing).
 *
 * It is a Section rather than a Card because it sits below the catalogue on the Models
 * page: one frame per section, and the page's own heading already says "Models".
 */
export function AliasesSection({ className }: { className?: string }) {
  const qc = useQueryClient()
  const { data, isLoading, isError } = useQuery({
    queryKey: ["aliases"],
    queryFn: () => api.get("/system/aliases").then((r) => r.data.data as AliasPayload),
  })
  const [draft, setDraft] = useState<Alias[] | null>(null)

  const rows = draft ?? data?.aliases ?? []

  const save = useMutation({
    mutationFn: (aliases: Alias[]) => api.put("/system/aliases", { aliases }).then((r) => r.data),
    onSuccess: (result: any) => {
      const unknown = result?.data?.unknownTargets ?? []
      if (unknown.length > 0) {
        // Saved, but flagged: the catalog is a snapshot that lags, and refusing the
        // save would make the feature useless for a new model.
        toast.warning(`Saved. The catalog has no price for: ${unknown.join(", ")}`)
      } else {
        toast.success("Aliases saved")
      }
      setDraft(null)
      qc.invalidateQueries({ queryKey: ["aliases"] })
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const update = (index: number, patch: Partial<Alias>) => {
    const next = [...rows]
    next[index] = { ...next[index], ...patch }
    setDraft(next)
  }

  const add = () => {
    setDraft([...rows, { alias: "", target: "", provider: null, description: null, enabled: true }])
  }

  const remove = (index: number) => setDraft(rows.filter((_, i) => i !== index))

  const dirty = draft !== null
  const providerItems = [
    { value: ANY_PROVIDER, label: "Any capable provider" },
    ...(data?.providers ?? []).map((p) => ({ value: p, label: p })),
  ]

  return (
    <Section className={className}>
      <SectionHeader
        title="Model aliases"
        description="Give a model a stable name so a client never has to be reconfigured when the id or the provider changes. An alias resolves to a real model id and may pin a provider. Aliases appear in /v1/models so clients can discover them."
        meta={dirty ? <Badge variant="secondary">Unsaved changes</Badge> : null}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={add}>
              <Plus className="size-3.5" />
              Add alias
            </Button>
            {dirty ? (
              <>
                <Button size="sm" onClick={() => save.mutate(rows)} disabled={save.isPending}>
                  {save.isPending ? "Saving..." : "Save aliases"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDraft(null)}
                  disabled={save.isPending}
                >
                  Discard
                </Button>
              </>
            ) : null}
          </div>
        }
      />

      {isError ? (
        <p className="text-sm text-destructive">Could not load aliases.</p>
      ) : isLoading ? (
        <Skeleton className="h-20 w-full" />
      ) : rows.length === 0 ? (
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Tag className="size-4" />
            </EmptyMedia>
            <EmptyTitle>No aliases yet</EmptyTitle>
            <EmptyDescription>
              Add one and a client can send "model": "fast" instead of a provider's id.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={add}>
              <Plus className="size-3.5" />
              Add alias
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((row, i) => (
            <div key={i} className="grid gap-3 p-3 sm:grid-cols-12 sm:items-end">
              <div className="space-y-1.5 sm:col-span-3">
                <Label className="text-xs" htmlFor={`alias-name-${i}`}>
                  Alias
                </Label>
                <Input
                  id={`alias-name-${i}`}
                  value={row.alias}
                  placeholder="fast"
                  onChange={(e) => update(i, { alias: e.target.value })}
                />
              </div>
              <div className="space-y-1.5 sm:col-span-4">
                <Label className="text-xs" htmlFor={`alias-target-${i}`}>
                  Target model
                </Label>
                <Input
                  id={`alias-target-${i}`}
                  value={row.target}
                  placeholder="qwen3.8-flash"
                  list={`alias-models-${i}`}
                  onChange={(e) => update(i, { target: e.target.value })}
                />
                <datalist id={`alias-models-${i}`}>
                  {(data?.models ?? []).map((m) => (
                    <option key={`${m.provider}:${m.id}`} value={m.id}>
                      {m.provider} · {m.name}
                    </option>
                  ))}
                </datalist>
              </div>
              <div className="space-y-1.5 sm:col-span-3">
                <Label className="text-xs">Pin to provider</Label>
                <Select
                  items={providerItems}
                  value={row.provider ?? ANY_PROVIDER}
                  onValueChange={(value) =>
                    update(i, { provider: value == null || value === ANY_PROVIDER ? null : value })
                  }
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Any capable provider" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY_PROVIDER}>Any capable provider</SelectItem>
                    {(data?.providers ?? []).map((p) => (
                      <SelectItem key={p} value={p}>
                        {p}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center justify-end gap-2 pb-1 sm:col-span-2">
                <Switch
                  checked={row.enabled}
                  onCheckedChange={(checked) => update(i, { enabled: checked })}
                  aria-label={`Enable alias ${row.alias || i + 1}`}
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => remove(i)}
                  aria-label={`Delete alias ${row.alias || i + 1}`}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <SectionNote>
        An alias cannot shadow a real model id, and it cannot point at another alias: a chain
        would need following, and a cycle between two would deadlock routing. Every alias needs a
        name and a target.
      </SectionNote>
    </Section>
  )
}

