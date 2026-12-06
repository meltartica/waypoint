/**
 * Usage by model, as cards.
 *
 * The table showed eight numeric columns for every model the range touched. On a phone that is a
 * sideways scroll through numbers with the model name pinned off-screen - the one column that
 * identifies the row is the one you cannot see (see the report: "Model Name" plus a horizontal
 * scrollbar, and nothing else). A card inverts it: the model leads, three figures follow, and the
 * long tail does not have to fit at all.
 *
 * Five cards, then a drawer. Five is what fits one screen without scrolling on a phone and reads as
 * a ranking on a desktop; the rest are one tap away rather than a scrollbar away, and the drawer
 * carries them in the SAME shape so nothing has to be re-learned.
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
import { providerLogos, remoteLogo } from "@/lib/logos";
import { toUrlName } from "@/pages/Providers";
import type { ModelUsageRow } from "@/lib/usage-rows";

/** Shared by the cards and the drawer: one row shape, two surfaces. */
function ModelRow({ row, rank }: { row: ModelUsageRow; rank: number }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <span className="w-4 shrink-0 text-[11px] tabular-nums text-muted-foreground">{rank}</span>
      {/* The provider's mark, because the name alone does not say who served it - and the same model
          id can be reachable through several. Falling back to the initials is the tile's own job. */}
      {row.provider ? (
        <img
          src={providerLogos[toUrlName(row.provider)] ?? remoteLogo(toUrlName(row.provider))}
          alt=""
          className="size-4 shrink-0 object-contain dark:grayscale dark:brightness-0 dark:invert"
        />
      ) : (
        <span className="size-4 shrink-0" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{row.name ?? row.model}</p>
        {row.name ? (
          <p className="truncate font-mono text-[11px] text-muted-foreground">{row.model}</p>
        ) : null}
      </div>
      <div className="shrink-0 text-end">
        <p className="text-sm tabular-nums">{formatCount(row.requests)}</p>
        <p className="text-[11px] text-muted-foreground">requests</p>
      </div>
      {/* Tokens, not cost: a ranking answers "what is this gateway used for", and cost per model is
          a billing question that the request log answers exactly instead of in four decimals. */}
      <div className="w-20 shrink-0 text-end">
        <p className="text-sm tabular-nums">{formatCount(row.input + row.output)}</p>
        <p className="text-[11px] text-muted-foreground">tokens</p>
      </div>
    </div>
  );
}

function formatCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

export function UsageByModelCards({
  rows,
  loading,
  top = 5,
}: {
  rows: ModelUsageRow[];
  loading: boolean;
  top?: number;
}) {
  const [open, setOpen] = useState(false);

  if (loading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: top }).map((_, index) => (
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
          <ModelRow key={row.model} row={row} rank={index + 1} />
        ))}
      </div>

      {rest > 0 ? (
        <Button variant="ghost" size="sm" className="mt-2 w-full text-muted-foreground" onClick={() => setOpen(true)}>
          Show all {rows.length} models
          <ArrowRight className="size-3.5" />
        </Button>
      ) : null}

      {open ? (
        <ResponsiveDialog open onOpenChange={(next) => !next && setOpen(false)}>
          <ResponsiveDialogContent className="sm:max-w-lg">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle>Usage by model</ResponsiveDialogTitle>
            </ResponsiveDialogHeader>
            <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto px-4 pb-4 sm:px-0 sm:pb-0">
              {rows.map((row, index) => (
                <ModelRow key={row.model} row={row} rank={index + 1} />
              ))}
            </div>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}
    </>
  );
}
