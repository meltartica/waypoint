import * as React from "react"
import { useState } from "react"
import {
  Check,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import {
  useConversations,
  useDeleteConversation,
  useUpdateConversation,
  type ConversationSummary,
} from "@/hooks/useConversations"

/**
 * Bucket a conversation by how long ago it was last used.
 *
 * "Today" is decided by CALENDAR DAY, not by "within 24 hours": a conversation
 * from 11pm last night reads as yesterday to a person even though it is only a
 * few hours old, and a rolling window would put it under Today.
 *
 * The boundaries are computed once per render from a single `now`, so a list
 * spanning midnight cannot show two different ideas of "today".
 */
export function groupConversations(items: ConversationSummary[]): { label: string; items: ConversationSummary[] }[] {
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const startOfYesterday = new Date(startOfToday)
  startOfYesterday.setDate(startOfYesterday.getDate() - 1)
  const startOfWeek = new Date(startOfToday)
  startOfWeek.setDate(startOfWeek.getDate() - 7)
  const startOfMonth = new Date(startOfToday)
  startOfMonth.setDate(startOfMonth.getDate() - 30)

  const buckets: { label: string; match: (d: Date) => boolean }[] = [
    { label: "Today", match: (d) => d >= startOfToday },
    { label: "Yesterday", match: (d) => d >= startOfYesterday && d < startOfToday },
    { label: "Previous 7 days", match: (d) => d >= startOfWeek && d < startOfYesterday },
    { label: "Previous 30 days", match: (d) => d >= startOfMonth && d < startOfWeek },
    { label: "Older", match: () => true },
  ]

  /*
   * Pinned items are lifted into their own group at the top.
   *
   * They are removed from the date groups rather than duplicated: seeing the same
   * conversation twice in one list reads as a bug, and the pin is a statement
   * about where it belongs.
   */
  const pinned = items.filter((c) => c.pinned)
  const rest = items.filter((c) => !c.pinned)

  const groups: { label: string; items: ConversationSummary[] }[] = []
  if (pinned.length) groups.push({ label: "Pinned", items: pinned })

  /*
   * Each conversation goes into exactly ONE bucket.
   *
   * `claimed` tracks what earlier buckets took, and "Older" receives only the
   * remainder. It must not be `match: () => true` over the whole list: "Older" is
   * last, so it would re-match every conversation the earlier buckets already
   * placed and render each one twice — which is exactly what it did. The `pinned`
   * split above avoids the same mistake for a different reason, and having the
   * guard in one place rather than two is why this now happens here.
   */
  const claimed = new Set<string>()

  for (const bucket of buckets) {
    const matched = rest.filter(
      (c) => !claimed.has(c.id) && bucket.match(new Date(c.updatedAt)),
    )
    if (matched.length) {
      matched.forEach((c) => claimed.add(c.id))
      groups.push({ label: bucket.label, items: matched })
    }
  }
  return groups
}

/** One row: click to open, with rename / pin / delete behind a menu. */
function ConversationRow({
  conversation,
  active,
  onSelect,
  onRename,
  onTogglePin,
  onDelete,
}: {
  conversation: ConversationSummary
  active: boolean
  onSelect: () => void
  onRename: (title: string) => void
  onTogglePin: () => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)

  if (editing !== null) {
    return (
      <div className="flex items-center gap-1 px-1">
        <Input
          autoFocus
          defaultValue={editing}
          className="h-7 text-xs"
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              const v = (e.target as HTMLInputElement).value.trim()
              if (v) onRename(v)
              setEditing(null)
            }
            if (e.key === "Escape") setEditing(null)
          }}
          // Blur commits rather than cancels: clicking away after typing a name
          // is a normal way to finish, and discarding it would feel like a loss.
          onBlur={(e) => {
            const v = e.target.value.trim()
            if (v && v !== editing) onRename(v)
            setEditing(null)
          }}
        />
        <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setEditing(null)}>
          <Check className="size-3.5" />
        </Button>
      </div>
    )
  }

  return (
    <>
      <div
        className={cn(
          "group/row flex items-center gap-1 rounded-md px-2 py-1.5 text-sm transition-colors",
          active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
        )}
      >
        <button
          type="button"
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-2 text-start"
          title={conversation.title}
        >
          {conversation.pinned ? (
            <Pin className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{conversation.title}</span>
        </button>
        {/*
          The menu stays visible while open. Hiding it on hover alone would make
          it unreachable by keyboard, and the row's own focus state keeps it up.
        */}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                size="sm"
                variant="ghost"
                className={cn(
                  "h-6 w-6 shrink-0 p-0",
                  menuOpen || active ? "opacity-100" : "opacity-0 group-hover/row:opacity-100 focus:opacity-100",
                )}
              />
            }
          >
            <MoreHorizontal className="size-3.5" />
            <span className="sr-only">Conversation options</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => setEditing(conversation.title)}>
              <Pencil className="me-2 size-3.5" />
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onTogglePin}>
              {conversation.pinned ? (
                <>
                  <PinOff className="me-2 size-3.5" />
                  Unpin
                </>
              ) : (
                <>
                  <Pin className="me-2 size-3.5" />
                  Pin
                </>
              )}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onClick={() => setConfirmOpen(true)}>
              <Trash2 className="me-2 size-3.5" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/*
        Deleting is confirmed because it takes the whole transcript with it and
        there is no undo — the conversation and all of its messages are removed.
        Uses the shared `Dialog` primitive; this repo has no `alert-dialog`.
      */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete this conversation?</DialogTitle>
            <DialogDescription>
              “{conversation.title}” and its {conversation.messageCount} message
              {conversation.messageCount === 1 ? "" : "s"} will be permanently removed. This cannot be
              undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            {/* `variant="destructive"` — the confirm button should look like what
                it does, so it is not confused with the safe action beside it. */}
            <Button
              variant="destructive"
              onClick={() => {
                onDelete()
                setConfirmOpen(false)
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/**
 * Conversation history for the chat page.
 *
 * Grouped by recency with pinned conversations on top, so the list stays
 * navigable as it grows instead of becoming one flat column of titles.
 */
export function ChatHistory({
  activeId,
  onSelect,
  onNew,
  className,
}: {
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  className?: string
}) {
  const { data: conversations, isLoading, isError } = useConversations()
  const update = useUpdateConversation()
  const remove = useDeleteConversation()

  const groups = React.useMemo(() => groupConversations(conversations ?? []), [conversations])

  return (
    <div className={cn("flex h-full min-h-0 flex-col", className)}>
      <div className="flex items-center justify-between px-2 pb-2">
        <span className="text-xs font-medium text-muted-foreground">History</span>
        <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" onClick={onNew}>
          <Plus className="size-3.5" />
          New
        </Button>
      </div>

      {/*
        One scroller for the whole list, with sticky group headers. A scroller per
        group would give each its own scrollbar and break the single continuous
        reading order.
      */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="space-y-2 px-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="px-2 text-xs text-muted-foreground">Could not load history.</p>
        ) : groups.length === 0 ? (
          <p className="px-2 text-xs text-muted-foreground">
            No conversations yet. Your chats will appear here.
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.label} className="mb-2">
              <div className="sticky top-0 z-10 bg-background/95 px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground backdrop-blur">
                {group.label}
              </div>
              <div className="space-y-0.5 px-1">
                {group.items.map((c) => (
                  <ConversationRow
                    key={c.id}
                    conversation={c}
                    active={c.id === activeId}
                    onSelect={() => onSelect(c.id)}
                    onRename={(title) => update.mutate({ id: c.id, title })}
                    onTogglePin={() => update.mutate({ id: c.id, pinned: !c.pinned })}
                    onDelete={() => remove.mutate(c.id)}
                  />
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
