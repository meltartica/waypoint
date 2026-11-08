import { BellIcon, CircleCheckIcon, InfoIcon, OctagonXIcon, TriangleAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  clearNotifications,
  setNotificationPanelOpen,
  unreadCount,
  useNotificationHistory,
  useNotificationPanelOpen,
  type NotificationLevel,
  type NotificationRecord,
} from "@/lib/notify"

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
 * "just now" up to a week, then a date. History is read in the minutes after an
 * action, where an exact timestamp is noise, but a notification from last month
 * needs the date.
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

function NotificationRow({ item }: { item: NotificationRecord }) {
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
 * Everything the app has told you through a toast lands here, newest first, so a
 * message that vanished after eight seconds can still be re-read. The badge is the
 * count newer than the last time the panel was opened; opening it marks them read,
 * which is what "seen" means for a list nobody scrolls twice.
 */
export function NotificationBell() {
  const history = useNotificationHistory()
  const open = useNotificationPanelOpen()
  const unread = unreadCount(history)

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setNotificationPanelOpen(next)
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
            onClick={clearNotifications}
            disabled={history.items.length === 0}
          >
            Clear
          </Button>
        </div>
        <Separator />
        {history.items.length === 0 ? (
          <p className="px-4 py-8 text-center text-xs text-muted-foreground">
            Nothing yet. Anything the gateway or your own actions reported appears
            here after it disappears from the corner.
          </p>
        ) : (
          <ScrollArea viewportClassName="max-h-80">
            <ul className="divide-y divide-border">
              {history.items.map((item) => (
                <NotificationRow key={item.id} item={item} />
              ))}
            </ul>
          </ScrollArea>
        )}
      </PopoverContent>
    </Popover>
  )
}
