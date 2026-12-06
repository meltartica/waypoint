/**
 * One server in the MCP list.
 *
 * The row answers three questions in reading order and nothing else: what is this
 * (tile, name), is it local or remote (badge), and may it be used (the switch).
 * Reachability sits immediately left of the switch because enabling a server that
 * cannot be reached is the mistake the pair exists to prevent.
 *
 * Every mutation here is the row's own: a toggle changes one row, so invalidating
 * the list would otherwise require lifting three mutations into the page and
 * threading them back down. React Query's key does the sharing.
 */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import api from "@/lib/api";
import { toast } from "@/lib/notify";
import {
  endpointUrl,
  formatAgo,
  MCP_SERVERS_KEY,
  transportLabel,
  type McpServer,
} from "@/lib/mcp";
import { McpToolsSheet } from "@/components/mcp-tools-sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** `message` for the toast/error path, which every row mutation shares. */
function errorMessage(err: any): string {
  return err?.response?.data?.error?.message ?? err?.message ?? "Request failed";
}

/**
 * Reachability plus tool count, in one quiet line.
 *
 * Three states, not two: `status: null` means NEVER CHECKED and renders grey, not
 * green. A server nobody has tested must not read as working, because that false
 * confidence is what turns a broken server into a mid-conversation surprise.
 *
 * The reason lives in the tooltip, not the label: it is often long ("spawn bun
 * ENOENT"), and truncating it to fit a row loses the part that says what to fix.
 */
function ToolsStatus({ server, onOpen }: { server: McpServer; onOpen: () => void }) {
  const ago = server.lastCheckedAt
    ? formatAgo(Date.now() - new Date(server.lastCheckedAt).getTime())
    : null;
  const detail = (base: string) => (ago ? `${base} · checked ${ago}` : base);

  if (server.status === "ok") {
    /*
     * A button, because the count is the door to the list: the cached number is
     * what the health check saw, and the sheet is the on-demand `tools/list` that
     * says what they are. Rendering it as text made the only interesting fact on
     * the row unclickable.
     */
    return (
      <button
        type="button"
        onClick={onOpen}
        title={`${detail(server.statusMessage ?? "Reachable")} · click to see them`}
        className="inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-xs whitespace-nowrap transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
        <span className="tabular-nums">
          {server.toolCount ?? 0}
          {/* Below 22rem the word costs more than it explains, and the dot plus a
              number next to a server name already reads as "tools". */}
          <span className="hidden @[22rem]/row:inline"> tools</span>
        </span>
      </button>
    );
  }

  if (server.status === "error") {
    return (
      <span
        className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-destructive"
        title={detail(server.statusMessage ?? "Unreachable")}
      >
        <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />
        Unreachable
      </span>
    );
  }

  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground"
      title="No health check has run yet"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden />
      Not checked
    </span>
  );
}

export function McpServerRow({
  server,
  onEdit,
}: {
  server: McpServer;
  onEdit: (server: McpServer) => void;
}) {
  const qc = useQueryClient();
  const [copied, setCopied] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const invalidate = () => qc.invalidateQueries({ queryKey: MCP_SERVERS_KEY });

  /*
   * `enabled` only. Model access is a separate decision with its own switch in
   * the edit dialog: "external clients may reach this" and "a model may choose to
   * run this" are different acts, and for a local server the second one spawns a
   * process with this API's privileges.
   */
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api.patch(`/mcp/${server.id}`, { enabled }).then((r) => r.data),
    onSuccess: invalidate,
    onError: (err: any) => toast.error(errorMessage(err)),
  });

  const probe = useMutation({
    mutationFn: () => api.post(`/mcp/${server.id}/probe`).then((r) => r.data?.data),
    onSuccess: (data: any) => {
      /*
       * The probe route reports a FAILED CHECK as `ok: false` with HTTP 200: the
       * request worked, the SERVER is down. Treating that as a request error would
       * turn a status into a toast and lose it.
       */
      if (data?.ok) toast.success(`${server.name}: ${data.message ?? "reachable"}`);
      else toast.error(`${server.name}: ${data?.message ?? "unreachable"}`);
      invalidate();
    },
    onError: (err: any) => toast.error(errorMessage(err)),
  });

  const remove = useMutation({
    mutationFn: () => api.delete(`/mcp/${server.id}`).then((r) => r.data),
    onSuccess: () => {
      toast.success("MCP server removed");
      invalidate();
    },
    onError: (err: any) => toast.error(errorMessage(err)),
  });

  const copy = async () => {
    await navigator.clipboard.writeText(endpointUrl(server));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    /*
     * `@container/row` rather than viewport breakpoints: the same row sits in a
     * narrow pane with the sidebar open and a wide one with it collapsed, at the
     * same window size. See `section.tsx` for why the box, not the window, is the
     * question.
     */
    <div className="@container/row group/row flex items-center gap-3 rounded-xl border bg-card px-3 py-2.5 transition-colors hover:bg-accent/40">
      <span
        className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-muted-foreground"
        aria-hidden
      >
        {server.transport === "stdio" ? (
          <TerminalIcon className="size-4" />
        ) : (
          <GlobeIcon className="size-4" />
        )}
      </span>

      <div className="min-w-0 flex-1">
        {/*
         * The badges wrap to their OWN line below `26rem` of row width. Inline they
         * are `shrink-0`, so at phone width they won: the name was squeezed to "F..."
         * while two badges sat comfortably beside it. A name reduced to one letter is
         * a worse use of the line than a slightly taller row.
         *
         * `basis-full` on the group is what moves them; no duplication and no
         * conditional rendering, so the DOM order still reads name, badges, endpoint.
         */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 max-w-full truncate text-sm font-medium">{server.name}</span>
          <div className="flex shrink-0 items-center gap-2 basis-full @[26rem]/row:basis-auto">
            <Badge variant="outline">{transportLabel(server.transport)}</Badge>
            {/*
              Information, not a control. Revoking model access lives in the dialog,
              but "a model can run this" must stay visible from the list or the one
              security-relevant flag in the row becomes invisible the moment the
              table stops rendering a column for it.
            */}
            {server.invocable ? <Badge variant="secondary">Model</Badge> : null}
          </div>
        </div>
        <button
          type="button"
          onClick={copy}
          title="Copy the absolute endpoint URL"
          className="-ms-1 mt-0.5 inline-flex max-w-full items-center gap-1 truncate rounded px-1 font-mono text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <span className="truncate">{server.endpoint}</span>
          {copied ? (
            <CheckIcon className="size-3 shrink-0 text-emerald-500" />
          ) : (
            <CopyIcon className="size-3 shrink-0" />
          )}
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-3">
        <ToolsStatus server={server} onOpen={() => setToolsOpen(true)} />
        <Switch
          checked={server.enabled}
          onCheckedChange={(enabled) => toggle.mutate(enabled)}
          aria-label={`${server.enabled ? "Disable" : "Enable"} ${server.name}`}
          title="External MCP clients can reach this server at its endpoint"
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                className="opacity-60 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
              />
            }
          >
            <MoreHorizontalIcon className="size-4" />
            <span className="sr-only">Server options</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onClick={() => onEdit(server)}>
              <PencilIcon className="me-2 size-3.5" />
              Settings
            </DropdownMenuItem>
            <DropdownMenuItem onClick={copy}>
              <CopyIcon className="me-2 size-3.5" />
              Copy endpoint
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => probe.mutate()} disabled={probe.isPending}>
              {probe.isPending ? (
                <Spinner className="me-2 size-3.5" />
              ) : (
                <RefreshCwIcon className="me-2 size-3.5" />
              )}
              Check now
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
              className="text-destructive"
            >
              <Trash2Icon className="me-2 size-3.5" />
              Remove
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <McpToolsSheet server={server} open={toolsOpen} onOpenChange={setToolsOpen} />
    </div>
  );
}
