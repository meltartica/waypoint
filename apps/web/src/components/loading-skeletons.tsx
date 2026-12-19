/**
 * Shared loading placeholders for list and card surfaces.
 *
 * Each skeleton mirrors the bordered card or row it replaces (dividers, padding,
 * leading mark and trailing affordance) so the page does not jump when data lands.
 */
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

const TITLE_WIDTHS = ["w-1/3", "w-2/5", "w-1/4", "w-1/2"]

export function ListSkeleton({
  rows = 6,
  leading = "bar",
  trailing = "badge",
  className,
}: {
  rows?: number
  leading?: "bar" | "avatar" | "icon" | "badge" | "none"
  trailing?: "badge" | "actions" | "none"
  className?: string
}) {
  return (
    <div className={cn("divide-y divide-border overflow-hidden rounded-xl border bg-card", className)}>
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 px-3 py-2.5">
          {leading === "bar" ? (
            <Skeleton className="h-6 w-0.5 shrink-0 rounded-full" />
          ) : leading === "avatar" ? (
            <Skeleton className="size-8 shrink-0 rounded-full" />
          ) : leading === "icon" ? (
            <Skeleton className="size-5 shrink-0 rounded-md" />
          ) : leading === "badge" ? (
            <Skeleton className="h-5 w-14 shrink-0 rounded-full" />
          ) : null}
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-3.5 max-w-48", TITLE_WIDTHS[index % TITLE_WIDTHS.length])} />
            <Skeleton className="h-2.5 w-1/2 max-w-64" />
          </div>
          {trailing === "badge" ? (
            <Skeleton className="h-5 w-14 shrink-0 rounded-full" />
          ) : trailing === "actions" ? (
            <div className="flex shrink-0 items-center gap-1">
              <Skeleton className="size-7 rounded-md" />
              <Skeleton className="size-7 rounded-md" />
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function StackedCardsSkeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-2", className)}>
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 rounded-xl border bg-card px-3 py-3">
          <Skeleton className="size-9 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-3.5 max-w-40", TITLE_WIDTHS[index % TITLE_WIDTHS.length])} />
            <Skeleton className="h-2.5 w-1/2 max-w-64" />
          </div>
          <Skeleton className="h-5 w-14 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  )
}

export function CardGridSkeleton({
  count = 3,
  className = "grid gap-4 @xl/main:grid-cols-2 @5xl/main:grid-cols-3",
}: {
  count?: number
  className?: string
}) {
  return (
    <div className={className}>
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} className="space-y-3 rounded-xl border bg-card p-4">
          <div className="flex items-center gap-2">
            <Skeleton className="size-8 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-1">
              <Skeleton className="h-3.5 w-1/3 max-w-36" />
              <Skeleton className="h-2.5 w-1/2 max-w-28" />
            </div>
            <Skeleton className="h-5 w-12 shrink-0 rounded-full" />
          </div>
          <div className="space-y-2 border-t pt-3">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-2.5 w-2/3" />
          </div>
          <div className="space-y-2 border-t pt-3">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-2.5 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  )
}

export function FormCardsSkeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-3", className)}>
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="space-y-3 rounded-xl border bg-card p-4">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-8 w-full max-w-72" />
          <Skeleton className="h-2.5 w-48 max-w-full" />
        </div>
      ))}
    </div>
  )
}

export function DetailedCardsSkeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-3", className)}>
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="rounded-xl border bg-card p-4">
          <div className="flex items-start gap-3">
            <Skeleton className="size-9 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-1/3 max-w-48" />
              <Skeleton className="h-3 w-1/2 max-w-64" />
            </div>
            <Skeleton className="size-8 shrink-0 rounded-md" />
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 border-t pt-3 sm:grid-cols-4">
            {Array.from({ length: 4 }).map((_, cell) => (
              <div key={cell} className="space-y-1.5">
                <Skeleton className="h-2.5 w-12" />
                <Skeleton className="h-3 w-20" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function ChartSkeleton({ className }: { className?: string }) {
  const heights = [42, 68, 36, 82, 54, 72, 48, 90, 60, 76, 44, 84]
  return (
    <div className={cn("flex h-[240px] items-end gap-2 px-2 pt-6", className)}>
      {heights.map((height, index) => (
        <Skeleton key={index} className="flex-1 rounded-t-sm" style={{ height: `${height}%` }} />
      ))}
    </div>
  )
}
