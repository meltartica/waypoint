import { useEffect, useState } from "react"
import { PackageIcon, PlusIcon, PuzzleIcon } from "lucide-react"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
import { PageHeaderActions } from "@/components/page-header-actions"
import { PluginCard } from "@/components/plugin-card"
import { applyPluginTheme } from "@/components/plugin-theme"
import { Section, SectionHeader } from "@/components/section"
import { Button } from "@/components/ui/button"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useSettings, useUpdateSettings } from "@/hooks/useSettings"
import {
  useCreatePlugin,
  useDeletePlugin,
  useInstallPlugin,
  usePlugin,
  usePlugins,
  useUpdatePlugin,
  type PluginManifest,
  type PluginSummary,
} from "@/hooks/usePlugins"

const EXAMPLE = JSON.stringify(
  {
    name: "Research toolkit",
    description: "A search-first research workflow.",
    version: "1.0.0",
    author: "you",
    ui: {
      sidebar: [{ label: "Research brief", icon: "book", page: "research" }],
      pages: [
        {
          slug: "research",
          title: "Research brief",
          description: "What this plugin adds.",
          body: "Ask for a sourced brief and this plugin keeps the citations. Tone: **{{tone}}**.",
        },
      ],
      settings: [
        {
          key: "tone",
          label: "Tone",
          type: "select",
          default: "neutral",
          options: [
            { label: "Neutral", value: "neutral" },
            { label: "Direct", value: "direct" },
          ],
        },
      ],
    },
    skills: [
      {
        name: "research-brief",
        description: "Turn a question into a sourced brief.",
        content:
          "---\nname: research-brief\ndescription: Turn a question into a sourced brief.\n---\n\nSearch first, cite the sources, then write the brief.",
      },
    ],
  },
  null,
  2,
)

function PluginShelf({
  title,
  plugins,
  loading,
  locked,
  action,
  onEdit,
  onDelete,
  onCopy,
  onInstall,
  installing,
  activeThemeId,
  onApplyTheme,
}: {
  title: string
  plugins: PluginSummary[]
  loading: boolean
  locked: boolean
  action?: React.ReactNode
  onEdit: (plugin: PluginSummary) => void
  onDelete: (plugin: PluginSummary) => void
  onCopy: (plugin: PluginSummary) => void
  onInstall: (plugin: PluginSummary) => void
  installing: boolean
  activeThemeId?: string
  onApplyTheme: (plugin: PluginSummary) => void
}) {
  return (
    <Section className="animate-in fade-in-0 duration-300">
      <SectionHeader title={title} meta={String(plugins.length)} />
      {loading ? (
        <div className="grid gap-3 @md/section:grid-cols-2">
          {Array.from({ length: 3 }).map((_, index) => (
            <Skeleton key={index} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : plugins.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              {title === "Saved" ? <PackageIcon /> : <PuzzleIcon />}
            </EmptyMedia>
            <EmptyTitle>{title === "Saved" ? "No plugins yet" : "Nothing shared yet"}</EmptyTitle>
            <EmptyDescription>
              {title === "Saved"
                ? "Create one, or install one from the library."
                : "Public plugins from other people will appear here."}
            </EmptyDescription>
          </EmptyHeader>
          {action && title === "Saved" ? <EmptyContent>{action}</EmptyContent> : null}
        </Empty>
      ) : (
        <div className="grid gap-3 @md/section:grid-cols-2">
          {plugins.map((plugin) => (
            <PluginCard
              key={plugin.id}
              plugin={plugin}
              installing={installing}
              locked={locked}
              themeActive={activeThemeId === plugin.id}
              onEdit={() => onEdit(plugin)}
              onDelete={() => onDelete(plugin)}
              onCopy={() => onCopy(plugin)}
              onInstall={() => onInstall(plugin)}
              onApplyTheme={() => onApplyTheme(plugin)}
            />
          ))}
        </div>
      )}
    </Section>
  )
}

export default function Plugins() {
  const mine = usePlugins("mine")
  const shared = usePlugins("shared")
  const create = useCreatePlugin()
  const update = useUpdatePlugin()
  const remove = useDeletePlugin()
  const install = useInstallPlugin()
  const settings = useSettings()
  const updateSettings = useUpdateSettings()
  const activeThemeId = (settings.data as { pluginTheme?: { pluginId?: string } } | undefined)?.pluginTheme
    ?.pluginId

  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [manifestText, setManifestText] = useState(EXAMPLE)
  const [isPublic, setIsPublic] = useState(false)
  const detail = usePlugin(editingId)

  const saved = mine.data?.plugins ?? []
  const library = shared.data?.plugins ?? []
  const locked = !!mine.data && !mine.data.encryptionAvailable

  useEffect(() => {
    if (editingId && detail.data) setManifestText(JSON.stringify(detail.data.manifest, null, 2))
  }, [editingId, detail.data])

  const startNew = () => {
    setEditingId(null)
    setManifestText(EXAMPLE)
    setIsPublic(false)
    setOpen(true)
  }

  const startEdit = (plugin: PluginSummary) => {
    setEditingId(plugin.id)
    setIsPublic(plugin.visibility === "public")
    setOpen(true)
  }

  const submit = () => {
    let manifest: PluginManifest
    try {
      manifest = JSON.parse(manifestText) as PluginManifest
    } catch {
      toast.error("The manifest is not valid JSON.")
      return
    }
    const done = {
      onSuccess: () => {
        setOpen(false)
        toast.success(editingId ? "Plugin saved" : "Plugin created")
      },
      onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
    }
    if (editingId) update.mutate({ id: editingId, manifest, visibility: isPublic ? "public" : "private" }, done)
    else create.mutate({ manifest, visibility: isPublic ? "public" : "private" }, done)
  }

  const copy = async (plugin: PluginSummary) => {
    try {
      const response = await api.get(`/plugins/${plugin.id}`)
      await navigator.clipboard.writeText(JSON.stringify(response.data.data.manifest, null, 2))
      toast.success("Manifest copied")
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? err.message ?? "Could not copy the manifest.")
    }
  }

  const add = (plugin: PluginSummary) =>
    install.mutate(plugin.id, {
      onSuccess: (result) => toast.success(`Installed ${result.plugin.name}`),
      onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
    })

  const applyTheme = async (plugin: PluginSummary) => {
    if (!plugin.hasTheme) return
    try {
      const response = await api.get(`/plugins/${plugin.id}`)
      const tokens = response.data.data.manifest.theme as Record<string, string> | undefined
      if (!tokens) return
      updateSettings.mutate(
        { pluginTheme: { pluginId: plugin.id, tokens } },
        {
          onSuccess: () => {
            applyPluginTheme(tokens)
            toast.success(`Applied ${plugin.name}`)
          },
          onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
        },
      )
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? err.message ?? "Could not apply that theme.")
    }
  }

  const resetTheme = () =>
    updateSettings.mutate(
      { pluginTheme: null },
      {
        onSuccess: () => {
          applyPluginTheme(null)
          toast.success("Theme reset")
        },
        onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
      },
    )

  return (
    <div className="space-y-8">
      <PageHeaderActions>
        {activeThemeId ? (
          <Button size="sm" variant="outline" onClick={resetTheme}>
            Reset theme
          </Button>
        ) : null}
        <Button size="sm" onClick={startNew} disabled={locked}>
          <PlusIcon size={14} /> New plugin
        </Button>
      </PageHeaderActions>

      {locked ? (
        <p className="text-xs text-destructive">Plugins are read-only: PERSONALIZATION_KEY is not set.</p>
      ) : null}

      <PluginShelf
        title="Saved"
        plugins={saved}
        loading={mine.isLoading}
        locked={locked}
        action={
          <Button size="sm" onClick={startNew} disabled={locked}>
            <PlusIcon size={14} /> New plugin
          </Button>
        }
        onEdit={startEdit}
        onDelete={(plugin) => remove.mutate(plugin.id)}
        onCopy={copy}
        onInstall={add}
        installing={install.isPending}
        activeThemeId={activeThemeId}
        onApplyTheme={applyTheme}
      />

      <PluginShelf
        title="Library"
        plugins={library}
        loading={shared.isLoading}
        locked={locked}
        onEdit={startEdit}
        onDelete={(plugin) => remove.mutate(plugin.id)}
        onCopy={copy}
        onInstall={add}
        installing={install.isPending}
        activeThemeId={activeThemeId}
        onApplyTheme={applyTheme}
      />

      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="sm:max-w-2xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>{editingId ? "Edit plugin" : "New plugin"}</ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <div className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-3 sm:-mx-2 sm:px-2 sm:py-0">
            <Textarea
              value={manifestText}
              rows={16}
              aria-label="Plugin manifest JSON"
              className="font-mono text-xs"
              onChange={(event) => setManifestText(event.target.value)}
            />
            <label className="flex items-start gap-3 rounded-lg border border-border p-3">
              <Switch
                checked={isPublic}
                onCheckedChange={setIsPublic}
                aria-label="Share this plugin"
              />
              <span className="min-w-0 space-y-1">
                <span className="block text-sm font-medium">Anyone on this gateway can install it</span>
                <span className="block text-xs text-muted-foreground">
                  Public plugins appear in the Library and can be copied into another account.
                </span>
              </span>
            </label>
            {editingId && detail.isLoading ? (
              <p className="text-[11px] text-muted-foreground">Loading the current manifest…</p>
            ) : null}
          </div>
          <ResponsiveDialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={submit}
              disabled={create.isPending || update.isPending || (!!editingId && detail.isLoading)}
            >
              {editingId ? "Save" : "Create"}
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </div>
  )
}
