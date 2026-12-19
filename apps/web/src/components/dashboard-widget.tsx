import * as React from "react"
import { Eye, EyeOff, GripVertical, Maximize2, Minimize2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Section, SectionHeader } from "@/components/section"
import { cn } from "@/lib/utils"
import type { DashboardWidgetId } from "@/lib/dashboard-layout"

/**
 * One reorderable, resizeable, hideable dashboard widget.
 *
 * Layout controls appear only in edit mode. In edit mode a hidden widget stays
 * in the grid as a compact placeholder so it can be reordered or shown again.
 */
export function DashboardWidget({
  id,
  title,
  meta,
  actions,
  full,
  hidden = false,
  editing,
  dragging,
  dragOver,
  className,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  onToggleSpan,
  onToggleHidden,
  children,
}: {
  id: DashboardWidgetId
  title: string
  meta?: React.ReactNode
  actions?: React.ReactNode
  full: boolean
  hidden?: boolean
  editing: boolean
  dragging: boolean
  dragOver: boolean
  className?: string
  onDragStart: (id: DashboardWidgetId) => void
  onDragEnd: () => void
  onDragOver: (id: DashboardWidgetId) => void
  onDrop: (id: DashboardWidgetId) => void
  onToggleSpan: () => void
  onToggleHidden: () => void
  children: React.ReactNode
}) {
  const ref = React.useRef<HTMLDivElement>(null)

  const dropHandlers = {
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
      if (!editing) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move"
      onDragOver(id)
    },
    onDrop: (event: React.DragEvent<HTMLDivElement>) => {
      if (!editing) return
      event.preventDefault()
      onDrop(id)
    },
  }

  const dragHandle = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      draggable
      className="cursor-grab text-muted-foreground active:cursor-grabbing"
      aria-label={`Drag ${title} to reorder`}
      title="Drag to reorder"
      onDragStart={(event) => {
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move"
          event.dataTransfer.setData("text/plain", id)
          if (ref.current) event.dataTransfer.setDragImage(ref.current, 24, 24)
        }
        onDragStart(id)
      }}
      onDragEnd={onDragEnd}
    >
      <GripVertical className="size-3.5" />
    </Button>
  )

  if (editing && hidden) {
    return (
      <div
        ref={ref}
        data-dashboard-widget={id}
        data-hidden="true"
        className={cn(
          "min-w-0 rounded-xl transition-[opacity,box-shadow,outline-color]",
          full && "@4xl/main:col-span-2",
          dragging && "opacity-50 outline-2 outline-dashed outline-offset-4 outline-primary/60",
          dragOver && !dragging && "outline-2 outline-primary outline-offset-4",
          className,
        )}
        {...dropHandlers}
      >
        <Section>
          <SectionHeader
            title={title}
            meta="Hidden"
            actions={
              <>
                {dragHandle}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5"
                  aria-label={`Show ${title}`}
                  title={`Show ${title}`}
                  onClick={onToggleHidden}
                >
                  <Eye className="size-3.5" />
                  Show
                </Button>
              </>
            }
          />
          <p className="rounded-xl border border-dashed bg-muted/20 px-3 py-5 text-center text-xs text-muted-foreground">
            Hidden from the dashboard.
          </p>
        </Section>
      </div>
    )
  }

  return (
    <div
      ref={ref}
      data-dashboard-widget={id}
      className={cn(
        "min-w-0 rounded-xl transition-[opacity,box-shadow,outline-color]",
        full && "@4xl/main:col-span-2",
        dragging && "opacity-50 outline-2 outline-dashed outline-offset-4 outline-primary/60",
        dragOver && !dragging && "outline-2 outline-primary outline-offset-4",
        className,
      )}
      {...dropHandlers}
    >
      <Section>
        <SectionHeader
          title={title}
          meta={meta}
          actions={
            editing ? (
              <>
                {dragHandle}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={`Hide ${title}`}
                  title="Hide widget"
                  onClick={onToggleHidden}
                >
                  <EyeOff className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={full ? `Make ${title} half width` : `Make ${title} full width`}
                  aria-pressed={full}
                  title={full ? "Half width" : "Full width"}
                  onClick={onToggleSpan}
                >
                  {full ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                </Button>
              </>
            ) : (
              actions
            )
          }
        />
        {children}
      </Section>
    </div>
  )
}
