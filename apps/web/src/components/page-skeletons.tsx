/**
 * Page-specific loading skeletons.
 *
 * Each surface gets the shape of the page it stands in for: toolbars, cards,
 * rows, switches, gauges and columns differ per page instead of one generic row.
 */
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

const WIDTHS = ["w-1/3", "w-2/5", "w-1/4", "w-1/2"]

function ToolbarSk({ fields = 1 }: { fields?: number }) {
  return (
    <div className="flex items-center gap-1.5">
      <Skeleton className="h-8 min-w-0 flex-1 rounded-lg" />
      {Array.from({ length: fields }).map((_, index) => (
        <Skeleton key={index} className={index === 0 ? "h-8 w-24 rounded-lg" : "h-8 w-8 rounded-lg"} />
      ))}
    </div>
  )
}

export function RequestsSkeleton({ toolbar = true }: { toolbar?: boolean }) {
  return (
    <div className="space-y-6">
      {toolbar ? <ToolbarSk fields={2} /> : null}
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: 8 }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 px-3 py-2.5">
            <Skeleton className="h-6 w-0.5 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={cn("h-3.5 max-w-48", WIDTHS[index % WIDTHS.length])} />
              <Skeleton className="h-2.5 w-1/2 max-w-56" />
            </div>
            <div className="hidden shrink-0 space-y-1 text-end sm:block">
              <Skeleton className="ml-auto h-3 w-14" />
              <Skeleton className="ml-auto h-2.5 w-10" />
            </div>
            <Skeleton className="h-5 w-12 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  )
}

export function AuditSkeleton({ toolbar = true }: { toolbar?: boolean }) {
  return (
    <div className="space-y-6">
      {toolbar ? <ToolbarSk fields={4} /> : null}
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: 8 }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 px-3 py-2.5">
            <div className="min-w-0 flex-1 space-y-1">
              <Skeleton className={cn("h-3.5 max-w-52", WIDTHS[(index + 1) % WIDTHS.length])} />
              <Skeleton className="h-2.5 w-28" />
            </div>
            <Skeleton className="h-5 w-16 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  )
}

export function ModelsSkeleton({ toolbar = true }: { toolbar?: boolean }) {
  return (
    <div className="space-y-4">
      {toolbar ? <ToolbarSk fields={2} /> : null}
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: 8 }).map((_, index) => (
          <div key={index} className="flex items-start gap-3 px-3 py-2.5">
            <Skeleton className="mt-0.5 size-4 shrink-0 rounded-sm" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={cn("h-3.5 max-w-44", WIDTHS[index % WIDTHS.length])} />
              <div className="flex flex-wrap gap-1.5">
                <Skeleton className="h-2.5 w-20" />
                <Skeleton className="h-2.5 w-12" />
                <Skeleton className="h-2.5 w-16" />
              </div>
            </div>
            <Skeleton className="mt-1 h-4 w-8 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  )
}

export function MemberRowsSkeleton() {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 px-3 py-2.5">
          <div className="min-w-0 flex-1 space-y-1">
            <Skeleton className={cn("h-3.5", WIDTHS[index % WIDTHS.length])} />
            <Skeleton className="h-2.5 w-40 max-w-full" />
          </div>
          <Skeleton className="h-7 w-24 shrink-0 rounded-lg" />
          <Skeleton className="size-7 shrink-0 rounded-md" />
          <Skeleton className="size-7 shrink-0 rounded-md" />
        </div>
      ))}
    </div>
  )
}

export function RoleRowsSkeleton() {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="space-y-2 px-3 py-3">
          <div className="flex items-center gap-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-12 rounded-full" />
            <Skeleton className="ms-auto h-7 w-14 rounded-md" />
          </div>
          <Skeleton className="h-2.5 w-1/2 max-w-56" />
          <Skeleton className="h-3 w-2/3 max-w-80" />
        </div>
      ))}
    </div>
  )
}

export function WebhooksSkeleton({ variant = "full" }: { variant?: "full" | "rows" }) {
  const endpoints = (
    <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1.5">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-2.5 w-56 max-w-full" />
          </div>
          <div className="flex gap-1.5">
            <Skeleton className="h-7 w-14 rounded-md" />
            <Skeleton className="size-7 rounded-md" />
            <Skeleton className="size-7 rounded-md" />
          </div>
        </div>
      ))}
    </div>
  )
  if (variant === "rows") return endpoints
  return (
    <div className="w-full space-y-8">
      <div className="space-y-4">
        <Skeleton className="h-5 w-24" />
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="space-y-2 rounded-xl border bg-card p-3">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-6 w-10" />
            </div>
          ))}
        </div>
      </div>
      <div className="space-y-4">
        <Skeleton className="h-5 w-24" />
        {endpoints}
      </div>
    </div>
  )
}

export function McpCardsSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 rounded-xl border bg-card px-3 py-3">
          <Skeleton className="size-10 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-3.5 max-w-40", WIDTHS[index % WIDTHS.length])} />
            <Skeleton className="h-2.5 w-1/2 max-w-64" />
          </div>
          <Skeleton className="h-5 w-16 shrink-0 rounded-full" />
          <Skeleton className="size-8 shrink-0 rounded-md" />
        </div>
      ))}
    </div>
  )
}

export function QuotaCardsSkeleton() {
  return (
    <div className="grid gap-4 @xl/main:grid-cols-2 @5xl/main:grid-cols-3">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="space-y-4 rounded-xl border bg-card p-4">
          <div className="flex items-center gap-2">
            <Skeleton className="size-7 shrink-0 rounded-md" />
            <div className="min-w-0 flex-1 space-y-1">
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-2.5 w-16" />
            </div>
            <Skeleton className="h-5 w-12 shrink-0 rounded-full" />
          </div>
          <div className="flex items-center gap-4">
            <Skeleton className="size-14 shrink-0 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-2 w-full rounded-full" />
              <Skeleton className="h-2.5 w-2/3" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 border-t pt-3">
            {Array.from({ length: 3 }).map((_, cell) => (
              <div key={cell} className="space-y-1.5">
                <Skeleton className="h-2.5 w-12" />
                <Skeleton className="h-3.5 w-10" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function SettingsSkeleton() {
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2">
        <div className="grid min-w-0 flex-1 grid-cols-3 gap-1 rounded-lg bg-muted p-1">
          {Array.from({ length: 6 }).map((_, index) => (
            <Skeleton key={index} className="h-8 rounded-md" />
          ))}
        </div>
        <Skeleton className="size-10 shrink-0 rounded-lg" />
      </div>
      <Skeleton className="h-5 w-24" />
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: 4 }).map((_, index) => (
          <div key={index} className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_16rem] sm:items-center sm:gap-4 sm:p-4">
            <div className="space-y-1.5">
              <Skeleton className="h-3.5 w-32" />
              <Skeleton className="h-2.5 w-24" />
            </div>
            <div className="flex items-center gap-1.5">
              <Skeleton className="h-8 min-w-0 flex-1 rounded-lg" />
              <Skeleton className="size-8 shrink-0 rounded-md" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export function ProviderAccountsSkeleton() {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: 2 }).map((_, index) => (
        <div key={index} className="flex items-start gap-3 px-3 py-2.5">
          <Skeleton className="size-7 shrink-0 rounded-md" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-3.5 max-w-40", WIDTHS[index % WIDTHS.length])} />
            <Skeleton className="h-2.5 w-48 max-w-full" />
            <Skeleton className="h-2.5 w-32" />
          </div>
          <div className="flex shrink-0 gap-1">
            <Skeleton className="size-7 rounded-md" />
            <Skeleton className="size-7 rounded-md" />
          </div>
        </div>
      ))}
    </div>
  )
}

export function ErrorsSkeleton() {
  return (
    <>
      <div className="overflow-hidden rounded-xl border bg-card p-4 sm:p-5">
        <div className="flex h-[240px] items-end gap-2 px-2 pt-6">
          {[42, 68, 36, 82, 54, 72, 48, 90, 60, 76, 44, 84].map((height, index) => (
            <Skeleton key={index} className="flex-1 rounded-t-sm" style={{ height: `${height}%` }} />
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="flex items-center gap-2">
              <Skeleton className="h-3 w-0.5 rounded-full" />
              <Skeleton className="h-3 w-14" />
              <Skeleton className="h-3 w-8" />
            </div>
          ))}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 5 }).map((_, index) => (
          <div key={index} className="flex items-stretch gap-3 rounded-xl border bg-card p-4">
            <Skeleton className="w-0.5 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <Skeleton className="h-6 w-12" />
                <Skeleton className="h-2.5 w-14" />
              </div>
              <Skeleton className="h-3.5 w-28 max-w-full" />
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-3 w-10" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

export function GatewayKeyCardsSkeleton() {
  return (
    <div className="space-y-3">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="rounded-xl border bg-card p-4">
          <div className="flex items-start gap-3">
            <Skeleton className="size-9 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-2.5 w-24" />
            </div>
            <div className="flex gap-1">
              <Skeleton className="size-7 rounded-md" />
              <Skeleton className="size-7 rounded-md" />
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 border-t pt-3 sm:grid-cols-4">
            {Array.from({ length: 4 }).map((_, cell) => (
              <div key={cell} className="space-y-1.5">
                <Skeleton className="h-2.5 w-12" />
                <Skeleton className="h-3 w-16" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function ProviderCardsSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn("grid gap-4 sm:grid-cols-2 lg:grid-cols-3", className)}>
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 rounded-xl border bg-card p-4">
          <Skeleton className="size-5 shrink-0 rounded-md" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-4 max-w-32", WIDTHS[index % WIDTHS.length])} />
            <Skeleton className="h-2.5 w-20" />
          </div>
          <Skeleton className="size-2 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  )
}

/** Provider rows on phones and cards on wider screens, matching the Providers page. */
export function ProvidersListSkeleton() {
  return (
    <div className="space-y-8">
      {[0, 1].map((section) => (
        <section key={section} className="space-y-3">
          <Skeleton className="h-5 w-24" />
          <div className="space-y-2 md:hidden">
            <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
              {Array.from({ length: section === 0 ? 4 : 3 }).map((_, index) => (
                <div key={index} className="flex items-center gap-3 px-3 py-2.5">
                  <Skeleton className="size-6 shrink-0 rounded-md" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Skeleton className={cn("h-3.5 max-w-32", WIDTHS[index % WIDTHS.length])} />
                    <Skeleton className="h-2.5 w-44 max-w-full" />
                  </div>
                  <Skeleton className="size-6 shrink-0 rounded-md" />
                  <Skeleton className="size-2 shrink-0 rounded-full" />
                </div>
              ))}
            </div>
          </div>
          <div className="hidden gap-4 md:grid md:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: section === 0 ? 4 : 3 }).map((_, index) => (
              <div key={index} className="flex items-center gap-3 rounded-xl border bg-card p-4">
                <Skeleton className="size-6 shrink-0 rounded-md" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className={cn("h-4 max-w-32", WIDTHS[index % WIDTHS.length])} />
                  <Skeleton className="h-2.5 w-28 max-w-full" />
                </div>
                <Skeleton className="size-2 shrink-0 rounded-full" />
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

/** Whole Providers page body: toolbar row then the two provider sections. */
export function ProvidersSkeleton() {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Skeleton className="h-9 min-w-0 flex-1 rounded-lg" />
        <Skeleton className="h-9 w-20 shrink-0 rounded-lg" />
      </div>
      <ProvidersListSkeleton />
    </div>
  )
}

/** Provider detail: header actions, accounts column and models card. */
export function ProviderDetailSkeleton() {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <Skeleton className="size-8 shrink-0 rounded-md" />
        <Skeleton className="size-8 shrink-0 rounded-lg" />
        <Skeleton className="h-4 w-20" />
        <div className="ms-auto flex items-center gap-2">
          <Skeleton className="h-9 w-24 rounded-lg" />
          <Skeleton className="h-9 w-28 rounded-lg" />
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="min-w-0 space-y-3">
          <Skeleton className="h-6 w-24" />
          <ProviderAccountsSkeleton />
        </section>
        <section className="min-w-0 space-y-3">
          <Skeleton className="h-6 w-36" />
          <div className="space-y-3 rounded-xl border bg-card p-4">
            <div className="flex items-center justify-between gap-3">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-5 w-24 rounded-full" />
            </div>
            <Skeleton className="h-16 w-full rounded-lg" />
          </div>
        </section>
      </div>
    </div>
  )
}

export function UsageRankSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 px-3 py-2.5">
          <Skeleton className="h-3 w-4 shrink-0" />
          <Skeleton className="size-6 shrink-0 rounded-md" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-3.5 max-w-40", WIDTHS[index % WIDTHS.length])} />
            <Skeleton className="h-2.5 w-20" />
          </div>
          <Skeleton className="h-4 w-12 shrink-0" />
        </div>
      ))}
    </div>
  )
}

export function RecentRequestsSkeleton() {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
      {Array.from({ length: 5 }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 px-3 py-2">
          <Skeleton className="h-5 w-12 shrink-0 rounded-full" />
          <Skeleton className={cn("h-3.5 min-w-0 flex-1", WIDTHS[index % WIDTHS.length])} />
          <Skeleton className="h-2.5 w-10 shrink-0" />
        </div>
      ))}
    </div>
  )
}

export function ArchiveSkeleton({ toolbar = true }: { toolbar?: boolean }) {
  return (
    <div className="space-y-4">
      {toolbar ? <ToolbarSk fields={2} /> : null}
      <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="flex items-center gap-3 px-3 py-2.5">
            <Skeleton className="size-5 shrink-0 rounded-md" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className={cn("h-3.5 max-w-52", WIDTHS[index % WIDTHS.length])} />
              <Skeleton className="h-2.5 w-32" />
            </div>
            <Skeleton className="h-7 w-14 shrink-0 rounded-md" />
          </div>
        ))}
      </div>
    </div>
  )
}

export function SpeedTestSkeleton() {
  return (
    <div className="w-full space-y-6">
      <div className="space-y-4 rounded-xl border bg-card p-4 sm:p-5">
        <Skeleton className="h-3.5 w-full max-w-md" />
        <Skeleton className="h-8 w-24 rounded-md" />
      </div>
    </div>
  )
}

export function PersonalizationSkeleton({
  variant,
}: {
  variant: "instructions" | "memory" | "answers" | "knowledge"
}) {
  if (variant === "instructions") {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between rounded-lg border p-3">
          <div className="space-y-1.5">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-2.5 w-56 max-w-full" />
          </div>
          <Skeleton className="h-6 w-10 rounded-full" />
        </div>
        <div className="space-y-3 rounded-xl border bg-card p-4">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-8 w-full max-w-md rounded-lg" />
          <Skeleton className="h-8 w-full max-w-md rounded-lg" />
        </div>
        <div className="grid gap-3 @md/section:grid-cols-2">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="space-y-2 rounded-xl border bg-card p-4">
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-2.5 w-full" />
            </div>
          ))}
        </div>
      </div>
    )
  }
  if (variant === "memory") {
    return (
      <div className="space-y-3">
        {Array.from({ length: 3 }).map((_, index) => (
          <div key={index} className="space-y-2 rounded-xl border bg-card p-4">
            <Skeleton className="h-3.5 w-full max-w-xl" />
            <Skeleton className="h-2.5 w-32" />
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className={variant === "knowledge" ? "grid gap-3 @md/section:grid-cols-2" : "space-y-3"}>
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="space-y-2 rounded-xl border bg-card p-4">
          <div className="flex items-center gap-2">
            <Skeleton className={cn("h-3.5", WIDTHS[index % WIDTHS.length])} />
            {variant === "knowledge" ? <Skeleton className="h-4 w-12 rounded-full" /> : null}
          </div>
          {variant === "answers" ? <Skeleton className="h-5 w-20 rounded-md" /> : null}
          <Skeleton className="h-2.5 w-full" />
          <Skeleton className="h-2.5 w-2/3" />
        </div>
      ))}
    </div>
  )
}
