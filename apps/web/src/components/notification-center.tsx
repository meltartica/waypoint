import { useEffect } from "react"
import { BellIcon, CircleCheckIcon, InfoIcon, OctagonXIcon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  useClearNotifications,
  useMarkNotificationsRead,
  useNotifications,
} from "@/hooks/useApi"
import { setNotificationPanelOpen, useNotificationPanelOpen, type NotificationLevel } from "@/lib/notify"

const LEVEL_ICONS: Record<NotificationLevel, typeof CircleCheckIcon> = {
  success: CircleCheckIcon,
  error: OctagonXIcon,
  warning: TriangleAlertIcon,
  info: InfoIcon,
}

const LEVEL_CLASSES: Record<NotificationLevel, string> = {
  success: "text-emerald-500",
  error: "text-destructive",
  warning: "text-amber-500",
  info: "text-muted-foreground",
}

/**
 * "just now" up to a week, then a date. History is read in the minutes after an action,
 * where an exact timestamp is noise, but a notification from last month needs the date.
 */
function whenLabel(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 45) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

interface Row {
  id: string
  level: NotificationLevel
  message: string
  count: number
  at: number
}

function NotificationRow({ item }: { item: Row }) {
  const Icon = LEVEL_ICONS[item.level]
  return (
    <li className="flex gap-2.5 px-3 py-2.5">
      <Icon className={`mt-0.5 size-3.5 shrink-0 ${LEVEL_CLASSES[item.level]}`} />
      <div className="min-w-0 flex-1">
        <p className="text-xs break-words">{item.message}</p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {whenLabel(item.at)}
          {item.count > 1 ? ` · ${item.count} times` : ""}
        </p>
      </div>
    </li>
  )
}

/**
 * The bell in the header, and the panel behind it.
 *
 * The list is `GET /notifications`, so it follows the account rather than the browser: the
 * same failures are there on the phone. Opening the panel marks everything read, because a
 * badge is an invitation to look and a list nobody scrolls twice keeps nothing else.
 */
export function NotificationBell() {
  const open = useNotificationPanelOpen()
  const list = useNotifications()
  const markRead = useMarkNotificationsRead()
  const clear = useClearNotifications()
  const items = list.data?.items ?? []
  const unread = list.data?.unread ?? 0

  // Marking read on open, once per open, and only when there is something to mark: an
  // unconditional POST on every open would be a write per click.
  useEffect(() => {
    if (open && unread > 0 && !markRead.isPending) markRead.mutate()
  }, [open, unread, markRead])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setNotificationPanelOpen(next)
        if (next) void list.refetch()
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="relative"
            aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
          />
        }
      >
        <BellIcon className="size-4" />
        {unread > 0 ? (
          <span className="absolute -end-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-4 font-medium text-primary-foreground tabular-nums">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-0 p-0">
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <PopoverTitle className="text-sm">Notifications</PopoverTitle>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => clear.mutate()}
            disabled={items.length === 0 || clear.isPending}
          >
            Clear
          </Button>
        </div>
        <Separator />
        {items.length === 0 ? (
          <Empty className="w-full border-0 px-4 py-6">
            <EmptyHeader>
              <EmptyTitle>Nothing yet.</EmptyTitle>
              <EmptyDescription>Notifications from this account appear here.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ScrollArea viewportClassName="max-h-80">
            <ul className="divide-y divide-border">
              {items.map((item) => (
                <NotificationRow key={item.id} item={item} />
              ))}
            </ul>
          </ScrollArea>
        )}
      </PopoverContent>
    </Popover>
  )
}
