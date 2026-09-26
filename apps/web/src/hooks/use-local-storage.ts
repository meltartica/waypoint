import { useCallback, useEffect, useState } from "react"

/**
 * State that survives a refresh, backed by `localStorage`.
 *
 * Why not a cookie (which the sidebar uses): these are UI preferences with no
 * server involvement, and `localStorage` is synchronous and unbounded by header
 * size. The sidebar keeps its cookie because that is the shadcn convention and
 * it must be readable before first paint.
 *
 * **Reads are defensive.** `localStorage` throws in a few real situations —
 * Safari private mode, a hardened browser, an origin with storage disabled — and
 * a throw inside a `useState` initializer would take down the whole page rather
 * than losing a preference. A malformed or outdated value is treated as absent
 * for the same reason: a stale shape must not crash a newer build.
 */
export function useLocalStorage<T>(
  key: string,
  initial: T,
): [T, (value: T | ((prev: T) => T)) => void] {
  const [stored, setStored] = useState<T>(() => {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw === null) return initial
      return JSON.parse(raw) as T
    } catch {
      // Unavailable or unparseable — fall back rather than fail.
      return initial
    }
  })

  const set = useCallback(
    (value: T | ((prev: T) => T)) => {
      setStored((prev) => {
        const next = typeof value === "function" ? (value as (p: T) => T)(prev) : value
        try {
          window.localStorage.setItem(key, JSON.stringify(next))
        } catch {
          // Quota or storage disabled: keep the in-memory value so the UI still
          // responds, and simply do not persist it.
        }
        return next
      })
    },
    [key],
  )

  // Keep other tabs of the same app in step. Without this, two open dashboards
  // disagree about a toggle until one is reloaded.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key || e.newValue === null) return
      try {
        setStored(JSON.parse(e.newValue) as T)
      } catch {
        // Ignore a malformed value written by an older build.
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [key])

  return [stored, set]
}

/**
 * A boolean persisted under its own key.
 *
 * Separate from `useLocalStorage` so the common case reads cleanly at the call
 * site — and so the storage key doubles as the setting's name, which makes it
 * obvious in devtools what a given entry controls.
 */
export function usePersistedFlag(key: string, initial = false) {
  return useLocalStorage<boolean>(key, initial)
}

/**
 * Read the sidebar's open/closed cookie.
 *
 * `components/ui/sidebar.tsx` has always WRITTEN `sidebar_state` on every
 * toggle, but nothing ever read it back — so the sidebar reset to its default on
 * every refresh, which reads as the setting not working at all. This is the
 * missing half.
 *
 * Synchronous by design: it is the `defaultOpen` initialiser, so it must resolve
 * before first paint or the sidebar visibly jumps.
 */
export function readSidebarCookie(fallback = true): boolean {
  if (typeof document === "undefined") return fallback
  const match = document.cookie.match(/(?:^|;\s*)sidebar_state=([^;]+)/)
  if (!match) return fallback
  // Only the literal "true" counts; anything else (including a truncated or
  // corrupted value) falls back rather than being truthy-coerced.
  return match[1] === "true"
}
