import { useState, useEffect, useRef } from "react"
import { useParams, Link } from "react-router-dom"
import { useAccounts, useDeleteAccount } from "@/hooks/useApi"
import { providerLogos, providerLabels, toApiName } from "./Providers"
import { ArrowLeft, Trash2, Key, Play, CheckCircle, XCircle, Loader2, RefreshCw, Download, Copy, Check } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ScrollArea } from "@/components/ui/scroll-area"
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
import { toast } from "sonner"

export default function ProviderDetail() {
  const { providerName } = useParams<{ providerName: string }>()
  const apiName = toApiName(providerName ?? "")
  const { data: accounts, isLoading } = useAccounts()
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
    </div>
  )
}

function AccountCard({ account, onDelete }: { account: any; onDelete: () => void }) {
  const [testState, setTestState] = useState<"idle" | "testing" | "success" | "error">("idle")
  const [enabled, setEnabled] = useState(account.active)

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
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Switch checked={enabled} onCheckedChange={handleToggle} />
          <Button variant="outline" size="sm" onClick={handleTest} disabled={testState === "testing"}>
            {testState === "idle" && <Play size={14} className="mr-1" />}
            {testState === "testing" && <Loader2 size={14} className="mr-1 animate-spin" />}
            {testState === "success" && <CheckCircle size={14} className="mr-1 text-green-500" />}
            {testState === "error" && <XCircle size={14} className="mr-1 text-red-500" />}
            {testState === "idle" && "Test"}
            {testState === "testing" && "Testing..."}
            {testState === "success" && "Works"}
            {testState === "error" && "Failed"}
          </Button>
          <EditAccountDialog account={account} />
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onDelete}>
            <Trash2 size={14} className="text-muted-foreground hover:text-destructive" />
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

const modelPrefixes: Record<string, string> = {
  openai: "",
  anthropic: "",
  google: "",
  groq: "",
  deepseek: "",
  mistral: "",
  github_copilot: "",
  github_codex: "",
  xiaomi_mimo: "mimo/",
  opencode_zen: "",
}

function ModelsCard({ providerName, providerLabel }: { providerName: string; providerLabel: string }) {
  const [models, setModels] = useState<string[]>([])
  const [details, setDetails] = useState<ModelDetail[]>([])
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [autoSync, setAutoSync] = useState(false)

  // Load saved models on mount
  useEffect(() => {
    const loadSaved = async () => {
      setLoading(true)
      try {
        const res = await api.get(`/providers/${providerName}/models`)
        if (res.data.success && res.data.data?.length > 0) {
          setModels(res.data.data)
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

  const syncModels = async () => {
    setSyncing(true)
    try {
      const res = await api.post(`/providers/${providerName}/models/sync`)
      if (res.data.success) {
        setModels(res.data.data)
        toast.success(`Synced ${res.data.data.length} models`)
      } else {
        toast.error(res.data.error?.message ?? "Failed to sync models")
      }
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? "Failed to sync models")
    } finally {
      setSyncing(false)
    }
  }

  const prefix = modelPrefixes[providerName] ?? ""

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
              <Switch checked={autoSync} onCheckedChange={setAutoSync} />
            </div>
            <Button variant="outline" size="sm" onClick={syncModels} disabled={syncing}>
              {syncing ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {models.length === 0 && !loading ? (
          <div className="text-center py-6 text-muted-foreground text-sm">
            <p>No models imported yet.</p>
            <p className="mt-1">Click import to fetch from {providerLabel} API.</p>
          </div>
        ) : (
          <ScrollArea className="h-[400px] pr-3">
            <div className="space-y-2">
              {models.map((model) => (
                <ModelCard
                  key={model}
                  model={model}
                  prefix={prefix}
                  providerName={providerName}
                  detail={details.find((d) => d.id === model)}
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
}

function ModelCard({
  model,
  prefix,
  providerName,
  detail,
}: {
  model: string
  prefix: string
  providerName: string
  detail?: ModelDetail
}) {
  const [enabled, setEnabled] = useState(true)
  const [testState, setTestState] = useState<"idle" | "testing" | "success" | "error">("idle")
  const [copied, setCopied] = useState(false)
  const displayName = `${prefix}${model}`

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
        <Switch checked={enabled} onCheckedChange={setEnabled} />
        <div className="min-w-0">
          <div className="font-mono text-sm truncate">{displayName}</div>
          {(detail?.name || contextLimit || outputLimit) && (
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              {detail?.name && <span>{detail.name}</span>}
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
