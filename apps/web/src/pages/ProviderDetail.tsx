import { useState, useEffect, useRef } from "react"
import { useParams, Link } from "react-router-dom"
import { useAccounts, useDeleteAccount, useMe, useProviders, useSettings, useSyncPrices, useToggleModel, useUpdateSettings, useRenewOAuth } from "@/hooks/useApi"
import { useFillHeight } from "@/hooks/use-fill-height"
import { hasPermission } from "@waypoint/types"
import { providerLogos, providerLabels, toApiName } from "./Providers"
import { ArrowLeft, Trash2, Key, Play, CheckCircle, XCircle, Loader2, RefreshCw, Download, Copy, Check, X, AlertTriangle, Clock } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { AddAccountDialog } from "@/components/add-account-dialog"
import { BulkAddAccountsDialog } from "@/components/bulk-add-accounts-dialog"
import { EditAccountDialog } from "@/components/edit-account-dialog"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

export default function ProviderDetail() {
  const { providerName } = useParams<{ providerName: string }>()
  const apiName = toApiName(providerName ?? "")
  const { data: accounts, isLoading } = useAccounts()
  // A direct load of this URL has no catalogue in memory yet, so the page asks
  // for it itself rather than relying on the user having visited the list first.
  useProviders()
  const deleteAccount = useDeleteAccount()

  const providerAccounts = (accounts ?? []).filter((a: any) => a.provider === apiName)
  const label = providerLabels[providerName ?? ""] ?? providerName
  const logo = providerLogos[providerName ?? ""]

  // 2 columns only when the content area (sidebar included) is wide enough.
  const gridRef = useRef<HTMLDivElement>(null)
  const [twoCols, setTwoCols] = useState(false)
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    const update = () => setTwoCols(el.clientWidth >= 900)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return (
    <div ref={gridRef}>
      <div className="flex flex-wrap items-center gap-4 mb-6">
        <Link to="/console/providers">
          <Button variant="ghost" size="icon">
            <ArrowLeft size={18} />
          </Button>
        </Link>
        <div className="flex items-center gap-3">
          {logo && (
            <img
              src={logo}
              alt={label}
              className="h-8 w-8 object-contain dark:grayscale dark:brightness-0 dark:invert"
            />
          )}
          <p className="text-sm text-muted-foreground">
            {providerAccounts.length} account{providerAccounts.length !== 1 ? "s" : ""}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <BulkAddAccountsDialog provider={apiName} />
          <AddAccountDialog provider={apiName} />
        </div>
      </div>

      <div className={`grid gap-6 ${twoCols ? "grid-cols-2" : "grid-cols-1"}`}>
        {/* Accounts List */}
        <div className="space-y-3">
          <h3 className="text-lg font-semibold">Accounts</h3>
          {isLoading ? (
            Array.from({ length: 2 }).map((_, i) => (
              <Skeleton key={i} className="h-20 w-full" />
            ))
          ) : providerAccounts.length === 0 ? (
            <Card>
              <CardContent>
                <Empty className="border-0">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Key />
                    </EmptyMedia>
                    <EmptyTitle>No accounts configured</EmptyTitle>
                    <EmptyDescription>
                      Add a {label} account to start routing requests.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <AddAccountDialog provider={apiName} />
                  </EmptyContent>
                </Empty>
              </CardContent>
            </Card>
          ) : (
            providerAccounts.map((account: any) => (
              <AccountCard
                key={account.id}
                account={account}
                onDelete={() => deleteAccount.mutate(account.id)}
              />
            ))
          )}
        </div>

        {/* Available Models */}
        <div className="space-y-3">
          <h3 className="text-lg font-semibold">Available Models</h3>
          <ModelsCard providerName={apiName} providerLabel={label} />
        </div>
      </div>

      {/* Per-caller override, applied to your requests only */}
      <div className="mt-6">
        <ProviderOverrideCard provider={apiName} label={label} />
      </div>
    </div>
  )
}

/**
 * Endpoint and header overrides for this provider (`ProviderConfig`).
 *
 * The row, the type and the API existed with nothing reading them; this is the
 * surface that makes them real. Two things the copy has to say, because both are
 * surprising otherwise:
 *
 *  - **It applies to YOUR requests only.** Accounts are shared infrastructure, so
 *    without that sentence an operator would reasonably expect to be editing the
 *    endpoint everybody uses.
 *  - **Your own headers cannot replace the provider's.** The credential headers
 *    win in the merge (`withCustomHeaders`), so an Authorization override here is
 *    silently not honoured. Saying so beats a mystery "it works but not with that
 *    header".
 */
function ProviderOverrideCard({ provider, label }: { provider: string; label: string }) {
  const [endpoint, setEndpoint] = useState("")
  const [headers, setHeaders] = useState<{ key: string; value: string }[]>([])
  const [active, setActive] = useState(true)
  const [saved, setSaved] = useState<{ endpoint: string | null; headers: { key: string; value: string }[] } | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    api
      .get(`/config/${provider}`)
      .then(({ data }) => {
        if (cancelled) return
        const row = data?.data
        const stored = row?.customHeaders ?? null
        setEndpoint(row?.endpoint ?? "")
        setActive(row?.active ?? true)
        setHeaders(stored ? Object.entries(stored).map(([key, value]) => ({ key, value: String(value) })) : [])
        setSaved({
          endpoint: row?.endpoint ?? null,
          headers: stored ? Object.entries(stored).map(([key, value]) => ({ key, value: String(value) })) : [],
        })
      })
      .catch(() => {
        if (!cancelled) toast.error("Could not load the override for this provider")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [provider])

  const configured = Boolean(saved?.endpoint) || (saved?.headers.length ?? 0) > 0

  const save = async () => {
    setSaving(true)
    try {
      const customHeaders: Record<string, string> = {}
      for (const row of headers) {
        if (row.key.trim() !== "") customHeaders[row.key.trim()] = row.value
      }
      await api.put(`/config/${provider}`, {
        endpoint: endpoint.trim() === "" ? null : endpoint.trim(),
        customHeaders: Object.keys(customHeaders).length > 0 ? customHeaders : null,
        active,
      })
      setSaved({
        endpoint: endpoint.trim() === "" ? null : endpoint.trim(),
        headers: Object.entries(customHeaders).map(([key, value]) => ({ key, value })),
      })
      toast.success(`Saved the ${label} override`)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setSaving(false)
    }
  }

  const clear = async () => {
    setSaving(true)
    try {
      await api.delete(`/config/${provider}`)
      setEndpoint("")
      setHeaders([])
      setActive(true)
      setSaved(null)
      toast.success(`Cleared the ${label} override`)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg font-semibold">Endpoint and headers</CardTitle>
        <CardDescription>
          Override where {label} requests go, or add headers it needs. Applies to the requests you send,
          not to everyone using this gateway, and your headers cannot replace the credential ones.
          {configured ? " An override is currently active for your requests." : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <>
            <div className="space-y-2">
              <Label htmlFor="provider-endpoint">Endpoint</Label>
              <Input
                id="provider-endpoint"
                placeholder={`Leave empty to use the default endpoint for ${label}`}
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Absolute http or https URL. Empty uses the provider default.
              </p>
            </div>

            <div className="space-y-2">
              <Label>Custom headers</Label>
              {headers.length === 0 ? (
                <p className="text-xs text-muted-foreground">None. No extra header is sent.</p>
              ) : (
                headers.map((row, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <Input
                      className="flex-1"
                      placeholder="x-tenant-id"
                      value={row.key}
                      onChange={(e) =>
                        setHeaders((prev) => prev.map((h, j) => (j === i ? { ...h, key: e.target.value } : h)))
                      }
                    />
                    <Input
                      className="flex-1"
                      placeholder="value"
                      value={row.value}
                      onChange={(e) =>
                        setHeaders((prev) => prev.map((h, j) => (j === i ? { ...h, value: e.target.value } : h)))
                      }
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => setHeaders((prev) => prev.filter((_, j) => j !== i))}
                    >
                      <X size={14} />
                    </Button>
                  </div>
                ))
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => setHeaders((prev) => [...prev, { key: "", value: "" }])}
              >
                Add header
              </Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-4">
              <label className="flex items-center gap-3 text-sm">
                <Switch checked={active} onCheckedChange={setActive} />
                Apply this override
              </label>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={clear} disabled={saving || !configured}>
                  Clear
                </Button>
                <Button size="sm" onClick={save} disabled={saving}>
                  {saving ? "Saving..." : "Save"}
                </Button>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

/**
 * When this account's credential stops working.
 *
 * Two fields, because the providers store their deadlines differently:
 * `sessionExpiresAt` is an ISO timestamp (web-session providers), while
 * `tokenExpiresAt` is a Unix timestamp in seconds (OAuth providers). Reading them
 * as the same thing would put one of them 50 years out.
 *
 * Warns under 24 hours and flags an expired credential, so the fix (re-auth) is
 * obvious before the provider starts rejecting traffic.
 */
function CredentialExpiry({
  sessionExpiresAt,
  tokenExpiresAt,
}: {
  sessionExpiresAt: string | null
  tokenExpiresAt: number | null
}) {
  const expiresAt = sessionExpiresAt
    ? new Date(sessionExpiresAt)
    : tokenExpiresAt
      ? new Date(tokenExpiresAt * 1000)
      : null
  if (!expiresAt || Number.isNaN(expiresAt.getTime())) return null

  const msLeft = expiresAt.getTime() - Date.now()
  const expired = msLeft <= 0
  const soon = !expired && msLeft < 24 * 60 * 60 * 1000

  return (
    <div
      className={`mt-1 flex items-center gap-1 text-xs ${expired ? "text-destructive" : soon ? "text-amber-500" : "text-muted-foreground"}`}
    >
      {expired ? <AlertTriangle size={12} /> : soon ? <Clock size={12} /> : null}
      <span>
        {expired
          ? `Credential expired ${expiresAt.toLocaleDateString()}`
          : soon
            ? `Credential expires in ${formatTimeLeft(msLeft)}`
            : `Credential valid until ${expiresAt.toLocaleDateString()}`}
      </span>
    </div>
  )
}

function formatTimeLeft(ms: number) {
  const minutes = Math.floor(ms / 60000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

function AccountCard({ account, onDelete }: { account: any; onDelete: () => void }) {
  const [testState, setTestState] = useState<"idle" | "testing" | "success" | "error">("idle")
  const [enabled, setEnabled] = useState(account.active)
  const renewOAuth = useRenewOAuth()

  const handleTest = async () => {
    setTestState("testing")
    try {
      const { data } = await api.post(`/accounts/${account.id}/test`)
      setTestState(data.success ? "success" : "error")
      if (!data.success) toast.error(data.message ?? "Test failed")
    } catch (err: any) {
      setTestState("error")
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
    setTimeout(() => setTestState("idle"), 5000)
  }

  const handleToggle = async (checked: boolean) => {
    setEnabled(checked)
    try {
      await api.patch(`/accounts/${account.id}/toggle`)
    } catch {
      setEnabled(!checked)
    }
  }

  const handleRenew = async () => {
    try {
      await renewOAuth.mutateAsync({ provider: account.provider, accountId: account.id })
      toast.success("Token renewed successfully")
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }

  return (
    <Card className={!enabled ? "opacity-50" : ""}>
      <CardContent className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <div className={`h-2 w-2 rounded-full ${enabled ? "bg-green-500" : "bg-muted-foreground/30"}`} />
          <div className="min-w-0">
            <div className="font-medium text-sm">
              {account.nickname || account.email || account.provider}
            </div>
            <div className="text-xs text-muted-foreground flex items-center gap-2">
              {account.priority !== undefined && <span>Priority: {account.priority}</span>}
              {account.lastUsedAt && <span>Last used {new Date(account.lastUsedAt).toLocaleString()}</span>}
            </div>
            {/*
              Credential expiry. Both deadlines were stored and never shown, so an
              expiring OAuth/web-session token first announced itself as a failed
              request. Only rendered when a deadline exists: an API-key account has
              none, and a blank row would read as a missing value.
            */}
            <CredentialExpiry
              sessionExpiresAt={account.sessionExpiresAt ?? null}
              tokenExpiresAt={account.tokenExpiresAt ?? null}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Switch checked={enabled} onCheckedChange={handleToggle} />
          <Button variant="outline" size="sm" onClick={handleTest} disabled={testState === "testing"}>
            {/*
              The Test button carries its own progress spinner while the provider
              is being probed. It is the only indication that something is
              happening: the request can take seconds, and the label alone going
              from "Test" to "Testing..." reads as a stuck control without motion.
            */}
            {testState === "idle" && <Play size={14} className="mr-1" />}
            {testState === "testing" && <Loader2 size={14} className="mr-1 animate-spin" />}
            {testState === "success" && <CheckCircle size={14} className="mr-1 text-green-500" />}
            {testState === "error" && <XCircle size={14} className="mr-1 text-red-500" />}
            {testState === "idle" && "Test"}
            {testState === "testing" && "Testing..."}
            {testState === "success" && "Works"}
            {testState === "error" && "Failed"}
          </Button>
          {(account.provider === "codex" || account.provider === "github_copilot") && account.tokenExpiresAt && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleRenew}
              disabled={renewOAuth.isPending}
              title="Refresh OAuth token"
            >
              {renewOAuth.isPending ? (
                <Loader2 size={14} className="mr-1 animate-spin" />
              ) : (
                <RefreshCw size={14} className="mr-1" />
              )}
              {renewOAuth.isPending ? "Renewing..." : "Renew"}
            </Button>
          )}
          <EditAccountDialog account={account} />
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onDelete}>
            <Trash2 size={14} className="text-muted-foreground hover:text-destructive" />
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

/*
 * There used to be a `modelPrefixes` table here: a ten-entry map of provider id
 * to a display prefix, so Xiaomi's models rendered as `mimo/mimo-v2-flash`.
 *
 * It was wrong, and wrong in the one way that matters. Nothing in the routing
 * path ever applied that prefix, and `/v1/models` advertises the bare id, so the
 * copy button was handing out a string the gateway would not route. Xiaomi's own
 * catalogue (`model_prices`, provider `xiaomi`) holds `mimo-v2-flash`, and
 * models.dev's `canonical_model_id` is `xiaomi/mimo-v2-flash`, which is where the
 * `mimo/` seems to have come from.
 *
 * The model id IS the routable string, so it is shown and copied verbatim. A
 * provider that genuinely needed a prefix would declare it on its spec rather
 * than in a table listing every provider.
 */

function ModelsCard({ providerName, providerLabel }: { providerName: string; providerLabel: string }) {
  const [models, setModels] = useState<string[]>([])
  const [details, setDetails] = useState<ModelDetail[]>([])
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const { data: settings } = useSettings()
  const updateSettings = useUpdateSettings()
  /**
   * Auto-sync is a **persisted per-provider preference**, not component state:
   * it used to be a local `useState` that nothing read, so the switch reset on
   * every visit and did nothing in between.
   */
  const autoSyncProviders = (settings?.autoSyncProviders as string[] | undefined) ?? []
  const autoSync = autoSyncProviders.includes(providerName)
  /**
   * Ids the last sync could not store, with the reason. Kept in state rather
   * than only toasted: a count tells you something was dropped but not what, and
   * the ids are what make it actionable (a price sync, or a real upstream gap).
   */
  const [skipped, setSkipped] = useState<{ id: string; reason: string }[]>([])
  /** Age of the local models.dev snapshot, so a stale one can be named. */
  const [snapshotAt, setSnapshotAt] = useState<string | null>(null)
  const [refreshingPrices, setRefreshingPrices] = useState(false)
  const syncPrices = useSyncPrices()
  const { data: me } = useMe()
  /** The remedy is only offered to someone the API would actually allow. */
  const canRefreshPrices = hasPermission(me?.permissions ?? [], "prices.sync")
  const canManageModels = hasPermission(me?.permissions ?? [], "models.manage")
  const toggleModelMutation = useToggleModel()

  /**
   * Switches a model on or off gateway-wide.
   *
   * Patch the local `details` optimistically so the switch responds at once,
   * then revert if the API refuses — the mutation's own cache handling targets
   * the Models page's `model-catalog` query, which this page does not read.
   */
  const toggleModel = async (id: string, next: boolean) => {
    const previous = details
    setDetails((rows) =>
      rows.map((r) => (r.id === id ? { ...r, enabled: next } : r)),
    )
    try {
      await toggleModelMutation.mutateAsync({ provider: providerName, model: id, enabled: next })
    } catch (err: any) {
      setDetails(previous)
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }
  // The list was pinned to a flat 400px; cap it at the space it sits in
  // instead, so it uses a tall window and still scrolls in a short one.
  const { ref: listRef, style: listStyle } = useFillHeight({ fill: 0.7, min: 240 })

  // Load saved models on mount
  useEffect(() => {
    const loadSaved = async () => {
      setLoading(true)
      try {
        const res = await api.get(`/providers/${providerName}/models`)
        if (res.data.success) {
          // The API already filters out ids with no catalog name, so the list and
          // the details array line up 1:1 and every card shows a real model.
          setModels(res.data.data ?? [])
          setDetails(res.data.details ?? [])
        }
      } catch {
        // Silently fail - user can sync manually
      } finally {
        setLoading(false)
      }
    }
    loadSaved()
  }, [providerName])

  /**
   * `silent` is for the auto-sync run on page load: a toast every visit would
   * be noise for something the user already opted into, whereas a manual click
   * always deserves confirmation.
   */
  const syncModels = async (opts?: { silent?: boolean }) => {
    setSyncing(true)
    try {
      const res = await api.post(`/providers/${providerName}/models/sync`)
      if (res.data.success) {
        setModels(res.data.data)
        setSkipped(res.data.skippedModels ?? [])
        setSnapshotAt(res.data.priceSnapshot?.syncedAt ?? null)
        // The sync response carries ids only; reload so the cards get the
        // catalog details (name, ctx/out) alongside them.
        const saved = await api.get(`/providers/${providerName}/models`)
        setDetails(saved.data.details ?? [])
        if (!opts?.silent) {
          toast.success(res.data.message ?? `Synced ${res.data.data.length} models`)
        }
      } else if (!opts?.silent) {
        toast.error(res.data.error?.message ?? "Failed to sync models")
      }
    } catch (err: any) {
      if (!opts?.silent) toast.error(err.response?.data?.error?.message ?? "Failed to sync models")
    } finally {
      setSyncing(false)
    }
  }

  /** Flips auto-sync for **this provider only**, and persists it. */
  const toggleAutoSync = (next: boolean) => {
    const set = new Set(autoSyncProviders)
    if (next) set.add(providerName)
    else set.delete(providerName)
    updateSettings.mutate(
      { autoSyncProviders: [...set] },
      { onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message) },
    )
    // Turning it on should act immediately rather than waiting for a reload.
    if (next) void syncModels({ silent: true })
  }

  // Run auto-sync once per mount, after settings have loaded.
  //
  // It refreshes **every** visit, not only when the list is empty: "auto-sync"
  // means the list stays current, and gating on an empty list would make it a
  // one-time bootstrap that never picks up a newly entitled model. The ref
  // guards against re-entry — `settings` arrives asynchronously and without it
  // the effect would re-fire as state updates, syncing in a loop.
  const autoSyncRan = useRef(false)
  useEffect(() => {
    if (autoSyncRan.current || !settings || !autoSync) return
    autoSyncRan.current = true
    void syncModels({ silent: true })
  }, [settings, autoSync])

  /**
   * Skips split by cause. The two need opposite responses, so the panel must not
   * present them as one number.
   */
  const NON_CHAT_REASON = "provider reports this is not a chat model"
  const nonChatCount = skipped.filter((s) => s.reason === NON_CHAT_REASON).length
  const catalogGapCount = skipped.length - nonChatCount

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-base">Models</CardTitle>
            <CardDescription>
              {models.length > 0 ? `${models.length} models available` : "Import models from provider API"}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">Auto-sync</span>
              <Switch checked={autoSync} onCheckedChange={toggleAutoSync} />
            </div>
            <Button variant="outline" size="sm" onClick={() => syncModels()} disabled={syncing}>
              {syncing ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {/* Skipped ids, named, and explained by *reason*. The reasons need
            different responses: a catalog gap is fixed by a price sync, while a
            non-chat model (embedding, OCR, moderation, speech) is deliberately
            excluded and no price sync will ever make it routable. Telling the
            operator to refresh prices for the latter sends them down a dead end,
            which is what a flat "N skipped" did. */}
        {skipped.length > 0 && (
          <div className="mb-3 rounded-md border border-dashed p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {skipped.length} model{skipped.length === 1 ? "" : "s"} skipped
                  {nonChatCount > 0 && catalogGapCount === 0 && (
                    <span className="font-normal text-muted-foreground">, not chat models</span>
                  )}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {catalogGapCount === 0 ? (
                    <>
                      The provider lists these but classifies them as something other than chat
                      (embeddings, OCR, moderation or speech), so they are not advertised as
                      routable models.
                    </>
                  ) : (
                    <>
                      {catalogGapCount === nonChatCount
                        ? "The catalog has no usable entry for these ids, so they are neither advertised nor priced."
                        : `${catalogGapCount} of these have no catalog entry, so they are neither advertised nor priced.`}
                      {nonChatCount > 0 && (
                        <> The other {nonChatCount} are not chat models and are excluded deliberately.</>
                      )}
                      {snapshotAt && (
                        <>
                          {" "}
                          The local price snapshot is from{" "}
                          <span title={snapshotAt}>{new Date(snapshotAt).toLocaleDateString()}</span>.
                        </>
                      )}{" "}
                      {canRefreshPrices
                        ? "Refresh pulls the latest models.dev catalog."
                        : "Ask someone with the “Sync prices” permission to refresh it."}
                    </>
                  )}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {/* The remedy, one click, for whoever is allowed to run it. The
                    model sync alone cannot fix a stale snapshot — and a price
                    sync cannot fix a non-chat model, so it is not offered when
                    that is the only reason. */}
                {canRefreshPrices && catalogGapCount > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={refreshingPrices}
                    onClick={async () => {
                      setRefreshingPrices(true)
                      try {
                        await syncPrices.mutateAsync()
                        // Prices changed, so the same ids may now be nameable.
                        await syncModels({ silent: true })
                        toast.success("Prices refreshed and models re-synced")
                      } catch (err: any) {
                        toast.error(err.response?.data?.error?.message ?? err.message)
                      } finally {
                        setRefreshingPrices(false)
                      }
                    }}
                  >
                    {refreshingPrices ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <RefreshCw size={14} />
                    )}
                    Refresh prices
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Dismiss skipped models"
                  onClick={() => setSkipped([])}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            </div>
            <ul className="mt-2 space-y-1">
              {skipped.map((s) => (
                <li key={s.id} className="flex flex-wrap items-baseline gap-x-2 text-xs">
                  <code className="font-mono text-foreground">{s.id}</code>
                  <span className="text-muted-foreground">{s.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {models.length === 0 && !loading ? (
          <Empty className="border-0">
            <EmptyHeader>
              <EmptyTitle>No models imported yet</EmptyTitle>
              <EmptyDescription>
                Click import to fetch from {providerLabel} API.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ScrollArea ref={listRef} className="pr-3" viewportStyle={listStyle}>
            <div className="space-y-2">
              {models.map((model) => (
                <ModelCard
                  key={model}
                  model={model}
                  providerName={providerName}
                  detail={details.find((d) => d.id === model)}
                  canToggle={canManageModels}
                  onToggle={toggleModel}
                />
              ))}
            </div>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  )
}

interface ModelDetail {
  id: string
  name?: string
  limit?: { context?: number; output?: number }
  context_length?: number
  max_output_tokens?: number
  pricing?: { prompt: number; completion: number; cache_read?: number; cache_write?: number }
  /**
   * Gateway-wide on/off state for this model, from the disable markers.
   *
   * Server-owned: this used to be local `useState(true)` that nothing read and
   * nothing persisted, so the switch only changed its own opacity.
   */
  enabled?: boolean
}

function ModelCard({
  model,
  providerName,
  detail,
  canToggle,
  onToggle,
}: {
  model: string
  providerName: string
  detail?: ModelDetail
  /** Requires `models.manage`; the switch is inert without it. */
  canToggle: boolean
  onToggle: (id: string, enabled: boolean) => void
}) {
  const [testState, setTestState] = useState<"idle" | "testing" | "success" | "error">("idle")
  const [copied, setCopied] = useState(false)
  /*
   * The model id is the routable string, so it is displayed and copied verbatim.
   * A display prefix would make the copy button hand out something the gateway
   * does not route, and `/v1/models` advertises the bare id.
   */
  const displayName = model
  // Server-owned, defaulting to on because `DisabledModel` stores markers: a
  // model nobody has switched off has no row and is advertised normally.
  const enabled = detail?.enabled !== false

  // Prefer the catalog's own limit, falling back to the alias spellings so the
  // displayed capacity matches what a client like DSH would resolve.
  const contextLimit = detail?.limit?.context ?? detail?.context_length
  const outputLimit = detail?.limit?.output ?? detail?.max_output_tokens

  const formatTokens = (n: number) =>
    n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}K` : String(n)

  const handleTest = async () => {
    setTestState("testing")
    try {
      const { data } = await api.post(`/providers/${providerName}/models/test`, { model })
      setTestState(data.success ? "success" : "error")
      if (!data.success) toast.error(data.error?.message ?? "Test failed")
    } catch (err: any) {
      setTestState("error")
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
    setTimeout(() => setTestState("idle"), 5000)
  }

  const handleCopy = () => {
    navigator.clipboard.writeText(displayName)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className={`flex items-center justify-between rounded-lg border px-3 py-2 ${!enabled ? "opacity-50" : ""}`}>
      <div className="flex items-center gap-2 min-w-0">
        <Switch
          checked={enabled}
          onCheckedChange={(next) => onToggle(model, next)}
          disabled={!canToggle}
          title={
            canToggle
              ? enabled
                ? "Enabled gateway-wide. Switch off to hide it from every client."
                : "Disabled. It is not advertised by /v1/models or the pickers."
              : "Needs the “Manage models” permission"
          }
          aria-label={`${enabled ? "Disable" : "Enable"} ${displayName}`}
        />
        <div className="min-w-0">
          {/* Name leads, id follows. The name is what a person recognises; the
              id is the routable string, kept adjacent and monospace because it
              is what gets copied into a client config. */}
          <div className="truncate text-sm font-medium">{detail?.name ?? displayName}</div>
          {(detail?.name || contextLimit || outputLimit) && (
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              <span className="font-mono truncate" title={displayName}>
                {displayName}
              </span>
              {contextLimit !== undefined && <span>{formatTokens(contextLimit)} ctx</span>}
              {outputLimit !== undefined && <span>{formatTokens(outputLimit)} out</span>}
            </div>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0 ml-2">
        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={handleCopy}>
          {copied ? <Check size={12} className="text-green-500" /> : <Copy size={12} />}
        </Button>
        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={handleTest} disabled={testState === "testing"}>
          {testState === "idle" && <Play size={12} />}
          {testState === "testing" && <Loader2 size={12} className="animate-spin" />}
          {testState === "success" && <CheckCircle size={12} className="text-green-500" />}
          {testState === "error" && <XCircle size={12} className="text-red-500" />}
        </Button>
      </div>
    </div>
  )
}

