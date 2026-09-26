import { useMemo, useState } from "react"
import { Copy, Plus, MoreHorizontal, RefreshCw, Trash2, Edit, Key, AlertTriangle, Check } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Field, FieldGroup, FieldLabel, FieldDescription, FieldSeparator } from "@/components/ui/field"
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
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  useGatewayKeys,
  useCreateGatewayKey,
  useUpdateGatewayKey,
  useDeleteGatewayKey,
  useRotateGatewayKey,
  type GatewayKey,
  type CreateGatewayKeyInput,
} from "@/hooks/useApi"
import { toast } from "sonner"

// ─── Form State ─────────────────────────────────────────────────

interface KeyFormState {
  name: string
  allowedModels: "all" | "restrict"
  allowedModelsList: string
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
  configManage: boolean
  allowedConnections: "all" | "restrict"
  allowedConnectionsList: string
}

const defaultForm: KeyFormState = {
  name: "",
  allowedModels: "all",
  allowedModelsList: "",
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
  configManage: false,
  allowedConnections: "all",
  allowedConnectionsList: "",
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function keyToForm(key: GatewayKey): KeyFormState {
  return {
    name: key.name,
    allowedModels: key.allowedModels === "all" ? "all" : "restrict",
    allowedModelsList: key.allowedModels === "all" ? "" : key.allowedModels.join(", "),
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
    expiresAt: key.expiresAt ? new Date(key.expiresAt).toISOString().slice(0, 16) : "",
    configManage: key.configManage,
    allowedConnections: key.allowedConnections === "all" ? "all" : "restrict",
    allowedConnectionsList: key.allowedConnections === "all" ? "" : key.allowedConnections.join(", "),
  }
}

function formToInput(form: KeyFormState): CreateGatewayKeyInput {
  return {
    name: form.name,
    active: form.active,
    allowedModels: form.allowedModels === "all"
      ? "all"
      : form.allowedModelsList.split(",").map((s) => s.trim()).filter(Boolean),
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
    expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
  }
}

// ─── Component ──────────────────────────────────────────────────

/**
 * The gateway-key list, as column definitions for the shared data table.
 *
 * The row menu stays in the last cell, so the table gets sorting and the sticky
 * header without the actions moving.
 */
function useKeyColumns({
  openEdit,
  handleRotate,
  setDeleteConfirm,
}: {
  openEdit: (key: GatewayKey) => void
  handleRotate: (id: string) => void
  setDeleteConfirm: (id: string | null) => void
}) {
  return useMemo(() => {
    const helper = createAppColumnHelper<GatewayKey>()
    const optionalDate = (value: string | null) =>
      value ? (
        new Date(value).toLocaleDateString()
      ) : (
        <span className="text-muted-foreground">Never</span>
      )

    return helper.columns([
      helper.accessor("name", {
        id: "name",
        header: ({ column }) => <SortableHeader column={column} title="Name" />,
        cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
      }),
      helper.accessor("keyPrefix", {
        id: "key",
        meta: { className: "w-[14%]" },
        header: ({ column }) => <SortableHeader column={column} title="Key" />,
        cell: ({ row }) => (
          <code className="rounded bg-muted px-2 py-1 text-xs">{row.original.keyPrefix}...</code>
        ),
      }),
      helper.accessor((row) => (row.active ? 1 : 0), {
        id: "status",
        meta: { className: "w-[10%]" },
        header: ({ column }) => <SortableHeader column={column} title="Status" />,
        cell: ({ row }) => (
          <Badge variant={row.original.active ? "default" : "secondary"}>
            {row.original.active ? "Active" : "Disabled"}
          </Badge>
        ),
      }),
      helper.accessor((row) => (row.allowedModels === "all" ? -1 : row.allowedModels.length), {
        id: "models",
        meta: { className: "w-[10%]" },
        header: ({ column }) => <SortableHeader column={column} title="Models" />,
        cell: ({ row }) =>
          row.original.allowedModels === "all" ? (
            <Badge variant="outline">All</Badge>
          ) : (
            <Badge variant="outline">{row.original.allowedModels.length} models</Badge>
          ),
      }),
      helper.accessor("maxSessions", {
        id: "sessions",
        meta: { className: "w-[10%]" },
        header: ({ column }) => <SortableHeader column={column} title="Sessions" />,
        cell: ({ row }) =>
          row.original.maxSessions === 0 ? "Unlimited" : row.original.maxSessions,
      }),
      helper.accessor((row) => row.expiresAt ?? "", {
        id: "expires",
        meta: { className: "w-[12%]" },
        header: ({ column }) => <SortableHeader column={column} title="Expires" />,
        cell: ({ row }) => optionalDate(row.original.expiresAt),
      }),
      helper.accessor((row) => row.lastUsedAt ?? "", {
        id: "lastUsed",
        meta: { className: "w-[12%]" },
        header: ({ column }) => <SortableHeader column={column} title="Last Used" />,
        cell: ({ row }) => optionalDate(row.original.lastUsedAt),
      }),
      helper.display({
        id: "actions",
        meta: { className: "w-[5%]" },
        header: () => null,
        cell: ({ row }) => {
          const key = row.original
          return (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" size="sm" />}>
                <MoreHorizontal className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => openEdit(key)}>
                  <Edit className="h-4 w-4 mr-2" />
                  Edit
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleRotate(key.id)}>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Rotate
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-destructive"
                  onClick={() => setDeleteConfirm(key.id)}
                >
                  <Trash2 className="h-4 w-4 mr-2" />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )
        },
        enableSorting: false,
        enableHiding: false,
      }),
    ])
  }, [openEdit, handleRotate, setDeleteConfirm])
}

export default function GatewayKeys() {
  const { data: keys, isLoading } = useGatewayKeys()
  const createKey = useCreateGatewayKey()
  const updateKey = useUpdateGatewayKey()
  const deleteKey = useDeleteGatewayKey()
  const rotateKey = useRotateGatewayKey()

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingKey, setEditingKey] = useState<GatewayKey | null>(null)
  const [form, setForm] = useState<KeyFormState>(defaultForm)
  const [revealedKey, setRevealedKey] = useState<string | null>(null)
  const [revealIsRotate, setRevealIsRotate] = useState(false)
  const [copied, setCopied] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)

  const openCreate = () => {
    setEditingKey(null)
    setForm(defaultForm)
    setDialogOpen(true)
  }

  const openEdit = (key: GatewayKey) => {
    setEditingKey(key)
    setForm(keyToForm(key))
    setDialogOpen(true)
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!form.name.trim()) {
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

  const handleRotate = (id: string) => {
    rotateKey.mutate(id, {
      onSuccess: (data) => {
        toast.success("Key rotated")
        setRevealIsRotate(true)
        setRevealedKey(data.key)
      },
      onError: (err: any) => toast.error(err.message),
    })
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

  const keyColumns = useKeyColumns({ openEdit, handleRotate, setDeleteConfirm })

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

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex justify-end">
        <Button onClick={openCreate}>
          <Plus className="h-4 w-4 mr-2" />
          Create API Key
        </Button>
      </div>

      {/* Keys Table */}
      <Card>
        <CardHeader>
          <CardTitle>Gateway Keys</CardTitle>
          <CardDescription>
            {keys?.length ?? 0} key{keys?.length !== 1 ? "s" : ""} configured
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="text-sm text-muted-foreground py-8 text-center">Loading...</div>
          ) : !keys || keys.length === 0 ? (
            <Empty className="border-0">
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
            <DataTable
              columns={keyColumns}
              data={keys}
              emptyLabel="No API keys yet."
              getRowId={(key) => key.id}
            />
          )}
        </CardContent>
      </Card>

      {/* Create/Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-lg max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden">
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-col">
            <DialogHeader>
              <DialogTitle>{editingKey ? "Edit API Key" : "Create API Key"}</DialogTitle>
              <DialogDescription>
                {editingKey
                  ? "Update the configuration for this API key."
                  : "Configure a new gateway API key for client authentication."}
              </DialogDescription>
            </DialogHeader>

            {/* min-h-0 lets this flex child shrink below its content height, which is
                what makes the region scroll instead of pushing the footer off-screen. */}
            <ScrollArea className="-mx-6 my-4 min-h-0 flex-1 px-6">
              <FieldGroup className="py-1">
                {/* Key Name */}
                <Field>
                  <FieldLabel>Key Name</FieldLabel>
                  <Input
                    placeholder="Production"
                    value={form.name}
                    onChange={(e) => updateForm({ name: e.target.value })}
                  />
                  <FieldDescription>Choose descriptive name to identify this key's purpose</FieldDescription>
                </Field>

                <FieldSeparator />

                {/* Allowed Models */}
                <Field>
                  <FieldLabel>Allowed Models</FieldLabel>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant={form.allowedModels === "all" ? "default" : "outline"}
                      size="sm"
                      onClick={() => updateForm({ allowedModels: "all" })}
                    >
                      Allow All
                    </Button>
                    <Button
                      type="button"
                      variant={form.allowedModels === "restrict" ? "default" : "outline"}
                      size="sm"
                      onClick={() => updateForm({ allowedModels: "restrict" })}
                    >
                      Restrict
                    </Button>
                  </div>
                  {form.allowedModels === "all" ? (
                    <FieldDescription>This key can access all available models.</FieldDescription>
                  ) : (
                    <Input
                      placeholder="gpt-4, claude-3-opus, gemini-pro"
                      value={form.allowedModelsList}
                      onChange={(e) => updateForm({ allowedModelsList: e.target.value })}
                    />
                  )}
                </Field>

                <FieldSeparator />

                {/* Key Active */}
                <div data-slot="field" className="flex items-start justify-between gap-4">
                  <div>
                    <FieldLabel>Key Active</FieldLabel>
                    <FieldDescription>
                      Enable or disable this API key. Disabled keys are immediately rejected with 403.
                    </FieldDescription>
                  </div>
                  <Switch
                    checked={form.active}
                    onCheckedChange={(checked) => updateForm({ active: checked })}
                  />
                </div>

                <FieldSeparator />

                {/* Max Active Sessions */}
                <Field>
                  <FieldLabel>Max Active Sessions</FieldLabel>
                  <Input
                    type="number"
                    min={0}
                    value={form.maxSessions}
                    onChange={(e) => updateForm({ maxSessions: parseInt(e.target.value) || 0 })}
                  />
                  <FieldDescription>
                    0 = unlimited. Return 429 when this key exceeds concurrent sticky sessions.
                  </FieldDescription>
                </Field>

                <FieldSeparator />

                {/* Custom Rate Limits */}
                <Field>
                  <FieldLabel>Custom Rate Limits</FieldLabel>
                  {!form.rateLimitsEnabled ? (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => updateForm({ rateLimitsEnabled: true })}
                      >
                        Add Limit
                      </Button>
                      <FieldDescription>
                        Override global default limits. Leave empty to use defaults.
                      </FieldDescription>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-end gap-3">
                      <div className="flex flex-col gap-1.5">
                        <FieldLabel className="text-xs">Requests</FieldLabel>
                        <Input
                          type="number"
                          min={1}
                          className="w-24"
                          value={form.rateLimitRequests}
                          onChange={(e) => updateForm({ rateLimitRequests: parseInt(e.target.value) || 1 })}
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
                            <SelectItem value="1s">1s</SelectItem>
                            <SelectItem value="1m">1m</SelectItem>
                            <SelectItem value="1h">1h</SelectItem>
                            <SelectItem value="1d">1d</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => updateForm({ rateLimitsEnabled: false })}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </Field>

                <FieldSeparator />

                {/* Access Schedule */}
                <div data-slot="field" className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <FieldLabel>Access Schedule</FieldLabel>
                      <FieldDescription>
                        Restrict access to specific hours and days of week.
                      </FieldDescription>
                    </div>
                    <Switch
                      checked={form.scheduleEnabled}
                      onCheckedChange={(checked) => updateForm({ scheduleEnabled: checked })}
                    />
                  </div>
                  {form.scheduleEnabled && (
                    <div className="space-y-3 pl-1 mt-2">
                      <div className="flex items-center gap-3">
                        <FieldLabel className="text-xs">Hours</FieldLabel>
                        <Input
                          type="number"
                          min={0}
                          max={23}
                          className="w-16"
                          value={form.scheduleHoursStart}
                          onChange={(e) => updateForm({ scheduleHoursStart: parseInt(e.target.value) || 0 })}
                        />
                        <span className="text-muted-foreground">to</span>
                        <Input
                          type="number"
                          min={0}
                          max={23}
                          className="w-16"
                          value={form.scheduleHoursEnd}
                          onChange={(e) => updateForm({ scheduleHoursEnd: parseInt(e.target.value) || 0 })}
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <FieldLabel className="text-xs">Days</FieldLabel>
                        <div className="flex gap-1">
                          {DAY_LABELS.map((label, i) => (
                            <Button
                              key={i}
                              type="button"
                              variant={form.scheduleDays.includes(i) ? "default" : "outline"}
                              size="sm"
                              className="w-12 h-8 text-xs"
                              onClick={() => toggleDay(i)}
                            >
                              {label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <FieldSeparator />

                {/* No-Log Payload Privacy */}
                <div data-slot="field" className="flex items-start justify-between gap-4">
                  <div>
                    <FieldLabel>No-Log Payload Privacy</FieldLabel>
                    <FieldDescription>
                      Disable request/response payload persistence for this API key.
                    </FieldDescription>
                  </div>
                  <Switch
                    checked={form.noLog}
                    onCheckedChange={(checked) => updateForm({ noLog: checked })}
                  />
                </div>

                <FieldSeparator />

                {/* Auto-Resolve */}
                <div data-slot="field" className="flex items-start justify-between gap-4">
                  <div>
                    <FieldLabel>Auto-Resolve</FieldLabel>
                    <FieldDescription>
                      Auto-resolve ambiguous model names to native provider for this API key.
                    </FieldDescription>
                  </div>
                  <Switch
                    checked={form.autoResolve}
                    onCheckedChange={(checked) => updateForm({ autoResolve: checked })}
                  />
                </div>

                <FieldSeparator />

                {/* Expiration Date */}
                <Field>
                  <FieldLabel>Expiration Date</FieldLabel>
                  <Input
                    type="datetime-local"
                    value={form.expiresAt}
                    onChange={(e) => updateForm({ expiresAt: e.target.value })}
                  />
                  <FieldDescription>
                    Key will automatically stop working after this date.
                  </FieldDescription>
                </Field>

                <FieldSeparator />

                {/* Config Management */}
                <div data-slot="field" className="flex items-start justify-between gap-4">
                  <div>
                    <FieldLabel>Config Management</FieldLabel>
                    <FieldDescription>
                      Allow this API key to manage OmniRoute configuration.
                    </FieldDescription>
                  </div>
                  <Switch
                    checked={form.configManage}
                    onCheckedChange={(checked) => updateForm({ configManage: checked })}
                  />
                </div>

                <FieldSeparator />

                {/* Allowed Connections */}
                <Field>
                  <FieldLabel>Allowed Connections</FieldLabel>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant={form.allowedConnections === "all" ? "default" : "outline"}
                      size="sm"
                      onClick={() => updateForm({ allowedConnections: "all" })}
                    >
                      All
                    </Button>
                    <Button
                      type="button"
                      variant={form.allowedConnections === "restrict" ? "default" : "outline"}
                      size="sm"
                      onClick={() => updateForm({ allowedConnections: "restrict" })}
                    >
                      Restrict
                    </Button>
                  </div>
                  {form.allowedConnections === "all" ? (
                    <FieldDescription>This key can use any active connection.</FieldDescription>
                  ) : (
                    <Input
                      placeholder="openai, anthropic, groq"
                      value={form.allowedConnectionsList}
                      onChange={(e) => updateForm({ allowedConnectionsList: e.target.value })}
                    />
                  )}
                </Field>
              </FieldGroup>
            </ScrollArea>

            <DialogFooter className="mt-4">
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button type="submit" disabled={createKey.isPending || updateKey.isPending}>
                {editingKey ? "Save Changes" : "Create Key"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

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
