import { useSyncExternalStore } from "react"
import type * as React from "react"
import { toast as sonner, type ExternalToast } from "sonner"

import api from "@/lib/api"
import { queryClient } from "@/lib/query-client"
import { store } from "@/store"

/**
 * Toasts, and the durable record of them.
 *
 * Every `toast.*` call in the app goes through this module rather than importing `sonner`
 * directly, because a toast is the only trace of what just happened and it is gone in a
 * few seconds. The ones that matter - a key you revoked, a webhook that failed, a sync that
 * could not reach the price list - are exactly what you want to re-read ten minutes later.
 *
 * The record lives on the **server**, one row per person (`/notifications`), so the bell
 * shows the same list on the phone as on the laptop. It used to be `localStorage`, which
 * made "the sync failed" a fact about one browser profile. Two consequences worth naming:
 *
 * - **A signed-out action is not a notification.** A failed sign-in on the login page used
 *   to be filed in the bell, where it means nothing: nobody is signed in, so there is no
 *   bell to file it in, and a wrong password is not an event about an account. `push` below
 *   is the one gate for that, and it asks the store rather than guessing.
 * - **The toast still shows regardless.** A failure has to be visible immediately even when
 *   the network is the thing that failed; only the *history* needs a server.
 */
export type NotificationLevel = "success" | "error" | "warning" | "info"

export interface NotificationRecord {
  id: string
  level: NotificationLevel
  message: string
  /** When it happened, in milliseconds. */
  at: number
  /** How many times this exact message repeated inside the fold window. */
  count: number
  read: boolean
}

export interface NotificationList {
  items: NotificationRecord[]
  unread: number
}

export const NOTIFICATIONS_KEY = ["notifications"] as const

/*
 * The list used to live under this key. It is dropped once, on load, so a browser that
 * remembers the old bell cannot be mistaken for the source of truth: the panel reads
 * `/notifications`, and an orphaned local list would be exactly the kind of stale copy
 * that makes a later reader think the feature is still browser-local.
 */
if (typeof window !== "undefined") {
  try {
    window.localStorage.removeItem("waypoint-notifications")
  } catch {
    // A blocked storage API changes nothing: there is no list to migrate.
  }
}

/**
 * File one notification for the signed-in person.
 *
 * Fire and forget: the caller is a toast that has already been painted, and a history write
 * that failed must not turn a successful action into an error dialog. The bell refetches
 * because the query is invalidated, not because the write is awaited.
 */
export function pushNotification(level: NotificationLevel, message: string): void {
  const text = message.trim()
  if (text === "") return
  if (!store.getState().auth.accessToken) return
  api
    .post("/notifications", { level, message: text, source: "web" })
    .then(() => queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }))
    .catch(() => {
      // A bell that could not be written is not worth a second toast about it.
    })
}

/*
 * Panel visibility lives here rather than in the bell, because two places far apart open
 * it: the bell in the header and the profile menu's Notifications item.
 */
let panelOpen = false
const panelListeners = new Set<() => void>()

export function setNotificationPanelOpen(open: boolean): void {
  if (panelOpen === open) return
  panelOpen = open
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
 * Flatten a toast message to text.
 *
 * Messages in this app are strings, but sonner accepts arbitrary React nodes, and recording
 * "[object Object]" would be worse than recording nothing.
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
 * The app's `toast`: shows the popup and files the history in one call.
 *
 * `loading` is deliberately NOT recorded: a spinner is a state, not an event, and its
 * terminal toast is recorded when the work settles.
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
