import { useEffect, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
import {
  ServerIcon,
  PlusIcon,
  CopyIcon,
  CheckIcon,
  Trash2Icon,
  RefreshCw,
  Pencil,
  Loader2Icon,
} from "lucide-react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker"
import { Spinner } from "@/components/ui/spinner"

interface McpServer {
  id: string
  name: string
  slug: string
  transport: "stdio" | "http"
  command: string | null
  args: string[] | null
  env: Record<string, string> | null
  url: string | null
  enabled: boolean
  /** Whether a MODEL may call this server's tools during a chat request. */
  invocable: boolean
  /** "ok" | "error". NULL means never checked — distinct from failing. */
  status: string | null
  /** Tool count when ok, failure reason when not. */
  statusMessage: string | null
  toolCount: number | null
  lastCheckedAt: string | null
  /** True when a background check is in flight and this result is stale. */
  stale?: boolean
  endpoint: string
}

const API_ORIGIN = import.meta.env.VITE_API_URL ?? window.location.origin

/** Coarse "3m ago" for the status tooltip. */
function formatAgo(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/**
 * Reachability indicator: green / red / grey.
 *
 * Three states, not two. `null` means NEVER CHECKED and renders grey, not green
 * — a server nobody has tested must not read as working, because that false
 * confidence is what turns a broken server into a mid-conversation surprise.
 *
 * The failure reason is the tooltip rather than the label: it is often long
 * ("spawn bun ENOENT"), and truncating it in a narrow column loses the part that
 * tells you what to fix.
 */
function StatusBadge({ server }: { server: McpServer }) {
  const ago = server.lastCheckedAt
    ? formatAgo(Date.now() - new Date(server.lastCheckedAt).getTime())
    : null

  if (server.status === "ok") {
    return (
      <span
        className="inline-flex items-center gap-1.5 text-xs"
        title={`Reachable${ago ? ` · checked ${ago}` : ""}`}
      >
        <span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden />
        <span className="text-muted-foreground">{server.statusMessage ?? "OK"}</span>
      </span>
    )
  }

  if (server.status === "error") {
    return (
      <span
        className="inline-flex items-center gap-1.5 text-xs"
        title={`${server.statusMessage ?? "Unreachable"}${ago ? ` · checked ${ago}` : ""}`}
      >
        <span className="size-2 shrink-0 rounded-full bg-destructive" aria-hidden />
        <span className="max-w-44 truncate text-destructive">Unreachable</span>
      </span>
    )
  }

  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
      title="No health check has run yet"
    >
      <span className="size-2 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden />
      Not checked
    </span>
  )
}

/**
 * The registered-servers table, as column definitions.
 *
 * The shared data table brings the sticky header, sorting and scroll cap that
 * this table previously did without — it rendered a bare `<Table>` with no
 * header treatment at all.
 */
function useMcpColumns({
  copied,
  probing,
  handleCopy,
  handleProbe,
  openEdit,
  toggle,
  toggleInvocable,
  remove,
}: {
  copied: string | null
  probing: string | null
  handleCopy: (server: McpServer) => void
  handleProbe: (server: McpServer) => void
  openEdit: (server: McpServer) => void
  toggle: { mutate: (input: { id: string; enabled: boolean }) => void }
  toggleInvocable: { mutate: (input: { id: string; invocable: boolean }) => void }
  remove: { mutate: (id: string) => void }
}) {
  return useMemo(() => {
    const helper = createAppColumnHelper<McpServer>()

    return helper.columns([
      helper.accessor("name", {
        id: "name",
        header: ({ column }) => <SortableHeader column={column} title="Name" />,
        cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
      }),
      helper.accessor("transport", {
        id: "transport",
        meta: { className: "w-[12%]" },
        header: ({ column }) => <SortableHeader column={column} title="Transport" />,
        cell: ({ row }) => <Badge variant="outline">{row.original.transport}</Badge>,
      }),
      helper.accessor("endpoint", {
        id: "endpoint",
        header: ({ column }) => <SortableHeader column={column} title="Endpoint" />,
        cell: ({ row }) => {
          const server = row.original
          return (
            <div className="flex items-center gap-2">
              <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{server.endpoint}</code>
              <Button variant="ghost" size="icon" className="size-7" onClick={() => handleCopy(server)}>
                {copied === server.id ? (
                  <CheckIcon className="size-3.5 text-green-500" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
              </Button>
            </div>
          )
        },
      }),
      /*
       * Reachability, checked when the page loads and on demand.
       *
       * Sits before the switches so "is it alive?" is answered before "should it
       * be used?" — enabling a server that cannot be reached is the mistake this
       * column exists to prevent.
       */
      helper.accessor((row) => (row.status === "ok" ? 2 : row.status === "error" ? 1 : 0), {
        id: "status",
        meta: { className: "w-[13%]" },
        header: ({ column }) => <SortableHeader column={column} title="Status" />,
        cell: ({ row }) => <StatusBadge server={row.original} />,
      }),
      helper.accessor((row) => (row.enabled ? 1 : 0), {
        id: "enabled",
        meta: { className: "w-[10%]" },
        header: ({ column }) => <SortableHeader column={column} title="Enabled" />,
        cell: ({ row }) => (
          <Switch
            checked={row.original.enabled}
            onCheckedChange={(enabled) => toggle.mutate({ id: row.original.id, enabled })}
          />
        ),
      }),
      /*
       * Model access, separate from Enabled.
       *
       * "Enabled" means external MCP clients can reach /mcp/<slug>. This means a
       * MODEL may choose to run the server during a chat — which for a stdio
       * server spawns a local process with the API's privileges. Two different
       * decisions, so two different switches; merging them would make revoking
       * model access also break a working client integration.
       */
      helper.accessor((row) => (row.invocable ? 1 : 0), {
        id: "invocable",
        meta: { className: "w-[13%]" },
        header: ({ column }) => <SortableHeader column={column} title="Model access" />,
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <Switch
              checked={row.original.invocable}
              onCheckedChange={(invocable) =>
                toggleInvocable.mutate({ id: row.original.id, invocable })
              }
              aria-label={`Let models call ${row.original.name}`}
            />
            {row.original.invocable && (
              <Badge variant="secondary" className="text-[10px]">
                Model
              </Badge>
            )}
          </div>
        ),
      }),
      helper.display({
        id: "actions",
        meta: { className: "w-[12%]" },
        header: () => <div className="text-right">Actions</div>,
        cell: ({ row }) => {
          const server = row.original
          return (
            <div className="flex justify-end gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                onClick={() => openEdit(server)}
                title="Edit this server"
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                onClick={() => handleProbe(server)}
                disabled={probing === server.id}
                title="Check this server responds"
              >
                {probing === server.id ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-destructive"
                onClick={() => remove.mutate(server.id)}
                title="Remove"
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
          )
        },
        enableSorting: false,
        enableHiding: false,
      }),
    ])
  }, [copied, probing, handleCopy, handleProbe, openEdit, toggle, toggleInvocable, remove])
}

export default function Mcp() {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [probing, setProbing] = useState<string | null>(null)
  const [checkingAll, setCheckingAll] = useState(false)

  /*
   * ONE form state serving both create and edit.
   *
   * Previously these were six loose `useState` fields plus a reset block, which
   * made edit awkward: it would need the same fields, a second dialog, and its
   * own reset. `editing` selects the mode — null means create — so the dialog is
   * written once and the payload is built once.
   */
  const [editing, setEditing] = useState<McpServer | null>(null)
  const [form, setForm] = useState({
    name: "",
    slug: "",
    transport: "stdio" as "stdio" | "http",
    command: "",
    argsText: "",
    url: "",
    envText: "",
  })
  const set = (patch: Partial<typeof form>) => setForm((prev) => ({ ...prev, ...patch }))

  const resetForm = () =>
    setForm({ name: "", slug: "", transport: "stdio", command: "", argsText: "", url: "", envText: "" })

  /** Open the dialog in edit mode, populated from the row. */
  const openEdit = (server: McpServer) => {
    setEditing(server)
    setForm({
      name: server.name,
      slug: server.slug,
      transport: server.transport,
      command: server.command ?? "",
      // `args` is stored as an argv array; shown space-separated like the create
      // flow, which is how an operator types it.
      argsText: Array.isArray(server.args) ? server.args.join(" ") : "",
      url: server.url ?? "",
      // One `KEY=value` per line — a JSON blob would be hostile to hand-edit.
      envText:
        server.env && typeof server.env === "object"
          ? Object.entries(server.env as Record<string, string>)
              .map(([k, v]) => `${k}=${v}`)
              .join("\n")
          : "",
    })
    setOpen(true)
  }

  const { data: servers, isLoading } = useQuery({
    queryKey: ["mcp-servers"],
    queryFn: () => api.get("/mcp").then((r) => r.data.data as McpServer[]),
  })

  /*
   * The list returns immediately while health checks run in the background, so a
   * stale row is re-fetched once to pick up its result.
   *
   * One re-fetch, not a poll loop: the API refreshes anything older than its TTL,
   * so a second load is enough for the status to settle. Polling would keep
   * spawning processes for a page left open, which is exactly the cost the TTL
   * window exists to avoid.
   */
  const staleCount = (servers ?? []).filter((s) => s.stale).length
  useEffect(() => {
    if (staleCount === 0) return
    const timer = setTimeout(() => qc.invalidateQueries({ queryKey: ["mcp-servers"] }), 2500)
    return () => clearTimeout(timer)
  }, [staleCount, qc])

  /*
   * One save mutation for both modes.
   *
   * The update branch PATCHes and the create branch POSTs, but everything around
   * it — payload shape, validation, invalidation, error reporting — is identical,
   * so splitting them would be two copies of one behaviour.
   */
  const save = useMutation({
    mutationFn: ({ id, payload }: { id?: string; payload: Record<string, unknown> }) =>
      (id ? api.patch(`/mcp/${id}`, payload) : api.post("/mcp", payload)).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
      setOpen(false)
      setEditing(null)
      resetForm()
      toast.success(vars.id ? "MCP server updated" : "MCP server registered")
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  /**
   * Build the request body from the form.
   *
   * `args` is split on whitespace and `env` parsed from `KEY=value` lines, both
   * matching how the create flow already accepted them — so editing round-trips
   * through the same text an operator originally typed.
   */
  const buildPayload = () => {
    const env: Record<string, string> = {}
    for (const line of form.envText.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      const eq = trimmed.indexOf("=")
      if (eq <= 0) continue
      env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
    }

    return {
      name: form.name.trim(),
      slug: form.slug.trim(),
      /*
       * `transport` is REQUIRED by the API and was previously omitted here.
       *
       * The payload used to spread only the transport-specific fields, so every
       * create and edit failed validation with
       * `transport: Required` — and because http servers have only a `url`, the
       * error read as "http is broken" rather than "a field is missing".
       */
      transport: form.transport,
      ...(form.transport === "stdio"
        ? {
            command: form.command.trim(),
            args: form.argsText.trim() ? form.argsText.trim().split(/\s+/) : [],
            ...(Object.keys(env).length ? { env } : {}),
          }
        : { url: form.url.trim() }),
    }
  }

  const handleSave = () => {
    if (!form.name.trim() || !form.slug.trim()) {
      toast.error("Name and slug are required")
      return
    }
    if (form.transport === "stdio" && !form.command.trim()) {
      toast.error("A stdio server needs a command")
      return
    }
    if (form.transport === "http" && !form.url.trim()) {
      toast.error("An http server needs a URL")
      return
    }
    save.mutate({ id: editing?.id, payload: buildPayload() })
  }

  /** Open the dialog in create mode, with a clean form. */
  const openCreate = () => {
    setEditing(null)
    resetForm()
    setOpen(true)
  }

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.patch(`/mcp/${id}`, { enabled }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mcp-servers"] }),
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  /**
   * Toggling model access is its own mutation rather than a reuse of `toggle`:
   * it is a different decision (can a MODEL run this?), it needs `mcp.invoke`
   * upstream, and conflating the two would make "disabled" and "not
   * model-callable" look like the same state in a request payload.
   */
  const toggleInvocable = useMutation({
    mutationFn: ({ id, invocable }: { id: string; invocable: boolean }) =>
      api.patch(`/mcp/${id}`, { invocable }).then((r) => r.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
      toast.success(vars.invocable ? "Models can now call this server" : "Model access revoked")
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/mcp/${id}`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
      toast.success("MCP server removed")
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const endpointUrl = (server: McpServer) => {
    // Prefer the API origin; in dev the Vite /v1-style proxy does not cover /mcp,
    // so build the absolute URL against the API port.
    const base = API_ORIGIN.startsWith("http") ? API_ORIGIN : window.location.origin
    return `${base.replace(/\/$/, "")}${server.endpoint}`
  }

  const handleCopy = async (server: McpServer) => {
    await navigator.clipboard.writeText(endpointUrl(server))
    setCopied(server.id)
    setTimeout(() => setCopied(null), 2000)
  }

  const handleProbe = async (server: McpServer) => {
    setProbing(server.id)
    try {
      const res = await api.post(`/mcp/${server.id}/probe`)
      const data = res.data?.data
      // The route reports failure as `ok:false` with HTTP 200, because the check
      // ran successfully — it is the SERVER that is down. Treating a red result
      // as a request error would surface it as a toast instead of a status.
      if (data?.ok) {
        toast.success(`${server.name}: ${data.message}`)
      } else {
        toast.error(`${server.name}: ${data.message ?? "unreachable"}`)
      }
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setProbing(null)
    }
  }

  /** Check every server at once. */
  const handleCheckAll = async () => {
    setCheckingAll(true)
    try {
      const res = await api.post("/mcp/check-all")
      const { ok, failed, checked } = res.data?.data ?? {}
      if (failed > 0) {
        toast.warning(`${checked} checked · ${ok} ok · ${failed} failing`)
      } else {
        toast.success(`${checked} checked · all ok`)
      }
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setCheckingAll(false)
    }
  }

  const mcpColumns = useMcpColumns({
    copied,
    probing,
    handleCopy,
    handleProbe,
    openEdit,
    toggle,
    toggleInvocable,
    remove,
  })

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">MCP Servers</h2>
          <p className="text-sm text-muted-foreground">
            Register a local MCP server and Waypoint serves it to any client at a public
            <span className="font-mono"> /mcp/&lt;slug&gt;</span> URL, so agents point at Waypoint
            instead of configuring each server themselves.
          </p>
        </div>

        <Dialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            // Leaving the dialog discards the edit target, so reopening from
            // "Add server" cannot arrive pre-filled with the last edited row.
            if (!next) setEditing(null)
          }}
        >
          <DialogTrigger render={<Button onClick={openCreate} />}>
            <PlusIcon className="size-4" />
            Add server
          </DialogTrigger>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{editing ? `Edit ${editing.name}` : "Register MCP server"}</DialogTitle>
              <DialogDescription>
                {editing
                  ? "Changes apply immediately. Changing the connection re-checks reachability, since the old status was earned by the old configuration."
                  : "The slug becomes the public path segment. It must be unique and URL-safe."}
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-4 py-2">
              {/*
                Name and slug share a row.

                They are both short, they are both required, and they describe the
                same thing from two angles — a display name and its URL segment —
                so stacking them wasted a row and pushed the connection fields
                below the fold. The slug's served-path hint sits under the pair,
                spanning both, because it refers to the slug but reads as the
                server's address.
              */}
              <div className="grid grid-cols-2 gap-4">
                <div className="grid gap-2">
                  <Label htmlFor="mcp-name">Name</Label>
                  <Input
                    id="mcp-name"
                    value={form.name}
                    onChange={(e) => set({ name: e.target.value })}
                    placeholder="Filesystem"
                  />
                </div>

                <div className="grid gap-2">
                  <Label htmlFor="mcp-slug">Slug</Label>
                  <Input
                    id="mcp-slug"
                    value={form.slug}
                    onChange={(e) => set({ slug: e.target.value.toLowerCase() })}
                    placeholder="shadcn"
                    className="font-mono"
                  />
                </div>
              </div>

              <p className="-mt-2 text-xs text-muted-foreground">
                Served at <span className="font-mono">/mcp/{form.slug || "<slug>"}</span>
                {editing && editing.slug !== form.slug ? (
                  // Renaming a slug breaks any client already pointed at the old
                  // path, so say so rather than letting it be discovered later.
                  <span className="text-amber-500">
                    {" "}
                    · changing this breaks clients using the old URL
                  </span>
                ) : null}
              </p>

              <div className="grid gap-2">
                <Label>Type</Label>
                {/*
                  Labelled just Local / Remote — not stdio / http.

                  Those are the WIRE PROTOCOLS, and they leaked into the UI as the
                  primary choice, asking the operator to know MCP transport names
                  in order to register a server. Local and Remote say where the
                  server is, which is the decision actually being made.

                  The labels are deliberately bare: the fields below already show
                  the mechanism, since picking one reveals exactly the input it
                  needs. The stored values stay `stdio`/`http` — display only, no
                  schema change.
                */}
                <Select
                  items={[
                    { value: "stdio", label: "Local" },
                    { value: "http", label: "Remote" },
                  ]}
                  value={form.transport}
                  onValueChange={(v) => set({ transport: v as "stdio" | "http" })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stdio">Local</SelectItem>
                    <SelectItem value="http">Remote</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {form.transport === "stdio" ? (
                <>
                  <div className="grid gap-2">
                    <Label htmlFor="mcp-command">Command</Label>
                    <Input
                      id="mcp-command"
                      value={form.command}
                      onChange={(e) => set({ command: e.target.value })}
                      placeholder="bunx"
                      className="font-mono"
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="mcp-args">Arguments</Label>
                    <Input
                      id="mcp-args"
                      value={form.argsText}
                      onChange={(e) => set({ argsText: e.target.value })}
                      placeholder="-y @modelcontextprotocol/server-filesystem /app/prisma"
                      className="font-mono"
                    />
                    <p className="text-xs text-muted-foreground">
                      Space-separated. Do not repeat the command here.
                    </p>
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="mcp-env">Environment</Label>
                    <textarea
                      id="mcp-env"
                      value={form.envText}
                      onChange={(e) => set({ envText: e.target.value })}
                      placeholder={"API_KEY=abc123\nLOG_LEVEL=debug"}
                      rows={3}
                      className="w-full rounded-md border bg-transparent px-3 py-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    />
                    <p className="text-xs text-muted-foreground">
                      One <code className="font-mono">KEY=value</code> per line. Merged over the
                      API's own environment.
                    </p>
                  </div>
                </>
              ) : (
                <div className="grid gap-2">
                  <Label htmlFor="mcp-url">URL</Label>
                  <Input
                    id="mcp-url"
                    value={form.url}
                    onChange={(e) => set({ url: e.target.value })}
                    placeholder="http://localhost:3001/mcp"
                    className="font-mono"
                  />
                </div>
              )}
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button onClick={handleSave} disabled={save.isPending}>
                {save.isPending && <Loader2Icon className="size-4 animate-spin" />}
                {editing ? "Save changes" : "Register"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      {/*
        The old one-off "N tools" marker is gone: status now lives on each row,
        where it persists, instead of appearing once at the page bottom and
        vanishing on the next render.
      */}

      <Card>
        <CardHeader>
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle>Registered servers</CardTitle>
              <CardDescription>
                Each row is reachable over streamable HTTP at its endpoint URL. Status is checked
                when this page loads, and on demand.
              </CardDescription>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCheckAll}
              disabled={checkingAll || (servers ?? []).length === 0}
            >
              {checkingAll ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <RefreshCw className="size-4" />
              )}
              Check all
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : (servers ?? []).length === 0 ? (
            <Marker>
              <MarkerIcon>
                <ServerIcon className="size-4" />
              </MarkerIcon>
              <MarkerContent>No MCP servers registered yet.</MarkerContent>
            </Marker>
          ) : (
            <DataTable
              columns={mcpColumns}
              data={servers ?? []}
              loading={isLoading}
              emptyLabel="No MCP servers registered yet."
              getRowId={(row) => row.id}
              /* Required when the list can exceed the page size — see the note
                 on Users. DataTable slices rows regardless but only renders a
                 pager when this is set, so without it rows past the page size
                 become unreachable. */
              pagination
              initialPageSize={25}
              /* Name, slug, type, status, tools, model access. */
              minWidth={820}
            />
          )}
        </CardContent>
      </Card>
    </div>
  )
}

