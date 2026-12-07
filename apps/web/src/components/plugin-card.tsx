import { CheckIcon, CopyIcon, DownloadIcon, GlobeIcon, PaletteIcon, PencilIcon, Trash2Icon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { PluginSummary } from "@/hooks/usePlugins"

export function PluginCard({
  plugin,
  installing,
  locked,
  themeActive,
  onEdit,
  onDelete,
  onCopy,
  onInstall,
  onApplyTheme,
}: {
  plugin: PluginSummary
  installing: boolean
  locked: boolean
  themeActive?: boolean
  onEdit: () => void
  onDelete: () => void
  onCopy: () => void
  onInstall: () => void
  onApplyTheme?: () => void
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 transition-all duration-200 animate-in fade-in-0 slide-in-from-bottom-1 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            <span className="truncate">{plugin.name}</span>
            <Badge variant="outline" className="text-[10px] font-normal">
              v{plugin.version}
            </Badge>
            {plugin.builtin ? (
              <Badge variant="secondary" className="text-[10px] font-normal">
                built-in
              </Badge>
            ) : plugin.visibility === "public" ? (
              <Badge variant="secondary" className="gap-1 text-[10px] font-normal">
                <GlobeIcon size={10} /> public
              </Badge>
            ) : null}
            {plugin.hasTheme ? (
              <Badge variant="outline" className="text-[10px] font-normal">
                theme
              </Badge>
            ) : null}
          </div>
          {plugin.description ? (
            <p className="line-clamp-2 text-xs/relaxed text-muted-foreground">{plugin.description}</p>
          ) : null}
          <p className="text-[11px] text-muted-foreground">
            {plugin.skillCount} skill{plugin.skillCount === 1 ? "" : "s"}
            {plugin.installCount > 0
              ? ` · ${plugin.installCount} install${plugin.installCount === 1 ? "" : "s"}`
              : ""}
          </p>
        </div>
        {plugin.mine ? (
          <div className="flex shrink-0 items-center gap-1">
            {plugin.hasTheme && onApplyTheme ? (
              <Button
                size="icon-sm"
                variant={themeActive ? "secondary" : "ghost"}
                title={themeActive ? "Theme active" : "Apply theme"}
                onClick={onApplyTheme}
              >
                <PaletteIcon size={14} />
              </Button>
            ) : null}
            <Button size="icon-sm" variant="ghost" title="Edit" onClick={onEdit}>
              <PencilIcon size={14} />
            </Button>
            <Button size="icon-sm" variant="ghost" title="Copy manifest JSON" onClick={onCopy}>
              <CopyIcon size={14} />
            </Button>
            <Button size="icon-sm" variant="ghost" title="Delete" onClick={onDelete}>
              <Trash2Icon size={14} />
            </Button>
          </div>
        ) : plugin.installed ? (
          <Button size="sm" variant="outline" disabled>
            <CheckIcon size={14} /> Installed
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={onInstall} disabled={installing || locked}>
            <DownloadIcon size={14} /> Install
          </Button>
        )}
      </div>
    </div>
  )
}
