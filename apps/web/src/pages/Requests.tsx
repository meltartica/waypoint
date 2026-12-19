/**
 * The request log, in full.
 *
 * The dashboard shows a summary - model, status, when - because a dashboard's job is "is anything
 * wrong right now". Everything else about a request (tokens, cache split, latency, time to first
 * token, cost, which key called, from where, the upstream error text) needs a surface where a person
 * has chosen to look at one row, and that surface is this page.
 *
 * One row shape, one drawer. The list is deliberately a list and not a table: the identifying fact
 * (model) and the verdict (status) fit any width, and a table of eight columns on a phone is a
 * sideways scroll where the row you are looking at loses its name. Rows are honest about what
 * failed - a 429 and a 500 are different problems and get different colours.
 */
import { useMemo, useState } from "react";
import { Inbox } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { RangeSelector } from "@/components/range-selector";
import { PageHeaderActions } from "@/components/page-header-actions";
import { Section, SectionHeader } from "@/components/section";
import { RequestDetailPanel } from "@/components/request-detail-panel";
import { StatusBadge, statusTone } from "@/components/recent-request-rows";
import type { RequestRow } from "@/lib/request-row";
import { isCursorRequestPage, useRequests, type UsageRange } from "@/hooks/useApi";
import { providerLabels, toUrlName } from "@/pages/Providers";

const PAGE_SIZE = 25;

export default function Requests() {
  const [range, setRange] = useState<UsageRange>("days");
  const [page, setPage] = useState(1);
  const [cursors, setCursors] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<RequestRow | null>(null);
  const cursor = cursors.length > 0 ? cursors[cursors.length - 1] : undefined;

  const { data, isLoading, isError, isFetching } = useRequests(range, page, PAGE_SIZE, cursor);
  const cursorMode = isCursorRequestPage(data);
  const rows = ((data?.items ?? []) as RequestRow[]).filter(
    (row) => row.provider && row.provider !== "unknown",
  );
  const total: number = data?.total ?? 0;
  const totalCapped = Boolean(data?.totalCapped);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const activePage = cursorMode ? cursors.length + 1 : page;
  const hasPrev = cursorMode ? cursors.length > 0 : page > 1;
  const hasNext = cursorMode ? Boolean(data?.nextCursor) : page < pages;

  function changeRange(next: UsageRange) {
    setRange(next);
    setPage(1);
    setCursors([]);
  }

  function goPrev() {
    if (cursorMode) setCursors((stack) => stack.slice(0, -1));
    else setPage((n) => Math.max(1, n - 1));
  }

  function goNext() {
    if (cursorMode) {
      const next: string | null | undefined = data?.nextCursor;
      if (next) setCursors((stack) => [...stack, next]);
    } else {
      setPage((n) => Math.min(pages, n + 1));
    }
  }

  /*
   * Search is client-side on the page's own rows. The API's list endpoint pages the newest N in a
   * range; a server-side filter would need its own query parameter and its own index, and the
   * question this answers ("where is the groq one I just made") is about the page in front of you.
   */
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((row) =>
      [row.model, row.name ?? "", row.provider, String(row.statusCode ?? ""), row.status]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [rows, query]);

  return (
    <div className="w-full space-y-6">
      <PageHeaderActions>
        <div className="hidden items-center gap-2 sm:flex">
          <RangeSelector value={range} onChange={changeRange} />
        </div>
      </PageHeaderActions>

      <Section>
        <SectionHeader
          title="Requests"
          meta={
            total > 0
              ? totalCapped
                ? `${total}+ in range`
                : `${total} in range`
              : undefined
          }
          actions={
            <div className="relative w-full max-w-56">
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter this page"
                aria-label="Filter requests"
                className="h-8"
              />
            </div>
          }
        />

        {/* The phone's range control: the header slot is where the page name lives. */}
        <div className="flex items-center gap-2 sm:hidden">
          <RangeSelector value={range} onChange={changeRange} />
        </div>

        {isError ? (
          <p className="px-1 py-8 text-sm text-muted-foreground">Unable to load requests.</p>
        ) : isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 8 }).map((_, index) => (
              <Skeleton key={index} className="h-14 w-full" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>{rows.length === 0 ? "No requests yet" : "Nothing matches that filter"}</EmptyTitle>
              <EmptyDescription>
                {rows.length === 0
                  ? "Every call through the gateway is recorded here with its model, cost and outcome."
                  : "Clear the filter to see the rest of this page."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
            {filtered.map((row) => {
              const tone = statusTone(row.statusCode);
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => setSelected(row)}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-start transition-colors hover:bg-accent/40"
                >
                  <span
                    aria-hidden
                    className={`h-6 w-0.5 shrink-0 rounded-full ${
                      tone === "ok" ? "bg-emerald-500/60" : tone === "warn" ? "bg-amber-500/70" : "bg-destructive/70"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{row.name ?? row.model}</p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {providerLabels[toUrlName(row.provider)] ?? row.provider}
                      <span className="px-1 opacity-40">·</span>
                      {new Date(row.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      <span className="px-1 opacity-40">·</span>
                      {formatTokens(row.inputTokens + row.outputTokens)} tokens
                    </p>
                  </div>
                  <div className="shrink-0 text-end">
                    <p className="text-xs tabular-nums">${row.cost.toFixed(4)}</p>
                    <p className="text-[11px] text-muted-foreground tabular-nums">{row.latencyMs} ms</p>
                  </div>
                  <StatusBadge request={row} />
                </button>
              );
            })}
          </div>
        )}

        {hasPrev || hasNext ? (
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-xs text-muted-foreground tabular-nums">
              {cursorMode ? `Page ${activePage}` : `Page ${activePage} of ${pages}`}
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="sm"
                disabled={!hasPrev || isFetching}
                onClick={goPrev}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!hasNext || isFetching}
                onClick={goNext}
              >
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </Section>

      {selected ? (
        <ResponsiveDialog open onOpenChange={(next) => !next && setSelected(null)}>
          <ResponsiveDialogContent className="sm:max-w-xl">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle className="flex items-center gap-2">
                <StatusBadge request={selected} />
                <span className="truncate">{selected.name ?? selected.model}</span>
              </ResponsiveDialogTitle>
            </ResponsiveDialogHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 sm:px-0 sm:pb-0">
              <RequestDetailPanel req={selected as never} />
            </div>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}

      {/* An exclusion, stated rather than hidden: a 0-cost row is unpriced, not free. */}
      {rows.some((row) => row.unpriced) ? (
        <p className="text-xs text-muted-foreground">
          {rows.filter((row) => row.unpriced).length} of these rows have no models.dev price, so their
          cost reads $0.0000 rather than an estimate.
        </p>
      ) : null}
    </div>
  );
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}


