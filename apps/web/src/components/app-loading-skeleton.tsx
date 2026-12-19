/**
 * Shell loading skeletons for the console and chat documents.
 *
 * The outer chrome mirrors the real shell, and the console body chooses a
 * page-specific skeleton from the route rather than one generic card stack.
 */
import { Skeleton } from "@/components/ui/skeleton"
import { ChatShellSkeleton } from "@/components/chat-skeletons"
import { ChartSkeleton } from "@/components/loading-skeletons"
import {
  ArchiveSkeleton,
  AuditSkeleton,
  ErrorsSkeleton,
  GatewayKeyCardsSkeleton,
  McpCardsSkeleton,
  MemberRowsSkeleton,
  ModelsSkeleton,
  PersonalizationSkeleton,
  ProviderAccountsSkeleton,
  ProviderCardsSkeleton,
  QuotaCardsSkeleton,
  RecentRequestsSkeleton,
  RequestsSkeleton,
  SettingsSkeleton,
  SpeedTestSkeleton,
  UsageRankSkeleton,
  WebhooksSkeleton,
} from "@/components/page-skeletons"

function ConsoleSidebarSkeleton() {
  return (
    <aside className="hidden w-64 shrink-0 flex-col gap-3 border-e p-3 md:flex">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <Skeleton className="size-8 rounded-lg" />
        <Skeleton className="h-4 w-28" />
      </div>
      <div className="mt-2 space-y-2">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="flex items-center gap-2 px-2 py-1.5">
            <Skeleton className="size-4 shrink-0 rounded-sm" />
            <Skeleton className="h-4 w-32" />
          </div>
        ))}
      </div>
      <div className="mt-auto flex items-center gap-2 rounded-md p-2">
        <Skeleton className="size-8 shrink-0 rounded-full" />
        <div className="grid flex-1 gap-1.5">
          <Skeleton className="h-3 w-24 rounded-sm" />
          <Skeleton className="h-2.5 w-32 rounded-sm" />
        </div>
      </div>
    </aside>
  )
}

function DashboardLoadingSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24 w-full rounded-xl" />
        ))}
      </div>
      <div className="grid gap-6 @4xl/main:grid-cols-2">
        <div className="space-y-4">
          <Skeleton className="h-5 w-32" />
          <div className="rounded-xl border bg-card p-4">
            <ChartSkeleton />
          </div>
        </div>
        <div className="space-y-4">
          <Skeleton className="h-5 w-24" />
          <UsageRankSkeleton rows={4} />
        </div>
        <div className="space-y-4">
          <Skeleton className="h-5 w-24" />
          <UsageRankSkeleton rows={4} />
        </div>
        <div className="space-y-4">
          <Skeleton className="h-5 w-24" />
          <RecentRequestsSkeleton />
        </div>
      </div>
    </div>
  )
}

function ConsoleBodySkeleton({ path }: { path: string }) {
  if (path === "/") return <DashboardLoadingSkeleton />
  if (path === "/requests") return <RequestsSkeleton />
  if (path === "/errors") return <ErrorsSkeleton />
  if (path === "/speed-test") return <SpeedTestSkeleton />
  if (path === "/audit") return <AuditSkeleton />
  if (path === "/models") return <ModelsSkeleton />
  if (path === "/archive") return <ArchiveSkeleton />
  if (path === "/webhooks") return <WebhooksSkeleton />
  if (path === "/mcp") return <div className="space-y-4"><Skeleton className="h-8 w-40" /><McpCardsSkeleton /></div>
  if (path === "/quota") return <div className="space-y-4"><Skeleton className="h-7 w-24" /><QuotaCardsSkeleton /></div>
  if (path === "/settings") return <SettingsSkeleton />
  if (path === "/settings/keys") {
    return (
      <div className="space-y-4">
        <Skeleton className="h-7 w-28" />
        <GatewayKeyCardsSkeleton />
      </div>
    )
  }
  if (path === "/providers") {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-full max-w-md rounded-lg" />
        <ProviderCardsSkeleton />
      </div>
    )
  }
  if (path.startsWith("/providers/")) {
    return (
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4 rounded-xl border bg-card p-4">
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
        <div className="space-y-4">
          <Skeleton className="h-5 w-24" />
          <ProviderAccountsSkeleton />
        </div>
      </div>
    )
  }
  if (path === "/users" || path === "/personalization") {
    const tabs = (
      <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-8 rounded-md" />
        ))}
      </div>
    )
    return (
      <div className="space-y-4">
        {tabs}
        {path === "/users" ? (
          <div className="space-y-5">
            <MemberRowsSkeleton />
          </div>
        ) : (
          <PersonalizationSkeleton variant="instructions" />
        )}
      </div>
    )
  }
  if (path === "/account") {
    return (
      <div className="space-y-8">
        {[0, 1, 2].map((i) => (
          <div key={i} className="space-y-4">
            <Skeleton className="h-5 w-28" />
            <div className="space-y-3 rounded-xl border bg-card p-4">
              <Skeleton className="h-8 w-full max-w-72" />
              <Skeleton className="h-2.5 w-48 max-w-full" />
            </div>
          </div>
        ))}
      </div>
    )
  }
  return <DashboardLoadingSkeleton />
}

function ChatLoadingSkeleton() {
  return <ChatShellSkeleton />
}

export function AppLoadingSkeleton({ path, chat }: { path: string; chat: boolean }) {
  if (chat) return <ChatLoadingSkeleton />
  return (
    <div
      className="flex min-h-svh w-full bg-background"
      aria-busy="true"
      aria-label="Loading application"
    >
      <ConsoleSidebarSkeleton />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4 lg:px-6">
          <Skeleton className="size-10 rounded-md md:hidden" />
          <Skeleton className="h-5 w-36" />
          <div className="ms-auto flex items-center gap-2">
            <Skeleton className="size-8 rounded-full" />
          </div>
        </header>
        <main className="@container/main flex-1 p-4 lg:p-6">
          <ConsoleBodySkeleton path={path} />
        </main>
      </div>
    </div>
  )
}
