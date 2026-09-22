import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import api from "@/lib/api"
import { toast } from "sonner"
import {
  ServerIcon,
  PlusIcon,
  CopyIcon,
  CheckIcon,
  Trash2Icon,
  PlayIcon,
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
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
  endpoint: string
}

const API_ORIGIN = import.meta.env.VITE_API_URL ?? window.location.origin

export default function Mcp() {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [probing, setProbing] = useState<string | null>(null)
  const [probeResult, setProbeResult] = useState<{ slug: string; tools: string[] } | null>(null)

  const [name, setName] = useState("")
  const [slug, setSlug] = useState("")
  const [transport, setTransport] = useState<"stdio" | "http">("stdio")
  const [command, setCommand] = useState("")
  const [argsText, setArgsText] = useState("")
  const [url, setUrl] = useState("")

  const { data: servers, isLoading } = useQuery({
    queryKey: ["mcp-servers"],
    queryFn: () => api.get("/mcp").then((r) => r.data.data as McpServer[]),
  })

  const create = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api.post("/mcp", payload).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
      setOpen(false)
      toast.success("MCP server registered")
      setName(""); setSlug(""); setCommand(""); setArgsText(""); setUrl("")
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.patch(`/mcp/${id}`, { enabled }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mcp-servers"] }),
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
    setProbeResult(null)
    try {
      const res = await api.post(`/mcp/${server.id}/probe`)
      const tools = (res.data?.data?.tools?.result?.tools ?? []).map((t: any) => t.name)
      setProbeResult({ slug: server.slug, tools })
      toast.success(`${server.name}: ${tools.length} tools`)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setProbing(null)
    }
  }

  const handleCreate = () => {
    if (!name.trim() || !slug.trim()) {
      toast.error("Name and slug are required")
      return
    }
    create.mutate({
      name: name.trim(),
      slug: slug.trim(),
      transport,
      ...(transport === "stdio"
        ? {
            command: command.trim(),
            args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
          }
        : { url: url.trim() }),
    })
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">MCP Servers</h2>
          <p className="text-sm text-muted-foreground">
            Register a local MCP server and Waypoint serves it to any client at a public
            <span className="font-mono"> /mcp/&lt;slug&gt;</span> URL — so agents point at Waypoint
            instead of configuring each server themselves.
          </p>
        </div>

        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <Button>
              <PlusIcon className="size-4" />
              Add server
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Register MCP server</DialogTitle>
              <DialogDescription>
                The slug becomes the public path segment. It must be unique and URL-safe.
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-4 py-2">
              <div className="grid gap-2">
                <Label htmlFor="mcp-name">Name</Label>
                <Input id="mcp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Filesystem" />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="mcp-slug">Slug</Label>
                <Input
                  id="mcp-slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase())}
                  placeholder="shadcn"
                  className="font-mono"
                />
                <p className="text-xs text-muted-foreground">
                  Served at <span className="font-mono">/mcp/{slug || "<slug>"}</span>
                </p>
              </div>

              <div className="grid gap-2">
                <Label>Transport</Label>
                <Select value={transport} onValueChange={(v) => setTransport(v as "stdio" | "http")}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stdio">stdio — spawn a local command</SelectItem>
                    <SelectItem value="http">http — proxy to an existing URL</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {transport === "stdio" ? (
                <>
                  <div className="grid gap-2">
                    <Label htmlFor="mcp-command">Command</Label>
                    <Input
                      id="mcp-command"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="npx"
                      className="font-mono"
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="mcp-args">Arguments</Label>
                    <Input
                      id="mcp-args"
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="-y @modelcontextprotocol/server-filesystem /path"
                      className="font-mono"
                    />
                  </div>
                  <Marker variant="border">
                    <MarkerIcon>
                      <ServerIcon className="size-4" />
                    </MarkerIcon>
                    <MarkerContent>
                      stdio servers run as a local process with this API's privileges. Only register
                      commands you trust.
                    </MarkerContent>
                  </Marker>
                </>
              ) : (
                <div className="grid gap-2">
                  <Label htmlFor="mcp-url">URL</Label>
                  <Input
                    id="mcp-url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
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
              <Button onClick={handleCreate} disabled={create.isPending}>
                {create.isPending && <Loader2Icon className="size-4 animate-spin" />}
                Register
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      {probeResult && (
        <Marker variant="border">
          <MarkerIcon>
            <CheckIcon className="size-4" />
          </MarkerIcon>
          <MarkerContent>
            {probeResult.slug} exposes {probeResult.tools.length} tools: {probeResult.tools.join(", ")}
          </MarkerContent>
        </Marker>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Registered servers</CardTitle>
          <CardDescription>
            Each row is reachable over streamable HTTP at its endpoint URL.
          </CardDescription>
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
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Transport</TableHead>
                  <TableHead>Endpoint</TableHead>
                  <TableHead>Enabled</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(servers ?? []).map((server) => (
                  <TableRow key={server.id}>
                    <TableCell className="font-medium">{server.name}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{server.transport}</Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          {server.endpoint}
                        </code>
                        <Button variant="ghost" size="icon" className="size-7" onClick={() => handleCopy(server)}>
                          {copied === server.id ? (
                            <CheckIcon className="size-3.5 text-green-500" />
                          ) : (
                            <CopyIcon className="size-3.5" />
                          )}
                        </Button>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Switch
                        checked={server.enabled}
                        onCheckedChange={(enabled) => toggle.mutate({ id: server.id, enabled })}
                      />
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7"
                          onClick={() => handleProbe(server)}
                          disabled={probing === server.id}
                          title="List tools"
                        >
                          {probing === server.id ? (
                            <Spinner className="size-3.5" />
                          ) : (
                            <PlayIcon className="size-3.5" />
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
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
