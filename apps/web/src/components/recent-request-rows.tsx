/**
 * The dashboard's request log: one line per request, model first and the outcome as a badge.
 *
 * The table behind this had eight columns and a horizontal scrollbar *inside* a page that already
 * scrolls, on a phone, with the model name pinned off-screen. Everything except "what ran, and did
 * it work" belongs on the log page, which is one tap away and can afford the room.
 *
 * So a row is: status badge, model, and when. Nothing else - the counts, the latency, the cost and
 * the attribution live in the drawer on `/requests`, and this section's job is to say whether the
 * gateway is healthy right now.
 */
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { RequestRow } from "@/lib/request-row";

/** 2xx is a pass, 4xx the caller's problem, 5xx ours. One glance, three colours. */
export function statusTone(code: number | null | undefined): "ok" | "warn" | "bad" {
  if (!code) return "warn";
  if (code < 400) return "ok";
  return code < 500 ? "warn" : "bad";
}

export function StatusBadge({ request }: { request: RequestRow }) {
  const tone = statusTone(request.statusCode);
  return (
    <Badge
      variant={tone === "ok" ? "secondary" : "outline"}
      className={
        tone === "ok"
          ? "tabular-nums text-[10px] font-normal"
          : tone === "warn"
            ? "border-amber-500/40 tabular-nums text-[10px] font-normal text-amber-500"
            : "border-destructive/40 tabular-nums text-[10px] font-normal text-destructive"
      }
    >
      {request.statusCode ?? request.status}
    </Badge>
  );
}

function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function RecentRequestRows({
  rows,
  loading,
  limit = 8,
}: {
  rows: RequestRow[];
  loading: boolean;
  limit?: number;
}) {
  if (loading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 4 }).map((_, index) => (
          <Skeleton key={index} className="h-10 w-full" />
        ))}
      </div>
    );
  }

  const visible = rows.slice(0, limit);
  if (visible.length === 0) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">No requests in this range.</p>;
  }

  return (
    <>
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {visible.map((request) => (
          <div key={request.id} className="flex items-center gap-3 px-3 py-2">
            <StatusBadge request={request} />
            <span className="min-w-0 flex-1 truncate text-sm">{request.name ?? request.model}</span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {ago(request.timestamp)}
            </span>
          </div>
        ))}
      </div>
      <Button variant="ghost" size="sm" className="mt-2 w-full text-muted-foreground" render={<Link to="/requests" />}>
        Show more
        <ArrowRight className="size-3.5" />
      </Button>
    </>
  );
}
