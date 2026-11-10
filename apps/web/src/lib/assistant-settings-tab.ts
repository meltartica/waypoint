import { useSyncExternalStore } from "react"

/**
 * Which tab the assistant panel opens on, in Chat and in the console.
 *
 * Four tabs, and only four: Scheduled tasks and Skills are their own pages
 * (`/chat/tasks`, `/chat/skills`) now, so neither surface has a tab for them and
 * a caller cannot ask for one.
 *
 * A plain `useState` inside `Personalization` cannot be reached from another
 * route, so the choice lives here: a tiny external store, read with
 * `useSyncExternalStore` so the page re-renders when Chat sets it and nothing
 * else has to be threaded through the router.
 *
 * It is NOT persisted. Reopening either surface from the sidebar should land on
 * Instructions, which is the tab that explains what it is; only an explicit
 * hand-off moves it.
 */
export type AssistantSettingsTab = "instructions" | "memory" | "quick-answers" | "knowledge"

const TABS: readonly AssistantSettingsTab[] = [
  "instructions",
  "memory",
  "quick-answers",
  "knowledge",
]

let current: AssistantSettingsTab = "instructions"
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Open Personalization on a specific tab. Unknown values fall back to the first. */
export function openAssistantSettingsTab(tab: string) {
  const next = (TABS as readonly string[]).includes(tab)
    ? (tab as AssistantSettingsTab)
    : "instructions"
  if (next === current) return
  current = next
  for (const listener of listeners) listener()
}

export function useAssistantSettingsTab(): [AssistantSettingsTab, (tab: string) => void] {
  const tab = useSyncExternalStore(
    subscribe,
    () => current,
    () => "instructions" as AssistantSettingsTab,
  )
  return [tab, openAssistantSettingsTab]
}
