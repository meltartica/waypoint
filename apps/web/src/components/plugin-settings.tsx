import { useMemo } from "react"
import { useSettings, useUpdateSettings } from "@/hooks/useSettings"
import type { PluginSetting } from "@/hooks/usePlugins"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"

/** Values are stored under `pluginSettings[pluginId]`, beside the other per-person preferences. */
export function usePluginSettingValues(pluginId: string, fields: PluginSetting[]) {
  const query = useSettings()
  const update = useUpdateSettings()
  const data = (query.data ?? {}) as Record<string, unknown>
  const stored = ((data.pluginSettings ?? {}) as Record<string, Record<string, unknown>>)[pluginId] ?? {}

  const values = useMemo(
    () =>
      Object.fromEntries(
        fields.map((field) => [field.key, stored[field.key] ?? field.default ?? (field.type === "toggle" ? false : "")]),
      ),
    [fields, stored],
  )

  const setValue = (key: string, value: string | boolean) => {
    const all = (data.pluginSettings ?? {}) as Record<string, Record<string, unknown>>
    update.mutate({
      pluginSettings: { ...all, [pluginId]: { ...(all[pluginId] ?? {}), [key]: value } },
    })
  }

  return { values, setValue, saving: update.isPending }
}

/** Fill `{{key}}` in a plugin page from its stored settings. Plain text, never evaluated. */
export function interpolatePluginPage(body: string, values: Record<string, unknown>) {
  return body.replace(/\{\{\s*([a-z0-9-]+)\s*\}\}/g, (_match, key: string) => String(values[key] ?? ""))
}

export function PluginSettingsFields({
  fields,
  values,
  onChange,
}: {
  fields: PluginSetting[]
  values: Record<string, unknown>
  onChange: (key: string, value: string | boolean) => void
}) {
  return (
    <div className="divide-y divide-border/60 rounded-xl border border-border/60">
      {fields.map((field) => (
        <div key={field.key} className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">{field.label}</p>
            {field.description ? (
              <p className="text-xs text-muted-foreground">{field.description}</p>
            ) : null}
          </div>
          {field.type === "toggle" ? (
            <Switch
              checked={Boolean(values[field.key])}
              onCheckedChange={(checked) => onChange(field.key, checked)}
              aria-label={field.label}
            />
          ) : field.type === "select" ? (
            <Select
              value={String(values[field.key] ?? "")}
              items={Object.fromEntries((field.options ?? []).map((option) => [option.value, option.label]))}
              onValueChange={(next) => {
                if (next) onChange(field.key, next)
              }}
            >
              <SelectTrigger aria-label={field.label} className="h-8 max-w-48 text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(field.options ?? []).map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              value={String(values[field.key] ?? "")}
              onChange={(event) => onChange(field.key, event.target.value)}
              aria-label={field.label}
              className="h-8 max-w-64 text-sm"
            />
          )}
        </div>
      ))}
    </div>
  )
}
