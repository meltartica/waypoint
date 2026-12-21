import { useState, useEffect, useRef } from "react"
import { useParams, Link } from "react-router-dom"
import { useAccounts, useDeleteAccount, useMe, useProviders, useSettings, useToggleModel, useUpdateSettings, useRenewOAuth } from "@/hooks/useApi"
import { hasPermission } from "@waypoint/types"
import { providerLogos, providerLabels, toApiName, toUrlName } from "./Providers"
import { remoteLogo } from "@/lib/logos"
import { AlertTriangle, ArrowLeft, Check, CheckCircle, Clock, Copy, Download, Key, ListChecks, Loader2, MoreHorizontal, Pencil, Play, RefreshCw, Trash2, X, XCircle } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ProviderDetailSkeleton } from "@/components/page-skeletons"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
import { AccountDialog } from "@/components/add-account-dialog"
import { BulkAddAccountsDialog } from "@/components/bulk-add-accounts-dialog"
import api from "@/lib/api"
import { splitFreeName } from "@/lib/model-display"
import { SurfaceMenu } from "@/components/surface-menu"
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
  /*
   * Bundled mark, else the gateway's cache of models.dev's. Without the fallback a catalogue
   * provider (anything models.dev lists that this build has no spec for) drew an empty box where
   * every supported provider has a logo - which is what "why no logo" looked like on the page.
   */
  const logo = providerLogos[providerName ?? ""] ?? remoteLogo(toUrlName(providerName ?? ""))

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

  if (isLoading) return <ProviderDetailSkeleton />

  return (
    <div ref={gridRef}>
      <div className="flex flex-wrap items-center gap-4 mb-6">
        <Link to="/providers">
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
          <AccountDialog provider={apiName} />
        </div>
      </div>

      <div className={`grid gap-6 ${twoCols ? "grid-cols-2" : "grid-cols-1"}`}>
        {/* Accounts List */}
        <div className="space-y-3">
          <h3 className="text-lg font-semibold">Accounts</h3>
          {providerAccounts.length === 0 ? (
            <Card>
              <CardContent>
                <Empty className="w-full border">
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
                    <AccountDialog provider={apiName} />
                  </EmptyContent>
                </Empty>
              </CardContent>
            </Card>
          ) : (
            /* One bordered list, divide-y rows - the same density as the model and MCP lists. */
            <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
              {providerAccounts.map((account: any) => (
                <AccountCard
                  key={account.id}
                  account={account}
                  onDelete={() => deleteAccount.mutate(account.id)}
                />
              ))}
            </div>
          )}
        </div>

        {/* Available Models */}
        <div className="space-y-3">
          <h3 className="text-lg font-semibold">Available Models</h3>
          <ModelsCard providerName={apiName} />
        </div>
      </div>
    </div>
  )
}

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
  /**
   * Edit lives in the `⋯` menu, so the dialog it opens cannot live there: `DropdownMenuContent`
   * unmounts on select. The row owns the state and renders the dialog as its own sibling, opened one
   * task after the menu closes - both modals open at once fight over focus.
   */
  const [editing, setEditing] = useState(false)
  const renewOAuth = useRenewOAuth()

  /*
   * What the provider SAID about this account's models, and the button that asks again.
   *
   * A catalogue over-advertises: a free tier covers a few ids, Codex lists slugs the plan excludes, and
   * retired models stay listed for months. The check is one token per model, so it runs in batches -
   * the toast reports what it proved and how many are left, and pressing again continues.
   */
  const [checking, setChecking] = useState(false)
  const refused: string[] = Array.isArray(account.modelChecks?.unavailable) ? account.modelChecks.unavailable : []
  const checkedAt = account.modelChecks?.checkedAt ? new Date(account.modelChecks.checkedAt) : null

  const handleCheckModels = async () => {
    setChecking(true)
    try {
      const { data } = await api.post(`/accounts/${account.id}/check-models`, { limit: 12 })
      const result = data.data as {
        available: string[]
        unavailable: string[]
        skipped: string[]
        stoppedBecause: string
        remaining: number
      }
      if (result.stoppedBecause === "account") toast.error("The credential was refused. Renew it, then check again.")
      else if (result.stoppedBecause === "no-credential") toast.error("No credential on this account.")
      else
        toast.success(
          `${result.available.length} served · ${result.unavailable.length} refused${
            result.skipped.length ? ` · ${result.skipped.length} skipped (rate limited)` : ""
          }${result.remaining ? ` · ${result.remaining} left` : ""}`,
        )
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setChecking(false)
    }
  }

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

  /*
   * A row, not a card - the MCP server list is the reference.
   *
   * The card carried a rounded border, a padded header, a status dot, two metadata lines and five
   * controls spread across the full width: one account took a third of a phone screen, so three
   * accounts were a scroll and comparing them was impossible. A row answers in reading order - what
   * this is, is it usable, what may I do - and matches the density of the model and MCP lists beside
   * it instead of being the one heavy list on the page.
   */
  return (
    <div className={`flex items-center gap-3 px-3 py-2 ${!enabled ? "opacity-55" : ""}`}>
      <span
        aria-hidden
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${enabled ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{account.nickname || account.email || account.provider}</p>
        <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
          <span>priority {account.priority ?? 0}</span>
          {account.lastUsedAt ? <span>· used {new Date(account.lastUsedAt).toLocaleDateString()}</span> : null}
          {/* The deadline rides the meta line: an expiring token must not need a third line. */}
          <CredentialExpiry
            sessionExpiresAt={account.sessionExpiresAt ?? null}
            tokenExpiresAt={account.tokenExpiresAt ?? null}
          />
          {/* The provider's own answer, when it has been asked. */}
          {refused.length > 0 ? (
            <span title={refused.slice(0, 40).join(", ")}>
              · {refused.length} model{refused.length === 1 ? "" : "s"} refused
              {checkedAt ? ` (${checkedAt.toLocaleDateString()})` : ""}
            </span>
          ) : null}
        </p>
      </div>

      <Switch checked={enabled} onCheckedChange={handleToggle} aria-label={`${account.nickname ?? "Account"} enabled`} />

      {/* One control per row plus a menu: five buttons inline was the other half of the height. */}
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={handleTest}
        disabled={testState === "testing"}
        title="Send a tiny request through this account"
        aria-label="Test this account"
      >
        {testState === "idle" && <Play size={14} />}
        {testState === "testing" && <Loader2 size={14} className="animate-spin" />}
        {testState === "success" && <CheckCircle size={14} className="text-emerald-500" />}
        {testState === "error" && <XCircle size={14} className="text-destructive" />}
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Account options" />}>
          <MoreHorizontal size={14} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {/*
            `onClick`, not `onSelect`: Base UI's MenuItem has no `onSelect` prop, so the handler was
            silently dropped and Edit never opened anything. It closes the menu first (its default
            `closeOnClick`), which is why the dialog is opened one task later - two focus traps at
            once fight.
          */}
          <DropdownMenuItem onClick={() => setTimeout(() => setEditing(true), 0)}>
            <Pencil size={14} className="me-2" />
            Edit
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handleCheckModels} disabled={checking}>
            <ListChecks size={14} className="me-2" />
            {checking ? "Checking models…" : "Check models"}
          </DropdownMenuItem>
          {(account.provider === "codex" || account.provider === "github_copilot") && account.tokenExpiresAt ? (
            <DropdownMenuItem onClick={handleRenew} disabled={renewOAuth.isPending}>
              <RefreshCw size={14} className="me-2" />
              {renewOAuth.isPending ? "Renewing…" : "Renew token"}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <Trash2 size={14} className="me-2" />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Outside the menu, driven by it. */}
      <AccountDialog account={account} open={editing} onOpenChange={setEditing} />
    </div>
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

function ModelsCard({ providerName }: { providerName: string }) {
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
  const { data: me } = useMe()
  const canManageModels = hasPermission(me?.permissions ?? [], "models.manage")
  const toggleModelMutation = useToggleModel()

  /**
   * Switches a model on or off gateway-wide.
   *
   * Patch the local `details` optimistically so the switch responds at once,
   * then revert if the API refuses — the mutation's own cache handling targets
   * the Models page's `model-catalog` query, which this page does not read.
   */
  const toggleModel = async (id: string, next: boolean, surface: "all" | "api" | "chat") => {
    const previous = details
    setDetails((rows) =>
      rows.map((r) => {
        if (r.id !== id) return r
        const current = modelSurfaces(r)
        const api = surface === "chat" ? current.api : next
        const chat = surface === "api" ? current.chat : next
        // `enabled` is "on everywhere", which is what the card's opacity reads.
        return { ...r, api, chat, enabled: api && chat }
      }),
    )
    try {
      await toggleModelMutation.mutateAsync({ provider: providerName, model: id, enabled: next, surface })
    } catch (err: any) {
      setDetails(previous)
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }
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
        /*
         * Re-read the SAVED list, and render both halves from that one answer.
         *
         * The page draws `models` and joins `details` for the cards, and the two used to come from
         * different places after a sync: `models` from the sync response (only what the PROVIDER
         * listed, 25 on Mistral) and `details` from the next GET (the saved list plus the catalogue,
         * 58). So the count and the rows disagreed with what a reload showed - "it does not save,
         * it shows the old one and then fetches the new one". One source, always.
         */
        const saved = await api.get(`/providers/${providerName}/models`)
        setModels(saved.data.data ?? [])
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

  // Enabled models first (api or chat on), stable within each group.
  const orderedModels = models
    .map((model, index) => {
      const surfaces = modelSurfaces(details.find((d) => d.id === model))
      return { model, index, enabled: surfaces.api || surfaces.chat }
    })
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.index - b.index)
    .map((entry) => entry.model)

  return (
    <Card className="gap-1">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-base">Models</CardTitle>
            {/*
              No "Import models from provider API" hint: it described half the pipeline.
              A sync reads the provider's `/models` and then resolves each id against the
              models.dev snapshot (exact row, then an alias, then the provider's own
              metadata), so the copy named one source for a two-source result and read as
              an instruction to the operator - the Import button beside it is the
              instruction.
            */}
            {models.length > 0 ? (
              <CardDescription>{models.length} models available</CardDescription>
            ) : null}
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
        {loading ? (
          <div className="space-y-2">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex items-center gap-3 rounded-lg border p-3">
                <Skeleton className="size-6 shrink-0 rounded-md" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-4 w-32 max-w-full" />
                  <Skeleton className="h-2.5 w-24 max-w-full" />
                </div>
                <Skeleton className="h-5 w-10 shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        ) : models.length === 0 ? (
          <Empty className="w-full border">
            <EmptyHeader>
              <EmptyTitle>No models imported yet</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <ScrollArea viewportClassName="max-h-[min(40rem,65dvh)]">
            <div className="space-y-1">
              {orderedModels.map((model) => (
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
  /** Per-surface state, which the surface menu shows as two switches. */
  api?: boolean
  chat?: boolean
}

function modelSurfaces(detail?: ModelDetail) {
  return {
    api: detail?.api ?? detail?.enabled !== false,
    chat: detail?.chat ?? detail?.enabled !== false,
  }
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
  onToggle: (id: string, enabled: boolean, surface: "api" | "chat") => void
}) {
  const [testState, setTestState] = useState<"idle" | "testing" | "success" | "error">("idle")
  const [copied, setCopied] = useState(false)
  /*
   * The model id is the routable string, so it is displayed and copied verbatim.
   * A display prefix would make the copy button hand out something the gateway
   * does not route, and `/v1/models` advertises the bare id.
   */
  const displayName = model
  const shownName = splitFreeName(detail?.name ?? displayName)
  // Server-owned, defaulting to on because `DisabledModel` stores markers: a
  // model nobody has switched off has no row and is advertised normally.
  /*
   * One control opens the two surfaces. The catalogue's single switch stays global (it writes both), but
   * a provider card is where an operator looks at ONE credential's catalogue - and a model can be
   * right for agents hitting `/v1` and wrong for the chat sidebar (too expensive per turn, or not
   * something that audience should be picking).
   */
  const { api: apiEnabled, chat: chatEnabled } = modelSurfaces(detail)
  const enabled = apiEnabled || chatEnabled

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
    <div className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 ${!enabled ? "opacity-50" : ""}`}>
      <div className="flex min-w-0 items-center gap-2">
        <SurfaceMenu
          name={shownName.name || displayName}
          api={apiEnabled}
          chat={chatEnabled}
          disabled={!canToggle}
          onToggle={(next, surface) => onToggle(model, next, surface)}
        />
        <div className="min-w-0">
          {/* Name leads, id follows. The name is what a person recognises; the
              id is the routable string, kept adjacent and monospace because it
              is what gets copied into a client config. */}
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-medium leading-4">{shownName.name}</span>
            {shownName.free ? (
              <Badge variant="secondary" className="shrink-0 px-1 text-[10px] font-normal">
                Free
              </Badge>
            ) : null}
          </div>
          {(detail?.name || contextLimit || outputLimit) && (
            <div className="flex flex-wrap items-center gap-x-2 text-[11px] leading-4 text-muted-foreground">
              <span className="truncate font-mono" title={displayName}>
                {displayName}
              </span>
              {contextLimit !== undefined && <span>{formatTokens(contextLimit)} ctx</span>}
              {outputLimit !== undefined && <span>{formatTokens(outputLimit)} out</span>}
            </div>
          )}
        </div>
      </div>
      <div className="ml-1 flex shrink-0 items-center gap-0.5">
        <Button variant="ghost" size="icon" className="h-6 w-6" onClick={handleCopy}>
          {copied ? <Check size={12} className="text-green-500" /> : <Copy size={12} />}
        </Button>
        <Button variant="ghost" size="icon" className="h-6 w-6" onClick={handleTest} disabled={testState === "testing"}>
          {testState === "idle" && <Play size={12} />}
          {testState === "testing" && <Loader2 size={12} className="animate-spin" />}
          {testState === "success" && <CheckCircle size={12} className="text-green-500" />}
          {testState === "error" && <XCircle size={12} className="text-red-500" />}
        </Button>
      </div>
    </div>
  )
}

