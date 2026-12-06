/**
 * Usage by user, as cards - the same shape as the model cards beside it.
 *
 * The table had the same problem the model table had: eight numeric columns, a sideways scroll on a
 * phone, and the column that names the row scrolled out of sight. Two breakdowns on one page should
 * not look like two different products either, so this is the model card with a person in it.
 *
 * Cards carry the ranking (requests, tokens, cost). The drawer carries the attribution the table
 * could not: which account, when it was last used, and the cache split.
 */
import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import type { UserUsageRow } from "@/lib/usage-rows";

function formatCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function UserRowCard({ row, rank }: { row: UserUsageRow; rank: number }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <span className="w-4 shrink-0 text-[11px] tabular-nums text-muted-foreground">{rank}</span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{row.user}</p>
        <p className="truncate text-[11px] text-muted-foreground">{row.email}</p>
      </div>
      <div className="shrink-0 text-end">
        <p className="text-sm tabular-nums">{formatCount(row.requests)}</p>
        <p className="text-[11px] text-muted-foreground">requests</p>
      </div>
      <div className="hidden shrink-0 text-end sm:block">
        <p className="text-sm tabular-nums">{formatCount(row.input + row.output)}</p>
        <p className="text-[11px] text-muted-foreground">tokens</p>
      </div>
      <div className="w-16 shrink-0 text-end">
        <p className="text-sm tabular-nums">${row.cost.toFixed(4)}</p>
        <p className="text-[11px] text-muted-foreground">cost</p>
      </div>
    </div>
  );
}

export function UsageByUserCards({
  rows,
  loading,
  top = 5,
}: {
  rows: UserUsageRow[];
  loading: boolean;
  top?: number;
}) {
  const [open, setOpen] = useState(false);

  if (loading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: Math.min(top, 3) }).map((_, index) => (
          <Skeleton key={index} className="h-12 w-full" />
        ))}
      </div>
    );
  }

  if (rows.length === 0) {
    return <p className="px-1 py-6 text-sm text-muted-foreground">No usage in this range.</p>;
  }

  const shown = rows.slice(0, top);
  const rest = rows.length - shown.length;

  return (
    <>
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {shown.map((row, index) => (
          <UserRowCard key={row.id} row={row} rank={index + 1} />
        ))}
      </div>

      {rest > 0 ? (
        <Button variant="ghost" size="sm" className="mt-2 w-full text-muted-foreground" onClick={() => setOpen(true)}>
          Show all {rows.length} users
          <ArrowRight className="size-3.5" />
        </Button>
      ) : null}

      {open ? (
        <ResponsiveDialog open onOpenChange={(next) => !next && setOpen(false)}>
          <ResponsiveDialogContent className="sm:max-w-lg">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle>Usage by user</ResponsiveDialogTitle>
            </ResponsiveDialogHeader>
            <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto px-4 pb-4 sm:px-0 sm:pb-0">
              {rows.map((row, index) => (
                <UserRowCard key={row.id} row={row} rank={index + 1} />
              ))}
            </div>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}
    </>
  );
}
