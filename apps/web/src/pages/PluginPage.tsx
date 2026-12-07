import { Link, useParams } from "react-router-dom"
import { ArrowLeftIcon } from "lucide-react"
import { Markdown } from "@/components/markdown"
import { PluginSettingsFields, interpolatePluginPage, usePluginSettingValues } from "@/components/plugin-settings"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import { usePlugin } from "@/hooks/usePlugins"

/** A plugin page: Markdown from the manifest, with its declared settings beside it. */
export default function PluginPage() {
  const { id, page: pageSlug } = useParams<{ id: string; page?: string }>()
  const plugin = usePlugin(id ?? null)
  const settings = plugin.data?.manifest.ui?.settings ?? []
  const settingsState = usePluginSettingValues(id ?? "", settings)

  if (plugin.isLoading) {
    return <div className="p-6 text-sm text-muted-foreground">Loading plugin...</div>
  }

  if (!plugin.data) {
    return (
      <Empty className="h-full">
        <EmptyHeader>
          <EmptyTitle>Plugin not found</EmptyTitle>
          <EmptyDescription>It may have been removed, or it belongs to someone else.</EmptyDescription>
        </EmptyHeader>
        <Button variant="outline" render={<Link to="/plugins" />}>
          <ArrowLeftIcon size={14} /> Plugins
        </Button>
      </Empty>
    )
  }

  const ui = plugin.data.manifest.ui
  const pages = ui?.pages ?? []
  const page = pages.find((entry) => entry.slug === pageSlug) ?? pages[0]

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
        <Button size="icon-sm" variant="ghost" render={<Link to="/plugins" />} title="All plugins">
          <ArrowLeftIcon size={15} />
        </Button>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{plugin.data.name}</p>
          <p className="truncate text-xs text-muted-foreground">{plugin.data.description}</p>
        </div>
        {pages.length > 0 ? (
          <div className="ms-auto flex gap-1 overflow-x-auto">
            {pages.map((entry) => (
              <Button
                key={entry.slug}
                size="sm"
                variant={entry.slug === page?.slug ? "secondary" : "ghost"}
                render={<Link to={`/plugins/${plugin.data.id}/${entry.slug}`} />}
              >
                {entry.title}
              </Button>
            ))}
          </div>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-3xl space-y-8 px-4 py-6 md:px-8">
          {page ? (
            <article className="space-y-3">
              <h1 className="text-xl font-semibold tracking-tight">{page.title}</h1>
              {page.description ? <p className="text-sm text-muted-foreground">{page.description}</p> : null}
              <Markdown content={interpolatePluginPage(page.body, settingsState.values)} />
            </article>
          ) : (
            <article className="space-y-3">
              <h1 className="text-xl font-semibold tracking-tight">{plugin.data.name}</h1>
              <p className="text-sm text-muted-foreground">{plugin.data.description}</p>
            </article>
          )}

          {settings.length > 0 ? (
            <section className="space-y-3">
              <h2 className="text-sm font-medium">Settings</h2>
              <PluginSettingsFields
                fields={settings}
                values={settingsState.values}
                onChange={settingsState.setValue}
              />
            </section>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  )
}
