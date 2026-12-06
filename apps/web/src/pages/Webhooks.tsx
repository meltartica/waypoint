import { useState } from "react"
import { AlertTriangle, Bell, Plus, Send, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Section, SectionHeader } from "@/components/section"
import { Stat, StatStrip } from "@/components/stat-strip"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

interface WebhookRow {
  id: string
  name: string
  url: string
  events: string[]
  active: boolean
  hasSecret: boolean
  lastDeliveryAt: string | null
  lastStatus: number | null
  lastError: string | null
  failureCount: number
}

interface EventInfo {
  type: string
  description: string
}

function useWebhooks() {
  return useQuery({
    queryKey: ["webhooks"],
    queryFn: () =>
      api.get("/webhooks").then((r) => ({
        rows: r.data.data as WebhookRow[],
        stats: r.data.stats as { pending: number; delivered: number; failed: number; throttled: number },
      })),
  })
}

function useWebhookEvents() {
  return useQuery({
    queryKey: ["webhook-events"],
    queryFn: () => api.get("/webhooks/events").then((r) => r.data.data as EventInfo[]),
    staleTime: 5 * 60 * 1000,
  })
}

/** One line of delivery history: what was sent, and how the last attempt went. */
function deliveryLine(row: WebhookRow): string {
  const when = row.lastDeliveryAt
    ? `Last delivery ${new Date(row.lastDeliveryAt).toLocaleString()}${
        row.lastStatus ? `, status ${row.lastStatus}` : ", no response"
      }`
    : "Never delivered"
  return when
}

/**
 * Webhook destinations.
 *
 * The delivery outcome is shown per row rather than only logged, because the
 * failure mode of alerting is silent: an endpoint that stopped accepting calls
 * looks exactly like a week with no incidents. Nothing here auto-disables a
 * webhook for that reason - the count is displayed and the decision is the
 * operator's.
 *
 * The page owns no title: the app header prints it. What a page adds below the
 * header is the section it is made of, which is why the list, the delivery
 * counters and the empty state all hang off one `Section`.
 */
export default function Webhooks() {
  const qc = useQueryClient()
  const { data, isLoading, isError } = useWebhooks()
  const { data: events } = useWebhookEvents()
  const [editing, setEditing] = useState<WebhookRow | null>(null)
  const [creating, setCreating] = useState(false)

  const invalidate = () => qc.invalidateQueries({ queryKey: ["webhooks"] })

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/webhooks/${id}`),
    onSuccess: () => {
      toast.success("Webhook deleted")
      invalidate()
    },
    onError: () => toast.error("Could not delete the webhook"),
  })

  const test = useMutation({
    mutationFn: (id: string) => api.post(`/webhooks/${id}/test`).then((r) => r.data.data),
    onSuccess: (result: any) => {
      if (result?.lastStatus && result.lastStatus >= 200 && result.lastStatus < 300) {
        toast.success(`Endpoint answered ${result.lastStatus}`)
      } else {
        toast.error(`Delivery failed: ${result?.lastError ?? result?.lastStatus ?? "no response"}`)
      }
      invalidate()
    },
    onError: () => toast.error("Could not send a test"),
  })

  const toggle = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api.patch(`/webhooks/${id}`, { active }),
    onSuccess: invalidate,
    onError: () => toast.error("Could not update the webhook"),
  })

  const rows = data?.rows ?? []
  const addButton = (
    <Button size="sm" onClick={() => setCreating(true)}>
      <Plus className="size-4" />
      Add webhook
    </Button>
  )

  return (
    <div className="w-full space-y-8">
      <PageHeaderActions>{addButton}</PageHeaderActions>

      <Section>
        <SectionHeader
          title="Destinations"
          description="Where Waypoint sends alerts about failures, benched accounts and spend caps."
          meta={rows.length > 0 ? `${rows.length} configured` : undefined}
        />

        {data?.stats ? (
          <StatStrip columns={4}>
            <Stat
              label="Delivered"
              value={data.stats.delivered}
              hint="Accepted by the endpoint since this process started"
            />
            <Stat label="Failed" value={data.stats.failed} hint="Attempts that errored or timed out" />
            <Stat
              label="Suppressed"
              value={data.stats.throttled}
              hint="Held back by the repeat window so one recurring failure cannot flood the endpoint"
            />
            <Stat label="In flight" value={data.stats.pending} hint="Queued or being delivered now" />
          </StatStrip>
        ) : null}

        {isError ? (
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangle />
              </EmptyMedia>
              <EmptyTitle>Could not load webhooks</EmptyTitle>
              <EmptyDescription>This page needs permission to manage settings.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : rows.length === 0 ? (
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bell />
              </EmptyMedia>
              <EmptyTitle>No webhooks yet</EmptyTitle>
              <EmptyDescription>
                Alerts are written to the log and shown on this dashboard whether or not a webhook
                exists. Add one to hear about a failure without opening the dashboard.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>{addButton}</EmptyContent>
          </Empty>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {rows.map((row) => (
              <div
                key={row.id}
                className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{row.name}</span>
                    {!row.active ? <Badge variant="secondary">disabled</Badge> : null}
                    {row.hasSecret ? <Badge variant="outline">signed</Badge> : null}
                    {row.failureCount > 0 ? (
                      <Badge variant="destructive">
                        <AlertTriangle className="size-3" />
                        {row.failureCount} failed
                      </Badge>
                    ) : null}
                  </div>
                  <p className="truncate font-mono text-xs text-muted-foreground">{row.url}</p>
                  <p className="text-xs text-muted-foreground">
                    {row.events.length === 0 ? "Every event type" : row.events.join(", ")}
                    <span className="mx-1.5 text-border">|</span>
                    {deliveryLine(row)}
                  </p>
                  {row.lastError ? (
                    <p className="text-xs break-words text-destructive">{row.lastError}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Switch
                    checked={row.active}
                    aria-label={row.active ? `Disable ${row.name}` : `Enable ${row.name}`}
                    onCheckedChange={(checked) => toggle.mutate({ id: row.id, active: checked })}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => test.mutate(row.id)}
                    disabled={test.isPending}
                  >
                    <Send className="size-3.5" />
                    Test
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setEditing(row)}>
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Delete ${row.name}`}
                    onClick={() => remove.mutate(row.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>

      {(creating || editing) && events ? (
        <WebhookDialog
          events={events}
          existing={editing}
          onClose={() => {
            setCreating(false)
            setEditing(null)
          }}
          onSaved={invalidate}
        />
      ) : null}
    </div>
  )
}

function WebhookDialog({
  events,
  existing,
  onClose,
  onSaved,
}: {
  events: EventInfo[]
  existing: WebhookRow | null
  onClose: () => void
  onSaved: () => void
}) {
  const [name, setName] = useState(existing?.name ?? "")
  const [url, setUrl] = useState(existing?.url ?? "")
  const [secret, setSecret] = useState("")
  const [selected, setSelected] = useState<string[]>(existing?.events ?? [])
  const [busy, setBusy] = useState(false)

  const save = async () => {
    if (name.trim() === "" || url.trim() === "") {
      toast.error("A name and a URL are required.")
      return
    }
    setBusy(true)
    try {
      const body: Record<string, unknown> = { name: name.trim(), url: url.trim(), events: selected }
      // Only sent when typed, so editing a webhook does not silently clear a
      // secret that the form cannot show.
      if (secret !== "") body.secret = secret
      if (existing) await api.patch(`/webhooks/${existing.id}`, body)
      else await api.post("/webhooks", body)
      toast.success(existing ? "Webhook saved" : "Webhook created")
      onSaved()
      onClose()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{existing ? "Edit webhook" : "Add webhook"}</DialogTitle>
          <DialogDescription>
            Waypoint posts JSON to this URL. Each request carries an{" "}
            <code>X-Waypoint-Event</code> header and, when a secret is set, an{" "}
            <code>X-Waypoint-Signature</code> HMAC of the body.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="hook-name">Name</Label>
            <Input
              id="hook-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ops Slack relay"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="hook-url">URL</Label>
            <Input
              id="hook-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/waypoint"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="hook-secret">Signing secret</Label>
            <Input
              id="hook-secret"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={existing?.hasSecret ? "Leave empty to keep the current secret" : "Optional"}
            />
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-4">
              <Label>Events</Label>
              <span className="text-xs text-muted-foreground">
                {selected.length === 0 ? "All events" : `${selected.length} selected`}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Nothing selected means every event type.
            </p>
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-lg border border-border p-1">
              {events.map((event) => (
                <label
                  key={event.type}
                  className="flex cursor-pointer items-start gap-3 rounded-md px-2 py-1.5 hover:bg-muted/50"
                >
                  <Checkbox
                    className="mt-0.5"
                    checked={selected.includes(event.type)}
                    onCheckedChange={(checked) =>
                      setSelected((prev) =>
                        checked === true ? [...prev, event.type] : prev.filter((t) => t !== event.type),
                      )
                    }
                  />
                  <span className="min-w-0">
                    <span className="font-mono text-xs font-medium">{event.type}</span>
                    <span className="block text-xs text-muted-foreground">{event.description}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            {busy ? "Saving..." : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

