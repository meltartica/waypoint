import { useEffect, useMemo } from "react"
import { usePlugin } from "@/hooks/usePlugins"
import { useSettings } from "@/hooks/useSettings"

const VARS: Record<string, string> = {
  background: "--background",
  foreground: "--foreground",
  card: "--card",
  cardForeground: "--card-foreground",
  popover: "--popover",
  popoverForeground: "--popover-foreground",
  primary: "--primary",
  primaryForeground: "--primary-foreground",
  secondary: "--secondary",
  secondaryForeground: "--secondary-foreground",
  muted: "--muted",
  mutedForeground: "--muted-foreground",
  accent: "--accent",
  accentForeground: "--accent-foreground",
  border: "--border",
  input: "--input",
  ring: "--ring",
  sidebar: "--sidebar",
  sidebarForeground: "--sidebar-foreground",
  sidebarPrimary: "--sidebar-primary",
  sidebarPrimaryForeground: "--sidebar-primary-foreground",
  sidebarAccent: "--sidebar-accent",
  sidebarAccentForeground: "--sidebar-accent-foreground",
  sidebarBorder: "--sidebar-border",
  sidebarRing: "--sidebar-ring",
  radius: "--radius",
}

/** Apply (or clear) a plugin's tokens on the document root. */
export function applyPluginTheme(tokens?: Record<string, string> | null) {
  const root = document.documentElement
  for (const cssVar of Object.values(VARS)) root.style.removeProperty(cssVar)
  if (!tokens) return
  for (const [key, value] of Object.entries(tokens)) {
    const cssVar = VARS[key]
    if (cssVar && typeof value === "string") root.style.setProperty(cssVar, value)
  }
}

/** Mounted in both shells; the stored theme is per person, so it follows them between origins. */
export function PluginTheme() {
  const { data } = useSettings()
  const stored = (data as
    | { pluginTheme?: { pluginId?: string; tokens?: Record<string, string> } }
    | undefined)?.pluginTheme
  const plugin = usePlugin(stored?.pluginId ?? null)
  // The built-in definition wins, so a theme applied before a token was added
  // (the sidebar family) is complete on the next load without a re-apply.
  const tokens = useMemo(
    () => ({ ...(stored?.tokens ?? {}), ...(plugin.data?.manifest.theme ?? {}) }),
    [stored?.tokens, plugin.data],
  )
  useEffect(() => {
    applyPluginTheme(tokens)
  }, [tokens])
  return null
}
