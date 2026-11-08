import { useSyncExternalStore } from "react"
import type * as React from "react"
import { toast as sonner, type ExternalToast } from "sonner"

/**
 * Toasts plus a durable history of them.
 *
 * Every `toast.*` call in the app goes through this module rather than importing
 * `sonner` directly, because a toast is the only record of what just happened and
 * it is gone in a few seconds. Mistakes live in the consequences: an API key you
 * deleted, a webhook that failed, a sync that could not reach the price list.
 * Those are exactly the things you want to be able to re-read ten minutes later,
 * and before this there was nowhere to re-read them.
 *
 * The module is the source of truth (a tiny external store, not React state) so a
 * call from anywhere - a mutation callback, an event handler, code outside a
 * component - is recorded even when the panel is closed or the caller unmounted.
 * It is persisted to localStorage so a reload does not lose the trail.
 */
export type NotificationLevel = "success" | "error" | "warning" | "info"

export interface NotificationRecord {
  id: string
  level: NotificationLevel
  message: string
  at: number
  /** How many times this exact message repeated inside the dedupe window. */
  count: number
}

export interface NotificationHistory {
  items: NotificationRecord[]
  /** Everything newer than this counts as unread by the bell. */
  lastReadAt: number
}

const STORAGE_KEY = "waypoint-notifications"
const LIMIT = 100
/**
 * A retry that fails the same way, or a list of six saves, can fire the same text
 * repeatedly. Repeats inside this window fold into one row with a count instead
 * of burying everything else.
 */
const DEDUPE_MS = 3_000

const LEVELS: NotificationLevel[] = ["success", "error", "warning", "info"]

function emptyHistory(): NotificationHistory {
  return { items: [], lastReadAt: 0 }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isLevel(value: unknown): value is NotificationLevel {
  return typeof value === "string" && (LEVELS as string[]).includes(value)
}

/** Read the stored trail, ignoring anything that is not shaped like one. */
function readStorage(): NotificationHistory {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return emptyHistory()
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return emptyHistory()
    const items: NotificationRecord[] = []
    const rows = Array.isArray(parsed.items) ? parsed.items : []
    for (const row of rows) {
      if (!isRecord(row) || typeof row.message !== "string" || !isLevel(row.level)) continue
      items.push({
        id: typeof row.id === "string" ? row.id : String(items.length),
        level: row.level,
        message: row.message,
        at: typeof row.at === "number" ? row.at : 0,
        count: typeof row.count === "number" && row.count > 0 ? row.count : 1,
      })
    }
    return {
      items: items.slice(0, LIMIT),
      lastReadAt: typeof parsed.lastReadAt === "number" ? parsed.lastReadAt : 0,
    }
  } catch {
    // Corrupt JSON or a blocked storage API must not stop the app from rendering.
    return emptyHistory()
  }
}

let history: NotificationHistory = readStorage()
const listeners = new Set<() => void>()

function commit(next: NotificationHistory): void {
  history = next
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(history))
  } catch {
    // Private mode or a full quota: the in-memory trail still works.
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useNotificationHistory(): NotificationHistory {
  return useSyncExternalStore(subscribe, () => history)
}

export function pushNotification(level: NotificationLevel, message: string): void {
  const text = message.trim()
  if (text === "") return
  const now = Date.now()
  const [newest] = history.items
  if (newest && newest.level === level && newest.message === text && now - newest.at < DEDUPE_MS) {
    commit({
      ...history,
      items: [{ ...newest, at: now, count: newest.count + 1 }, ...history.items.slice(1)],
    })
    return
  }
  const record: NotificationRecord = {
    id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
    level,
    message: text,
    at: now,
    count: 1,
  }
  commit({ ...history, items: [record, ...history.items].slice(0, LIMIT) })
}

export function unreadCount(current: NotificationHistory): number {
  return current.items.filter((item) => item.at > current.lastReadAt).length
}

export function markAllRead(): void {
  const [newest] = history.items
  if (!newest || history.lastReadAt >= newest.at) return
  commit({ ...history, lastReadAt: Date.now() })
}

export function clearNotifications(): void {
  commit({ items: [], lastReadAt: Date.now() })
}

/*
 * Panel visibility lives here too, because two things far apart in the tree open
 * it: the bell in the header and the profile menu's Notifications item.
 */
let panelOpen = false
const panelListeners = new Set<() => void>()

export function setNotificationPanelOpen(open: boolean): void {
  if (panelOpen === open) return
  panelOpen = open
  // Opening the panel is reading: the badge clears as the list appears.
  if (open) markAllRead()
  for (const listener of panelListeners) listener()
}

export function useNotificationPanelOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      panelListeners.add(listener)
      return () => {
        panelListeners.delete(listener)
      }
    },
    () => panelOpen,
  )
}

/**
 * Flatten a toast message to text for the history.
 *
 * Messages in this app are strings, but sonner accepts arbitrary React nodes, and
 * recording "[object Object]" would be worse than recording nothing.
 */
interface ElementLike {
  props?: { children?: unknown }
}

function plainText(node: unknown): string {
  if (node == null || node === false || node === true) return ""
  if (typeof node === "string") return node
  if (typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(plainText).join("")
  if (typeof node === "object" && "props" in node) {
    // React elements arrive here as plain objects; `props.children` is the text.
    return plainText((node as ElementLike).props?.children)
  }
  return ""
}

function label(message: unknown): string {
  const text = plainText(message).trim()
  return text === "" ? "Notification" : text
}

type ToastFn = ((message: React.ReactNode, options?: ExternalToast) => string | number) & {
  success: (message: React.ReactNode, options?: ExternalToast) => string | number
  error: (message: React.ReactNode, options?: ExternalToast) => string | number
  warning: (message: React.ReactNode, options?: ExternalToast) => string | number
  info: (message: React.ReactNode, options?: ExternalToast) => string | number
  loading: (message: React.ReactNode, options?: ExternalToast) => string | number
  custom: typeof sonner.custom
  dismiss: typeof sonner.dismiss
}

/**
 * The app's `toast`, which shows the popup and records the history in one call.
 *
 * `loading` is deliberately NOT recorded: a spinner is a state, not an event, and
 * its terminal toast is recorded when the work settles.
 */
export const toast: ToastFn = Object.assign(
  (message: React.ReactNode, options?: ExternalToast) => {
    pushNotification("info", label(message))
    return sonner(message, options)
  },
  {
    success: (message: React.ReactNode, options?: ExternalToast) => {
      pushNotification("success", label(message))
      return sonner.success(message, options)
    },
    error: (message: React.ReactNode, options?: ExternalToast) => {
      pushNotification("error", label(message))
      return sonner.error(message, options)
    },
    warning: (message: React.ReactNode, options?: ExternalToast) => {
      pushNotification("warning", label(message))
      return sonner.warning(message, options)
    },
    info: (message: React.ReactNode, options?: ExternalToast) => {
      pushNotification("info", label(message))
      return sonner.info(message, options)
    },
    loading: (message: React.ReactNode, options?: ExternalToast) => sonner.loading(message, options),
    custom: sonner.custom,
    dismiss: sonner.dismiss,
  },
)
