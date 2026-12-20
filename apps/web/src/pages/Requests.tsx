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
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowRight, Inbox, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { DateRangeMenu } from "@/components/date-range-menu";
import { SearchToolbar } from "@/components/search-toolbar";
import { RequestsSkeleton } from "@/components/page-skeletons";
import { Section } from "@/components/section";
import { RequestDetailPanel } from "@/components/request-detail-panel";
import { StatusBadge, statusTone } from "@/components/recent-request-rows";
import type { RequestRow } from "@/lib/request-row";
import {
  nextRequestPageParam,
  requestsPath,
  type RequestPageParam,
  type UsageRange,
} from "@/hooks/useApi";
import api from "@/lib/api";
import { providerLabels, toUrlName } from "@/pages/Providers";

const PAGE_SIZE = 25;

interface RequestsPage {
  items: RequestRow[];
  total?: number;
  totalCapped?: boolean;
  page?: number;
  pageSize?: number;
  nextCursor?: string | null;
}

const RANGE_OPTIONS: { value: UsageRange; label: string }[] = [
  { value: "hours", label: "Last 24 hours" },
  { value: "days", label: "Last 30 days" },
  { value: "months", label: "Last 12 months" },
  { value: "total", label: "All time" },
];

export default function Requests() {
  const [range, setRange] = useState<UsageRange>("days");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<RequestRow | null>(null);

  const { data, isLoading, isError, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useInfiniteQuery({
      queryKey: ["requests", range],
      initialPageParam: { page: 1 } as RequestPageParam,
      staleTime: 10_000,
      queryFn: ({ pageParam }) =>
        api
          .get(requestsPath(range, pageParam.page, PAGE_SIZE, pageParam.cursor))
          .then((r) => r.data.data as RequestsPage),
      getNextPageParam: (last, _pages, lastParam) =>
        nextRequestPageParam(last, lastParam ?? { page: 1 }, PAGE_SIZE),
    });

  const rows = (data?.pages.flatMap((page) => page.items ?? []) ?? []).filter(
    (row) => row.provider && row.provider !== "unknown",
  );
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
      <Section>
        <SearchToolbar
          value={query}
          onChange={setQuery}
          placeholder="Filter requests"
          ariaLabel="Filter requests"
        >
          <DateRangeMenu value={range} options={RANGE_OPTIONS} onChange={setRange} />
        </SearchToolbar>

        {isError ? (
          <p className="px-1 py-8 text-sm text-muted-foreground">Unable to load requests.</p>
        ) : isLoading ? (
          <RequestsSkeleton toolbar={false} />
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
                  : "Clear the filter to see the rest of the requests."}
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

        {hasNextPage ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2 w-full text-muted-foreground"
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
          >
            {isFetchingNextPage ? <Spinner className="size-3.5" /> : null}
            Show more
            <ArrowRight className="size-3.5" />
          </Button>
        ) : null}
      </Section>

      {selected ? (
        <ResponsiveDialog open onOpenChange={(next) => !next && setSelected(null)}>
          <ResponsiveDialogContent
            showCloseButton={false}
            className="max-h-[85dvh] gap-0 p-0 sm:max-w-xl"
          >
            <ResponsiveDialogHeader className="flex shrink-0 flex-row items-center justify-between gap-2 space-y-0 border-b px-3 py-3 text-start sm:px-4">
              <ResponsiveDialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
                <StatusBadge request={selected} />
                <span className="truncate">{selected.name ?? selected.model}</span>
              </ResponsiveDialogTitle>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Close"
                onClick={() => setSelected(null)}
              >
                <X className="size-4" />
              </Button>
            </ResponsiveDialogHeader>
            <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] px-3 py-4 sm:px-4 sm:py-5">
              <ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5" data-slot="request-detail">
                <RequestDetailPanel req={selected as never} />
              </ScrollArea>
            </div>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}

    </div>
  );
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}


