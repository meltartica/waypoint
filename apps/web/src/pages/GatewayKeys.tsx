import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import api from "@/lib/api"
import { Copy, Plus, MoreHorizontal, RefreshCw, Trash2, Edit, Key, AlertTriangle, Check, X, ChevronDown } from "lucide-react"
import { PageHeaderActions } from "@/components/page-header-actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import { GatewayKeyCardsSkeleton } from "@/components/page-skeletons"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Field, FieldGroup, FieldLabel, FieldDescription } from "@/components/ui/field"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  describeModelPolicy,
  readModelPolicy,
  writeModelPolicy,
  type ModelPolicyMode,
} from "@/lib/gateway-key-models"
import {
  useGatewayKeys,
  useCreateGatewayKey,
  useUpdateGatewayKey,
  useDeleteGatewayKey,
  useRotateGatewayKey,
  useRoutableModels,
  type GatewayKey,
  type CreateGatewayKeyInput,
} from "@/hooks/useApi"
import { toast } from "@/lib/notify"
import { ProviderIcon } from "@/components/provider-icon"
import { toUrlName } from "@/pages/Providers"

// ─── Form State ─────────────────────────────────────────────────

// ─── Expiration ────────────────────────────────────────────────

/**
 * The expiration control's choices. Values are the labels the trigger prints, so the
 * closed select never shows a raw token, and `expiresAt` stays the one submitted value.
 */
type ExpiryPreset = "Never" | "1 day" | "7 days" | "30 days" | "90 days" | "Custom"

const EXPIRY_PRESETS: ExpiryPreset[] = ["Never", "1 day", "7 days", "30 days", "90 days", "Custom"]

/** `datetime-local` wants local wall-clock time, not the UTC ISO string the API takes. */
function localDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** The `expiresAt` value a preset stands for; `""` means no expiration. */
function expiresAtFor(preset: ExpiryPreset): string {
  const days: Record<ExpiryPreset, number> = {
    Never: 0,
    "1 day": 1,
    "7 days": 7,
    "30 days": 30,
    "90 days": 90,
    Custom: 1,
  }
  return days[preset] ? localDateTimeInput(new Date(Date.now() + days[preset] * 86_400_000)) : ""
}

interface KeyFormState {
  name: string
  /** `allow` writes a legacy whitelist array, `deny` writes `{ mode: "deny", models }`. */
  allowedModelsMode: ModelPolicyMode
  allowedModels: string[]
  active: boolean
  maxSessions: number
  rateLimitsEnabled: boolean
  rateLimitRequests: number
  rateLimitWindow: string
  scheduleEnabled: boolean
  scheduleHoursStart: number
  scheduleHoursEnd: number
  scheduleDays: number[]
  noLog: boolean
  autoResolve: boolean
  expiresAt: string
  /** What the expiration control shows; `expiresAt` is the value actually submitted. */
  expiresPreset: ExpiryPreset
  configManage: boolean
  allowedConnections: "all" | "restrict"
  allowedConnectionsList: string
  budgetEnabled: boolean
  budgetLimit: string
  budgetPeriod: "day" | "month" | "total"
  budgetAction: "warn" | "block"
}

const defaultForm: KeyFormState = {
  name: "",
  allowedModelsMode: "allow",
  allowedModels: [],
  active: true,
  maxSessions: 0,
  rateLimitsEnabled: false,
  rateLimitRequests: 100,
  rateLimitWindow: "1m",
  scheduleEnabled: false,
  scheduleHoursStart: 9,
  scheduleHoursEnd: 17,
  scheduleDays: [1, 2, 3, 4, 5],
  noLog: false,
  autoResolve: false,
  expiresAt: "",
  expiresPreset: "Never",
  configManage: false,
  allowedConnections: "all",
  allowedConnectionsList: "",
  budgetEnabled: false,
  budgetLimit: "",
  budgetPeriod: "month",
  budgetAction: "block",
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

/**
 * The create/edit form is grouped into four tabs, because a dozen fields in one
 * column made the dialog a scroll hunt and the footer scrolled away with them.
 *
 * The split follows the question each field answers: `basics` is what the key
 * is, `access` is what it may reach, `limits` is what it may spend, and
 * `advanced` is the switches that change how the gateway behaves.
 *
 * Only the grouping moved. Every value lives in `form` at the page level, so
 * switching tabs never loses one, and `formToInput` reads the same fields it
 * always did, so the payload is unchanged.
 */
type TabValue = "basics" | "access" | "limits" | "advanced"

function keyToForm(key: GatewayKey): KeyFormState {
  const modelPolicy = readModelPolicy(key.allowedModels)
  return {
    name: key.name,
    allowedModelsMode: modelPolicy.mode,
    allowedModels: modelPolicy.models,
    active: key.active,
    maxSessions: key.maxSessions,
    rateLimitsEnabled: !!key.rateLimits,
    rateLimitRequests: key.rateLimits?.requests ?? 100,
    rateLimitWindow: key.rateLimits?.window ?? "1m",
    scheduleEnabled: key.schedule?.enabled ?? false,
    scheduleHoursStart: key.schedule?.hours?.[0] ?? 9,
    scheduleHoursEnd: key.schedule?.hours?.[1] ?? 17,
    scheduleDays: key.schedule?.days ?? [1, 2, 3, 4, 5],
    noLog: key.noLog,
    autoResolve: key.autoResolve,
    expiresAt: key.expiresAt ? localDateTimeInput(new Date(key.expiresAt)) : "",
    expiresPreset: key.expiresAt ? "Custom" : "Never",
    configManage: key.configManage,
    allowedConnections: key.allowedConnections === "all" ? "all" : "restrict",
    allowedConnectionsList: key.allowedConnections === "all" ? "" : key.allowedConnections.join(", "),
    budgetEnabled: !!key.budget,
    budgetLimit: key.budget ? String(key.budget.limitUsd) : "",
    budgetPeriod: key.budget?.period ?? "month",
    budgetAction: key.budget?.action ?? "block",
  }
}

function formToInput(form: KeyFormState): CreateGatewayKeyInput {
  return {
    name: form.name,
    active: form.active,
    allowedModels: writeModelPolicy(form.allowedModelsMode, form.allowedModels),
    maxSessions: form.maxSessions,
    rateLimits: form.rateLimitsEnabled
      ? { requests: form.rateLimitRequests, window: form.rateLimitWindow }
      : null,
    schedule: form.scheduleEnabled
      ? {
          enabled: true,
          hours: [form.scheduleHoursStart, form.scheduleHoursEnd] as [number, number],
          days: form.scheduleDays,
        }
      : null,
    noLog: form.noLog,
    autoResolve: form.autoResolve,
    configManage: form.configManage,
    allowedConnections: form.allowedConnections === "all"
      ? "all"
      : form.allowedConnectionsList.split(",").map((s) => s.trim()).filter(Boolean),
    /*
     * A cap needs a positive limit. An enabled switch with an empty or invalid
     * field sends `null` rather than letting the API reject the whole save: the
     * other settings on this form are still wanted, and a silently dropped budget
     * would look like it had been saved.
     */
    budget: form.budgetEnabled && Number(form.budgetLimit) > 0
      ? { limitUsd: Number(form.budgetLimit), period: form.budgetPeriod, action: form.budgetAction }
      : null,
    // A half-typed date is a Date of NaN, and `toISOString()` on that THROWS, so the
    // guard keeps a partly filled field from failing the submit with a RangeError.
    expiresAt:
      form.expiresAt && !Number.isNaN(new Date(form.expiresAt).getTime())
        ? new Date(form.expiresAt).toISOString()
        : null,
  }
}

// ─── Component ──────────────────────────────────────────────────

/**
 * One gateway key, as a card.
 *
 * A card rather than a table row because a key is a handful of unrelated facts and a
 * table forces them into one line: on a phone the row scrolled sideways and the status
 * was off-screen. Here the identity is the header, the facts are a wrapping grid, and
 * the menu is the only action surface.
 */
function KeyCard({
  gatewayKey,
  usage,
  onEdit,
  onRotate,
  onDelete,
}: {
  gatewayKey: GatewayKey
  usage?: { requests: number; cost: number }
  onEdit: (key: GatewayKey) => void
  onRotate: (id: string) => void
  onDelete: (id: string) => void
}) {
  const key = gatewayKey
  const expired = key.expiresAt ? new Date(key.expiresAt).getTime() <= Date.now() : false
  const grace =
    key.previousKeyExpiresAt && new Date(key.previousKeyExpiresAt).getTime() > Date.now()
      ? key.previousKeyExpiresAt
      : null
  const facts: { label: string; value: string }[] = [
    { label: "Models", value: describeModelPolicy(key.allowedModels) },
    { label: "Concurrent", value: key.maxSessions === 0 ? "Unlimited" : String(key.maxSessions) },
    { label: "Expires", value: key.expiresAt ? new Date(key.expiresAt).toLocaleString() : "Never" },
    { label: "Last used", value: key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleString() : "Never" },
  ]

  return (
    <li className="rounded-xl border bg-card p-4">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
          <Key className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 truncate font-medium" title={key.name}>
              {key.name}
            </p>
            <Badge variant={key.active ? "default" : "secondary"}>
              {key.active ? "Active" : "Disabled"}
            </Badge>
            {expired && <Badge variant="outline">Expired</Badge>}
            {grace && (
              <Badge variant="secondary" className="max-w-full whitespace-normal text-left">
                old key until {new Date(grace).toLocaleTimeString()}
              </Badge>
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5">{key.keyPrefix}...</code>
            {/* Usage beside the prefix: a key used yesterday and quiet all month is in
                use, one last used a month ago is not. */}
            <span className="tabular-nums">
              {usage ? `${usage.requests} req · $${usage.cost.toFixed(4)}` : "no usage yet"}
            </span>
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                aria-label={`Actions for ${key.name}`}
              />
            }
          >
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => onEdit(key)}>
              <Edit className="mr-2 size-4" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onRotate(key.id)}>
              <RefreshCw className="mr-2 size-4" />
              Rotate
            </DropdownMenuItem>
            <DropdownMenuItem className="text-destructive" onClick={() => onDelete(key.id)}>
              <Trash2 className="mr-2 size-4" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t pt-3 text-xs sm:grid-cols-4">
        {facts.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="truncate font-medium" title={value}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </li>
  )
}

export default function GatewayKeys() {
  const { data: keys, isLoading } = useGatewayKeys()
  /*
   * Per-key usage for the table, and a REAL rotation choice.
   *
   * Rotating used to mean "the old key stops working now", which for a running agent is an
   * outage. The dialog offers the grace window (the default) or an immediate cut-over, so
   * the operator makes that decision knowingly rather than discovering it.
   */
  const { data: keyUsage } = useQuery({
    queryKey: ["gateway-key-usage"],
    queryFn: () =>
      api
        .get("/v1/gateway-keys/usage")
        .then((r) => r.data.data as { keys: { keyId: string; requests: number; cost: number }[] }),
    refetchInterval: 60_000,
  })
  const usageByKey = useMemo(
    () => new Map((keyUsage?.keys ?? []).map((k) => [k.keyId, { requests: k.requests, cost: k.cost }])),
    [keyUsage],
  )
  const createKey = useCreateGatewayKey()
  const updateKey = useUpdateGatewayKey()
  const deleteKey = useDeleteGatewayKey()
  const rotateKey = useRotateGatewayKey()
  const { data: routableModels } = useRoutableModels()

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingKey, setEditingKey] = useState<GatewayKey | null>(null)
  const [form, setForm] = useState<KeyFormState>(defaultForm)
  /* The dialog reopens on Basics, the tab holding the one field it requires. */
  const [activeTab, setActiveTab] = useState<TabValue>("basics")
  const [revealedKey, setRevealedKey] = useState<string | null>(null)
  const [revealIsRotate, setRevealIsRotate] = useState(false)
  const [copied, setCopied] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)
  const [rotateConfirm, setRotateConfirm] = useState<string | null>(null)

  /* Keep saved ids visible even when the provider catalog no longer lists them. */
  const modelOptions = useMemo(() => {
    const options: { id: string; label: string; provider: string | null }[] = []
    const seen = new Set<string>()
    for (const model of routableModels ?? []) {
      if (!model.id || seen.has(model.id)) continue
      seen.add(model.id)
      options.push({
        id: model.id,
        label: (model.name ?? "").trim() || model.id,
        provider: model.provider ?? model.owned_by ?? null,
      })
    }
    for (const id of form.allowedModels) {
      if (seen.has(id)) continue
      seen.add(id)
      options.push({ id, label: id, provider: null })
    }
    return options
  }, [routableModels, form.allowedModels])

  const openCreate = () => {
    setEditingKey(null)
    setForm(defaultForm)
    setActiveTab("basics")
    setDialogOpen(true)
  }

  const openEdit = (key: GatewayKey) => {
    setEditingKey(key)
    setForm(keyToForm(key))
    setActiveTab("basics")
    setDialogOpen(true)
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!form.name.trim()) {
      /* The name lives on Basics, so surface that tab: a toast on its own would
         point at a field the user cannot see from another tab. */
      setActiveTab("basics")
      toast.error("Key name is required")
      return
    }

    const input = formToInput(form)

    if (editingKey) {
      updateKey.mutate(
        { id: editingKey.id, ...input, active: form.active },
        {
          onSuccess: () => {
            toast.success("Key updated")
            setDialogOpen(false)
          },
          onError: (err: any) => toast.error(err.message),
        },
      )
    } else {
      createKey.mutate(input, {
        onSuccess: (data) => {
          toast.success("Key created")
          setDialogOpen(false)
          setRevealIsRotate(false)
          setRevealedKey(data.key)
        },
        onError: (err: any) => toast.error(err.message),
      })
    }
  }

  /*
   * Rotation is a decision, not a button.
   *
   * `graceHours` is chosen in the rotate dialog because it is the difference between "agents keep working
   * while I roll the new key out" and "everything holding the old key stops now". The
   * toast says which one happened, including when the window closes.
   */
  const [graceHours, setGraceHours] = useState(24)

  const handleRotate = (id: string) => {
    rotateKey.mutate(
      { id, graceHours },
      {
        onSuccess: (data) => {
          toast.success(
            data.previousKeyValidUntil
              ? `Key rotated. The old key keeps working until ${new Date(data.previousKeyValidUntil).toLocaleString()}.`
              : "Key rotated. The old key stopped working immediately.",
          )
          setRevealIsRotate(true)
          setRevealedKey(data.key)
        },
        onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
      },
    )
  }

  const handleDelete = (id: string) => {
    deleteKey.mutate(id, {
      onSuccess: () => {
        toast.success("Key deleted")
        setDeleteConfirm(null)
      },
      onError: (err: any) => toast.error(err.message),
    })
  }


  const copyKey = () => {
    if (revealedKey) {
      navigator.clipboard.writeText(revealedKey)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  const updateForm = (partial: Partial<KeyFormState>) => {
    setForm((prev) => ({ ...prev, ...partial }))
  }

  const toggleDay = (day: number) => {
    setForm((prev) => ({
      ...prev,
      scheduleDays: prev.scheduleDays.includes(day)
        ? prev.scheduleDays.filter((d) => d !== day)
        : [...prev.scheduleDays, day].sort(),
    }))
  }

  const toggleModel = (id: string, checked: boolean) => {
    setForm((prev) => ({
      ...prev,
      allowedModels: checked
        ? [...new Set([...prev.allowedModels, id])]
        : prev.allowedModels.filter((m) => m !== id),
    }))
  }

  return (
    <div className="space-y-6">
      {/* The shell prints the page name; this slot is the page's one action, the same
          slot MCP and Models use, so the three pages put their control in one place. */}
      <PageHeaderActions>
        <Button size="sm" onClick={openCreate}>
          <Plus className="size-3.5" />
          Create API Key
        </Button>
      </PageHeaderActions>

      <div className="flex min-h-0 flex-1 flex-col">
        {isLoading ? (
          <GatewayKeyCardsSkeleton />
        ) : !keys || keys.length === 0 ? (
          <Empty className="w-full border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Key />
              </EmptyMedia>
              <EmptyTitle>No API keys yet</EmptyTitle>
              <EmptyDescription>
                Create a key to let clients authenticate with the gateway.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={openCreate}>
                <Plus className="h-4 w-4" />
                Create your first key
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <ul className="space-y-3">
            {keys.map((key) => (
              <KeyCard
                key={key.id}
                gatewayKey={key}
                usage={usageByKey.get(key.id)}
                onEdit={openEdit}
                onRotate={setRotateConfirm}
                onDelete={setDeleteConfirm}
              />
            ))}
          </ul>
        )}
      </div>

      {/* Create/Edit Dialog */}
      <ResponsiveDialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <ResponsiveDialogContent className="sm:max-w-lg">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>
              {editingKey ? "Edit API Key" : "Create API Key"}
            </ResponsiveDialogTitle>
          </ResponsiveDialogHeader>

          <form
            id="gateway-key-form"
            onSubmit={handleSubmit}
            className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0"
          >
            <Tabs
              value={activeTab}
              onValueChange={(v) => setActiveTab(v as TabValue)}
              className="flex min-h-0 min-w-0 flex-col gap-3"
            >
              <TabsList className="grid w-full shrink-0 grid-cols-4">
                <TabsTrigger value="basics" className="min-w-0 px-1 text-xs sm:px-2.5 sm:text-sm">Basics</TabsTrigger>
                <TabsTrigger value="access" className="min-w-0 px-1 text-xs sm:px-2.5 sm:text-sm">Access</TabsTrigger>
                <TabsTrigger value="limits" className="min-w-0 px-1 text-xs sm:px-2.5 sm:text-sm">Limits</TabsTrigger>
                <TabsTrigger value="advanced" className="min-w-0 px-1 text-xs sm:px-2.5 sm:text-sm">Advanced</TabsTrigger>
              </TabsList>

              <ScrollArea
                className="-ms-1 -me-3 min-h-0 min-w-0 flex-1"
                viewportClassName="ps-1 pe-3"
                viewportStyle={{ overflowX: "hidden" }}
              >
                <TabsContent value="basics" className="min-w-0 w-full">
                    <FieldGroup>
                      <Field>
                        <FieldLabel>Key Name</FieldLabel>
                        <Input
                          value={form.name}
                          placeholder="Production app"
                          onChange={(e) => updateForm({ name: e.target.value })}
                        />
                      </Field>

                      <div data-slot="field" className="flex items-center justify-between gap-4">
                        <FieldLabel>Key Active</FieldLabel>
                        <Switch
                          checked={form.active}
                          onCheckedChange={(checked) => updateForm({ active: checked })}
                        />
                      </div>

                      <Field>
                        <FieldLabel>Expiration</FieldLabel>
                        <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                          <Select
                            value={form.expiresPreset}
                            onValueChange={(v) =>
                              v != null &&
                              updateForm({
                                expiresAt: expiresAtFor(v as ExpiryPreset),
                                expiresPreset: v as ExpiryPreset,
                              })
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="Never" />
                            </SelectTrigger>
                            <SelectContent>
                              {EXPIRY_PRESETS.map((preset) => (
                                <SelectItem key={preset} value={preset}>
                                  {preset}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {form.expiresPreset === "Custom" && (
                            <Input
                              type="datetime-local"
                              aria-label="Expiration date and time"
                              value={form.expiresAt}
                              onChange={(e) =>
                                updateForm({ expiresAt: e.target.value, expiresPreset: "Custom" })
                              }
                            />
                          )}
                        </div>
                      </Field>
                    </FieldGroup>
                  </TabsContent>

                  <TabsContent value="access" className="min-w-0 w-full">
                    <FieldGroup>
                      <Field>
                        <FieldLabel>Model Access</FieldLabel>
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            variant={form.allowedModelsMode === "allow" ? "default" : "outline"}
                            size="sm"
                            onClick={() => updateForm({ allowedModelsMode: "allow" })}
                          >
                            Whitelist
                          </Button>
                          <Button
                            type="button"
                            variant={form.allowedModelsMode === "deny" ? "default" : "outline"}
                            size="sm"
                            onClick={() => updateForm({ allowedModelsMode: "deny" })}
                          >
                            Blacklist
                          </Button>
                        </div>

                        <div className="flex min-w-0 flex-col gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button type="button" variant="outline" size="sm" className="max-w-full justify-between gap-2" />
                                }
                              >
                                <span className="truncate">
                                  {form.allowedModels.length > 0
                                    ? `${form.allowedModels.length} selected`
                                    : "Select models"}
                                </span>
                                <ChevronDown className="size-4 shrink-0" />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="start" className="max-h-64 w-72 max-w-[calc(100vw-2rem)]">
                                {modelOptions.length === 0 ? (
                                  <DropdownMenuItem disabled>No models available</DropdownMenuItem>
                                ) : (
                                  modelOptions.map((option) => (
                                    <DropdownMenuCheckboxItem
                                      key={option.id}
                                      checked={form.allowedModels.includes(option.id)}
                                      closeOnClick={false}
                                      onCheckedChange={(checked) => toggleModel(option.id, checked)}
                                      title={option.id}
                                    >
                                      <span className="flex min-w-0 flex-1 items-center gap-2">
                                        {option.provider ? (
                                          <ProviderIcon
                                            urlName={toUrlName(option.provider)}
                                            size="sm"
                                            className="size-4"
                                          />
                                        ) : (
                                          <span className="size-4 shrink-0" />
                                        )}
                                        <span className="min-w-0 flex-1 truncate">{option.label}</span>
                                      </span>
                                    </DropdownMenuCheckboxItem>
                                  ))
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                            {form.allowedModels.length > 0 && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => updateForm({ allowedModels: [] })}
                              >
                                Clear
                              </Button>
                            )}
                          </div>
                          {form.allowedModels.length > 0 && (
                            <div className="flex min-w-0 flex-wrap gap-1.5">
                              {form.allowedModels.map((id) => {
                                const option = modelOptions.find((model) => model.id === id)
                                return (
                                  <Badge
                                    key={id}
                                    variant="secondary"
                                    className="max-w-full min-w-0 gap-1 pr-1"
                                    title={id}
                                  >
                                    {option?.provider ? (
                                      <ProviderIcon
                                        urlName={toUrlName(option.provider)}
                                        size="sm"
                                        className="size-3.5"
                                      />
                                    ) : null}
                                    <span className="min-w-0 truncate">{option?.label ?? id}</span>
                                    <button
                                      type="button"
                                      aria-label={`Remove ${option?.label ?? id}`}
                                      className="shrink-0 rounded-full p-0.5 hover:bg-background/60"
                                      onClick={() => toggleModel(id, false)}
                                    >
                                      <X className="size-3" />
                                    </button>
                                  </Badge>
                                )
                              })}
                            </div>
                          )}
                        </div>
                        <FieldDescription>
                          {form.allowedModelsMode === "deny"
                            ? "Selected models are blocked. Empty blocks nothing."
                            : "Only selected models are allowed. Empty allows all models."}
                        </FieldDescription>
                      </Field>

                      <Field>
                        <FieldLabel>Allowed Connections</FieldLabel>
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant={form.allowedConnections === "all" ? "default" : "outline"}
                            onClick={() => updateForm({ allowedConnections: "all" })}
                          >
                            All
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={form.allowedConnections === "restrict" ? "default" : "outline"}
                            onClick={() => updateForm({ allowedConnections: "restrict" })}
                          >
                            Restrict
                          </Button>
                        </div>
                        {form.allowedConnections === "restrict" && (
                          <Input
                            placeholder="openai, anthropic, groq"
                            value={form.allowedConnectionsList}
                            onChange={(e) => updateForm({ allowedConnectionsList: e.target.value })}
                          />
                        )}
                      </Field>

                      <div data-slot="field" className="flex flex-col gap-3">
                        <div className="flex items-center justify-between gap-4">
                          <FieldLabel>Access Schedule</FieldLabel>
                          <Switch
                            checked={form.scheduleEnabled}
                            onCheckedChange={(checked) => updateForm({ scheduleEnabled: checked })}
                          />
                        </div>
                        {form.scheduleEnabled && (
                          <div className="flex min-w-0 flex-col gap-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <FieldLabel className="text-xs">Hours</FieldLabel>
                              <Input
                                type="number"
                                min={0}
                                max={23}
                                className="w-16"
                                aria-label="Start hour"
                                value={form.scheduleHoursStart}
                                onChange={(e) =>
                                  updateForm({ scheduleHoursStart: parseInt(e.target.value) || 0 })
                                }
                              />
                              <span className="text-xs text-muted-foreground">to</span>
                              <Input
                                type="number"
                                min={0}
                                max={23}
                                className="w-16"
                                aria-label="End hour"
                                value={form.scheduleHoursEnd}
                                onChange={(e) =>
                                  updateForm({ scheduleHoursEnd: parseInt(e.target.value) || 0 })
                                }
                              />
                            </div>
                            <div className="flex min-w-0 flex-col gap-1.5">
                              <FieldLabel className="text-xs">Days</FieldLabel>
                              <div className="grid min-w-0 grid-cols-7 gap-1">
                                {DAY_LABELS.map((label, i) => (
                                  <Button
                                    key={i}
                                    type="button"
                                    size="sm"
                                    className="w-full min-w-0 px-0"
                                    variant={form.scheduleDays.includes(i) ? "default" : "outline"}
                                    onClick={() => toggleDay(i)}
                                  >
                                    {label}
                                  </Button>
                                ))}
                              </div>
                            </div>
                            <FieldDescription>Server time; end hour inclusive.</FieldDescription>
                          </div>
                        )}
                      </div>
                    </FieldGroup>
                  </TabsContent>

                  <TabsContent value="limits" className="min-w-0 w-full">
                    <FieldGroup>
                      <Field>
                        <FieldLabel>Max Concurrent Requests</FieldLabel>
                        <Input
                          type="number"
                          min={0}
                          value={form.maxSessions}
                          onChange={(e) => updateForm({ maxSessions: parseInt(e.target.value) || 0 })}
                        />
                        <FieldDescription>0 = unlimited.</FieldDescription>
                      </Field>

                      <Field>
                        <FieldLabel>Custom Rate Limits</FieldLabel>
                        {!form.rateLimitsEnabled ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="w-fit"
                            onClick={() => updateForm({ rateLimitsEnabled: true })}
                          >
                            Add Limit
                          </Button>
                        ) : (
                          <div className="flex min-w-0 flex-col gap-3">
                            <div className="flex flex-wrap gap-3">
                              <div className="flex flex-col gap-1.5">
                                <FieldLabel className="text-xs">Requests</FieldLabel>
                                <Input
                                  type="number"
                                  min={1}
                                  className="w-24"
                                  value={form.rateLimitRequests}
                                  onChange={(e) =>
                                    updateForm({ rateLimitRequests: parseInt(e.target.value) || 1 })
                                  }
                                />
                              </div>
                              <div className="flex flex-col gap-1.5">
                                <FieldLabel className="text-xs">Window</FieldLabel>
                                <Select
                                  value={form.rateLimitWindow}
                                  // base-ui may emit null when the value is cleared; keep the
                                  // existing window rather than storing null in a string field.
                                  onValueChange={(v) => v != null && updateForm({ rateLimitWindow: v })}
                                >
                                  <SelectTrigger className="w-24">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="1m">1m</SelectItem>
                                    <SelectItem value="1h">1h</SelectItem>
                                    <SelectItem value="1d">1d</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="w-fit"
                              onClick={() => updateForm({ rateLimitsEnabled: false })}
                            >
                              Remove
                            </Button>
                          </div>
                        )}
                      </Field>

                      <Field>
                        <FieldLabel>Spend Cap</FieldLabel>
                        {!form.budgetEnabled ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="w-fit"
                            onClick={() => updateForm({ budgetEnabled: true })}
                          >
                            Set Cap
                          </Button>
                        ) : (
                          <div className="flex min-w-0 flex-col gap-3">
                            <div className="flex flex-wrap gap-3">
                              <div className="flex flex-col gap-1.5">
                                <FieldLabel className="text-xs">Limit (USD)</FieldLabel>
                                <Input
                                  inputMode="decimal"
                                  placeholder="10.00"
                                  value={form.budgetLimit}
                                  onChange={(e) => updateForm({ budgetLimit: e.target.value })}
                                />
                              </div>
                              <div className="flex flex-col gap-1.5">
                                <FieldLabel className="text-xs">Period</FieldLabel>
                                <Select
                                  value={form.budgetPeriod}
                                  onValueChange={(v) =>
                                    v != null && updateForm({ budgetPeriod: v as typeof form.budgetPeriod })
                                  }
                                >
                                  <SelectTrigger className="w-28">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="day">Day (calendar)</SelectItem>
                                    <SelectItem value="month">Month (calendar)</SelectItem>
                                    <SelectItem value="total">Total (no reset)</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-3">
                              <div className="flex flex-col gap-1.5">
                                <FieldLabel className="text-xs">When exceeded</FieldLabel>
                                <Select
                                  value={form.budgetAction}
                                  onValueChange={(v) =>
                                    v != null && updateForm({ budgetAction: v as typeof form.budgetAction })
                                  }
                                >
                                  <SelectTrigger className="w-36">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="block">Refuse requests</SelectItem>
                                    <SelectItem value="warn">Only report</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="w-fit"
                              onClick={() => updateForm({ budgetEnabled: false, budgetLimit: "" })}
                            >
                              Remove
                            </Button>
                            <FieldDescription>Leave empty for no cap.</FieldDescription>
                          </div>
                        )}
                      </Field>
                    </FieldGroup>
                  </TabsContent>

                  <TabsContent value="advanced" className="min-w-0 w-full">
                    <FieldGroup>
                      <div data-slot="field" className="flex items-start justify-between gap-4">
                        <div className="flex min-w-0 flex-col gap-1">
                          <FieldLabel>No-Log Payload Privacy</FieldLabel>
                          <FieldDescription>Do not write request-log rows for this key.</FieldDescription>
                        </div>
                        <Switch
                          checked={form.noLog}
                          onCheckedChange={(checked) => updateForm({ noLog: checked })}
                        />
                      </div>

                      <div data-slot="field" className="flex items-start justify-between gap-4">
                        <div className="flex min-w-0 flex-col gap-1">
                          <FieldLabel>Auto-Resolve</FieldLabel>
                          <FieldDescription>Prefer the model's native provider; others stay as fallback.</FieldDescription>
                        </div>
                        <Switch
                          checked={form.autoResolve}
                          onCheckedChange={(checked) => updateForm({ autoResolve: checked })}
                        />
                      </div>

                      <div data-slot="field" className="flex items-start justify-between gap-4">
                        <div className="flex min-w-0 flex-col gap-1">
                          <FieldLabel>Config Management</FieldLabel>
                          <FieldDescription>Allow configuration API access.</FieldDescription>
                        </div>
                        <Switch
                          checked={form.configManage}
                          onCheckedChange={(checked) => updateForm({ configManage: checked })}
                        />
                      </div>
                    </FieldGroup>
                  </TabsContent>
              </ScrollArea>
            </Tabs>
          </form>

          <ResponsiveDialogFooter>
            <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button type="submit" form="gateway-key-form" disabled={createKey.isPending || updateKey.isPending}>
              {editingKey ? "Save Changes" : "Create Key"}
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      {/* Key Reveal Dialog */}
      <Dialog open={!!revealedKey} onOpenChange={() => { setRevealedKey(null); setCopied(false) }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Key className="h-5 w-5" />
              {revealIsRotate ? "API Key Rotated" : "API Key Created"}
            </DialogTitle>
            <DialogDescription>
              {revealIsRotate
                ? "This is the new key. The old key is immediately invalidated."
                : "Copy this key and store it securely. It will not be shown again."}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <div className="flex items-start gap-3 p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-lg">
              <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <p className="text-sm text-amber-800 dark:text-amber-200">
                Copy this key now. It will not be shown again.
              </p>
            </div>
            <Field className="flex gap-2">
              <Input
                disabled
                value={revealedKey ?? ""}
                className="font-mono text-sm bg-muted text-muted-foreground"
              />
              <Button type="button" variant="outline" size="sm" onClick={copyKey}>
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              </Button>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <DialogClose render={<Button />}>Done</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Rotate Dialog: the grace window is the decision, so it is asked, not assumed. */}
      <ResponsiveDialog
        open={!!rotateConfirm}
        onOpenChange={(open) => {
          if (!open) setRotateConfirm(null)
        }}
      >
        <ResponsiveDialogContent className="sm:max-w-sm">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>Rotate API Key</ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              A new secret is issued. The old one keeps working for the grace window you
              choose, then stops.
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <FieldGroup className="px-4 py-2 sm:px-0">
            <Field>
              <FieldLabel>Old key stays valid for</FieldLabel>
              <Select
                items={{
                  "0": "Nothing: cut over now",
                  "1": "1 hour",
                  "24": "24 hours",
                  "72": "3 days",
                  "168": "1 week",
                }}
                value={String(graceHours)}
                onValueChange={(value) => value && setGraceHours(Number(value))}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">Nothing: cut over now</SelectItem>
                  <SelectItem value="1">1 hour</SelectItem>
                  <SelectItem value="24">24 hours</SelectItem>
                  <SelectItem value="72">3 days</SelectItem>
                  <SelectItem value="168">1 week</SelectItem>
                </SelectContent>
              </Select>
              <FieldDescription>
                Every agent still holding the old key stops working when this window
                closes.
              </FieldDescription>
            </Field>
          </FieldGroup>
          <ResponsiveDialogFooter>
            <Button type="button" variant="outline" onClick={() => setRotateConfirm(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={rotateKey.isPending}
              onClick={() => {
                if (rotateConfirm) handleRotate(rotateConfirm)
                setRotateConfirm(null)
              }}
            >
              Rotate Key
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      {/* Delete Confirmation Dialog */}
      <Dialog open={!!deleteConfirm} onOpenChange={() => setDeleteConfirm(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete API Key</DialogTitle>
            <DialogDescription>
              This action cannot be undone. Any client using this key will immediately lose access.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button
              variant="destructive"
              onClick={() => deleteConfirm && handleDelete(deleteConfirm)}
              disabled={deleteKey.isPending}
            >
              Delete Key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

