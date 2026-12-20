import { useState } from "react"
import { AlertTriangle, Bell, Plus, Send, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { WebhooksSkeleton } from "@/components/page-skeletons"
import { PageHeaderActions } from "@/components/page-header-actions"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Section, SectionHeader } from "@/components/section"
import { ScrollArea } from "@/components/ui/scroll-area"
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

const EVENT_LABELS: Record<string, string> = {
  "request.refused": "Request refused",
  "request.failed": "Request failed",
  "account.quarantined": "Account quarantined",
  "budget.threshold": "Budget threshold",
  "credential.expiring": "Credential expiring",
}

function eventLabel(type: string): string {
  if (EVENT_LABELS[type]) return EVENT_LABELS[type]
  return type
    .split(".")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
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
 * The page owns no title: the app header prints it. The body has two sections:
 * the delivery counters and the configured endpoints.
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
      <PageHeaderActions>
        {addButton}
      </PageHeaderActions>

      <Section>
        <SectionHeader title="Overview" />
        {data?.stats ? (
          <StatStrip columns={4}>
            <Stat label="Delivered" value={data.stats.delivered} />
            <Stat label="Failed" value={data.stats.failed} />
            <Stat label="Suppressed" value={data.stats.throttled} />
            <Stat label="In flight" value={data.stats.pending} />
          </StatStrip>
        ) : null}
      </Section>

      <Section>
        <SectionHeader title="Endpoints" />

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
          <WebhooksSkeleton variant="rows" />
        ) : rows.length === 0 ? (
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bell />
              </EmptyMedia>
              <EmptyTitle>No webhooks yet</EmptyTitle>
              <EmptyDescription>
                Alerts still appear in the log and on the dashboard. Add a webhook to forward
                them.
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
                    {row.events.length === 0
                      ? "Every event type"
                      : row.events.map(eventLabel).join(", ")}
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
    <ResponsiveDialog open onOpenChange={(open) => !open && onClose()} snapPoints={[0.92]}>
      <ResponsiveDialogContent className="sm:max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>{existing ? "Edit webhook" : "Add webhook"}</ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            Sends a signed JSON POST when selected events occur.
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5">
            <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="hook-name">Name</Label>
              <Input
                id="hook-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ops Slack relay"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="hook-url">URL</Label>
              <Input
                id="hook-url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/waypoint"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="hook-secret">Signing secret</Label>
              <Input
                id="hook-secret"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={
                  existing?.hasSecret ? "Leave empty to keep the current secret" : "Optional"
                }
              />
            </div>
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-4">
                <Label>Events</Label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {selected.length === 0 ? "All events" : `${selected.length} selected`}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                Nothing selected means every event type.
              </p>
              <ScrollArea className="rounded-lg border border-border" viewportClassName="max-h-64">
                <div className="space-y-1 p-1">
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
                            checked === true
                              ? [...prev, event.type]
                              : prev.filter((t) => t !== event.type),
                          )
                        }
                      />
                      <span className="min-w-0">
                        <span className="text-xs font-medium">{eventLabel(event.type)}</span>
                        <span className="block text-xs text-muted-foreground">
                          {event.description}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </ScrollArea>
            </div>
          </div>
          </ScrollArea>
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy}>
            {busy ? "Saving..." : "Save"}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

