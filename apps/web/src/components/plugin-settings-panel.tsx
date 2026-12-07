import { usePluginSettingValues, PluginSettingsFields } from "@/components/plugin-settings"
import { usePluginUi, type PluginSetting } from "@/hooks/usePlugins"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"

/** Settings declared by installed plugins, in one place under the chat settings pages. */
export function PluginSettingsPanel() {
  const plugins = usePluginUi()
  const withSettings = (plugins.data ?? []).filter((plugin) => plugin.settings.length > 0)

  if (plugins.isLoading) {
    return <p className="text-sm text-muted-foreground">Loading plugin settings...</p>
  }

  if (withSettings.length === 0) {
    return (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No plugin settings yet</EmptyTitle>
          <EmptyDescription>Install a plugin that declares settings and they appear here.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">Plugins</h2>
        <p className="text-sm text-muted-foreground">Preferences exposed by the plugins you installed.</p>
      </div>
      {withSettings.map((plugin) => (
        <PluginSettingGroup key={plugin.id} pluginId={plugin.id} name={plugin.name} fields={plugin.settings} />
      ))}
    </div>
  )
}

function PluginSettingGroup({
  pluginId,
  name,
  fields,
}: {
  pluginId: string
  name: string
  fields: PluginSetting[]
}) {
  const state = usePluginSettingValues(pluginId, fields)
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">{name}</h3>
      <PluginSettingsFields fields={fields} values={state.values} onChange={state.setValue} />
    </section>
  )
}
