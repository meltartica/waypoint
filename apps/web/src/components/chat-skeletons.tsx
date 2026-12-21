/**
 * Chat-specific loading skeletons.
 *
 * Mirror the real chat surfaces so the lazy document and its first data fetch
 * do not jump: the sidebar shows its section headers and two-line conversation
 * rows, and the page shows the centered empty state plus its composer.
 */
import { Skeleton } from "@/components/ui/skeleton"

function HistoryHeaderSkeleton({ action = false }: { action?: boolean }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 px-3">
      <Skeleton className="size-3 shrink-0 rounded-sm" />
      <Skeleton className="h-3.5 w-16" />
      <Skeleton className="h-2.5 w-3 rounded-sm" />
      {action ? <Skeleton className="ms-auto size-5 rounded-md" /> : null}
    </div>
  )
}

export function ChatHistorySkeleton() {
  return (
    <div className="px-1" aria-label="Loading chats">
      <HistoryHeaderSkeleton action />
      {[0, 1].map((index) => (
        <div key={index} className="flex items-center gap-2 px-3 py-1.5">
          <Skeleton className="size-3.5 shrink-0 rounded-sm" />
          <Skeleton className="h-3 w-24 max-w-[50%]" />
          <Skeleton className="ms-auto h-2.5 w-4" />
        </div>
      ))}
      <HistoryHeaderSkeleton action />
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <div key={index} className="flex flex-col gap-1.5 rounded-md px-3 py-1.5">
          <Skeleton
            className={
              index % 2 === 0 ? "h-3.5 w-4/5 max-w-48" : "h-3.5 w-3/5 max-w-36"
            }
          />
          <Skeleton className="h-2.5 w-20" />
        </div>
      ))}
    </div>
  )
}

export function ChatPageSkeleton() {
  return (
    <div className="flex h-full min-h-0 flex-col" aria-label="Loading chat">
      <div className="flex flex-1 flex-col items-center justify-center gap-1 text-muted-foreground">
        <Skeleton className="mb-3 size-16 rounded-2xl" />
        <Skeleton className="h-6 w-28" />
        <Skeleton className="h-4 w-64 max-w-[80%]" />
      </div>
      <div className="shrink-0 pt-3">
        <div className="rounded-lg border border-input bg-input/30 p-3 dark:bg-input/30">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="mt-2 h-4 w-1/2" />
          <div className="mt-4 flex items-center gap-2">
            <Skeleton className="size-8 rounded-full" />
            <Skeleton className="h-8 w-44 max-w-[45%] rounded-full" />
            <Skeleton className="ms-auto size-8 rounded-full" />
          </div>
        </div>
      </div>
    </div>
  )
}

/** Body-only fallback for a chat page chunk, rendered inside Layout without a second shell. */
export function ChatRouteSkeleton() {
  return (
    <div className="space-y-4" aria-label="Loading page">
      <Skeleton className="h-6 w-32" />
      <div className="space-y-3 rounded-xl border bg-card p-4">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-24 w-full rounded-lg" />
      </div>
      <div className="space-y-3 rounded-xl border bg-card p-4">
        <Skeleton className="h-4 w-1/4" />
        <Skeleton className="h-12 w-full rounded-lg" />
      </div>
    </div>
  )
}

export function ChatShellSkeleton() {
  return (
    <div className="flex min-h-svh w-full bg-sidebar" aria-busy="true" aria-label="Loading chat">
      <aside className="hidden w-72 shrink-0 p-2 md:flex">
        <div className="flex min-h-0 w-full flex-1 flex-col gap-2">
          <div className="flex items-center gap-2 p-2">
            <Skeleton className="size-8 rounded-lg" />
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-4 w-10 rounded-full" />
            <Skeleton className="ms-auto size-8 rounded-md" />
          </div>
          <div className="min-h-0 flex-1">
            <ChatHistorySkeleton />
          </div>
          <div className="flex h-8 items-center gap-2 px-3">
            <Skeleton className="size-4 rounded-sm" />
            <Skeleton className="h-3 w-28" />
          </div>
          <div className="flex items-center gap-2 p-2">
            <Skeleton className="size-8 shrink-0 rounded-full" />
            <div className="grid flex-1 gap-1.5">
              <Skeleton className="h-3 w-24 rounded-sm" />
              <Skeleton className="h-2.5 w-32 rounded-sm" />
            </div>
          </div>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col bg-background md:m-2 md:ms-0 md:rounded-xl md:shadow-sm">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 lg:px-6">
          <Skeleton className="size-8 shrink-0 rounded-md" />
          <Skeleton className="h-4 w-px" />
          <Skeleton className="h-5 w-10" />
          <div className="ms-auto flex items-center gap-2">
            <Skeleton className="h-8 w-24 rounded-md" />
            <Skeleton className="size-8 rounded-full" />
          </div>
        </header>
        <main className="flex min-h-0 flex-1 flex-col px-2 pb-2 pt-3 lg:px-6 lg:pb-4 lg:pt-4">
          <ChatPageSkeleton />
        </main>
      </div>
    </div>
  )
}
