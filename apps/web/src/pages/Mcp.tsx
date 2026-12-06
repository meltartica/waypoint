/**
 * MCP Servers: the list, and the one action that grows it.
 *
 * The page owns nothing but the query and the dialog, because each row owns its
 * own mutations (a toggle changes one row) and the dialog owns its form. What is
 * left here is the list and the two controls that act on all of it.
 *
 * The app header already prints the page name, so this page does not repeat it in
 * an `<h1>`; the header slot carries the controls.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { PlusIcon, RefreshCwIcon, ServerIcon } from "lucide-react";
import api from "@/lib/api";
import { toast } from "@/lib/notify";
import { MCP_SERVERS_KEY, type McpServer } from "@/lib/mcp";
import { McpServerRow } from "@/components/mcp-server-row";
import { McpServerDialog } from "@/components/mcp-server-dialog";
import { PageHeaderActions } from "@/components/page-header-actions";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";

export default function Mcp() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  /* null = "register a new one"; a row means edit. Held across the close animation. */
  const [editing, setEditing] = useState<McpServer | null>(null);

  const { data: servers, isLoading } = useQuery({
    queryKey: MCP_SERVERS_KEY,
    queryFn: () => api.get("/mcp").then((r) => r.data.data as McpServer[]),
  });

  /*
   * The list returns immediately while health checks run in the background, so a
   * stale row is re-fetched once to pick up its result.
   *
   * One re-fetch, not a poll loop: the API refreshes anything older than its TTL,
   * so a second load is enough for the status to settle. Polling would keep
   * spawning processes for a page left open, which is exactly the cost the TTL
   * window exists to avoid.
   */
  const staleCount = (servers ?? []).filter((s) => s.stale).length;
  useEffect(() => {
    if (staleCount === 0) return;
    const timer = setTimeout(() => qc.invalidateQueries({ queryKey: MCP_SERVERS_KEY }), 2500);
    return () => clearTimeout(timer);
  }, [staleCount, qc]);

  /*
   * The OAuth callback lands here as a redirect, so the outcome arrives in the
   * query string rather than in a response the dialog could read. The parameter is
   * consumed and stripped: leaving it would repeat the toast on every refresh, and
   * `reason` is a short code, never a message from the provider.
   */
  useEffect(() => {
    const status = params.get("oauth");
    if (!status) return;

    if (status === "connected") {
      toast.success("MCP server connected");
      qc.invalidateQueries({ queryKey: MCP_SERVERS_KEY });
    } else if (status === "denied") {
      toast.error("Sign-in was cancelled");
    } else if (params.get("reason") === "bad_state") {
      toast.error("That sign-in expired. Start it again.");
    } else {
      toast.error("Sign-in failed. Start it again.");
    }

    params.delete("oauth");
    params.delete("reason");
    params.delete("server");
    setParams(params, { replace: true });
  }, [params, setParams, qc]);

  /*
   * Bulk check. The per-row "Check now" covers one server; this covers a list
   * after an outage, and it is the only reason the page asks for a sweep at all.
   */
  const checkAll = useMutation({
    mutationFn: () => api.post("/mcp/check-all").then((r) => r.data?.data),
    onSuccess: (data: any) => {
      const { ok = 0, failed = 0, checked = 0 } = data ?? {};
      if (failed > 0) toast.warning(`${checked} checked · ${ok} ok · ${failed} failing`);
      else toast.success(`${checked} checked · all ok`);
      qc.invalidateQueries({ queryKey: MCP_SERVERS_KEY });
    },
    onError: (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message),
  });

  const openCreate = () => {
    setEditing(null);
    setOpen(true);
  };

  const list = servers ?? [];

  return (
    <div className="space-y-4">
      {/*
        The slot sits immediately left of the notification bell, so the refresh is
        LAST: "reload this list" belongs beside the other always-there header control,
        not between the page name and the one action that creates something.
      */}
      <PageHeaderActions>
        <Button size="sm" onClick={openCreate}>
          <PlusIcon className="size-3.5" />
          Connect
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => checkAll.mutate()}
          disabled={checkAll.isPending || list.length === 0}
          title="Check every server"
          aria-label="Check every server"
        >
          {checkAll.isPending ? <Spinner className="size-3.5" /> : <RefreshCwIcon className="size-3.5" />}
        </Button>
      </PageHeaderActions>

      {isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <Empty className="w-full border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>No servers connected yet</EmptyTitle>
            <EmptyDescription>
              Add a local or remote MCP server and it gets an endpoint here.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={openCreate}>
              <PlusIcon className="size-3.5" />
              Connect
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div className="space-y-2">
          {list.map((server) => (
            <McpServerRow
              key={server.id}
              server={server}
              onEdit={(next) => {
                setEditing(next);
                setOpen(true);
              }}
            />
          ))}
        </div>
      )}

      <McpServerDialog open={open} onOpenChange={setOpen} server={editing} />
    </div>
  );
}
