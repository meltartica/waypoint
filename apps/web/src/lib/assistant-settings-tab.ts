import { useSyncExternalStore } from "react"

/**
 * Which tab the assistant panel opens on, in Chat and in the console.
 *
 * The Chat dialog shows five tabs (the four below plus Skills); the console page
 * shows the four. Chat also has per-surface shortcut rows, so a row has to be
 * able to name a tab the OTHER surface does not have: "Skills" is a tab of the
 * panel and not of the page, and typing the union lets both call sites share one
 * store instead of one of them lying about what it can ask for.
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
export type AssistantSettingsTab =
  | "instructions"
  | "memory"
  | "quick-answers"
  | "knowledge"
  | "skills"
  | "tasks"

const TABS: readonly AssistantSettingsTab[] = [
  "instructions",
  "memory",
  "quick-answers",
  "knowledge",
  "skills",
  "tasks",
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
