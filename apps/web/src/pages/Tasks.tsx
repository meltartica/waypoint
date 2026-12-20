import { useState } from "react"
import {
  AlertTriangleIcon,
  BadgeCheckIcon,
  BanIcon,
  CalendarClockIcon,
  ClipboardListIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Textarea } from "@/components/ui/textarea"
import { PageHeaderActions } from "@/components/page-header-actions"
import { cn } from "@/lib/utils"
import { toast } from "@/lib/notify"
import { useRoutableModels } from "@/hooks/useApi"
import {
  useCreateTask,
  useDeleteTask,
  useTasks,
  useUpdateTask,
  type ScheduledTask,
} from "@/hooks/usePersonalization"

/*
 * Scheduled tasks.
 *
 * A task is a prompt plus a cron schedule. The gateway runs it as you, through
 * the ordinary request path, so a scheduled run appears in your usage and your
 * request log exactly like one you typed - which is the point: an assistant that
 * spends money on your behalf without it showing up in the same place would be
 * the wrong kind of background process.
 *
 * Two things the form has to be honest about:
 *
 *  - **Cron is not described here.** The server describes a stored schedule and
 *    returns the sentence (`scheduleLabel`); the create form cannot, so it offers
 *    the common schedules as one-click presets and accepts a cron expression for
 *    anything else. Duplicating the arithmetic in the browser would make two
 *    descriptions of the same schedule, and they would disagree eventually.
 *
 *  - **A task with no model cannot run.** Rather than hide that, the field is
 *    required in the form, and the API records a failed run with the reason if a
 *    task somehow ends up without one.
 */

const ANY_PROVIDER = "__any"

const SCHEDULE_PRESETS: { cron: string; label: string }[] = [
  { cron: "0 9 * * *", label: "Every day at 9am" },
  { cron: "30 8 * * 1-5", label: "Weekdays at 8:30am" },
  { cron: "0 * * * *", label: "Every hour" },
  { cron: "*/15 * * * *", label: "Every 15 minutes" },
  { cron: "0 12 * * 1", label: "Mondays at noon" },
  { cron: "0 7 1 * *", label: "1st of the month at 7am" },
]

/** The form's starting point for a new task, exported so Chat starts from the same one. */
export const EMPTY_TASK = {
  name: "",
  prompt: "",
  schedule: "0 9 * * *",
  provider: ANY_PROVIDER,
  model: "",
}

const EMPTY = EMPTY_TASK

export function when(value: string | null): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

/**
 * One task, as a row.
 *
 * Extracted from the console page so Chat renders the SAME row rather than a
 * second one written from memory: the two would drift on the first change, and
 * the schedule sentence in particular comes from the server (`scheduleLabel`) and
 * must not be recomputed anywhere.
 *
 * `onInspect` is optional because the last-run viewer is a dialog, and the Chat
 * panel already has one open: nesting two dialogs to read a log is worse than
 * the one line the row itself carries.
 */
export function TaskRow({
  task,
  onToggle,
  onInspect,
  onEdit,
  onDelete,
  onBusy,
  className,
}: {
  task: ScheduledTask
  onToggle: (enabled: boolean) => void
  onInspect?: (task: ScheduledTask) => void
  onEdit?: (task: ScheduledTask) => void
  onDelete: () => void
  onBusy?: boolean
  className?: string
}) {
  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-card p-4 transition-all duration-200 animate-in fade-in-0 slide-in-from-bottom-1 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-sm",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <span className="truncate">{task.name}</span>
            {task.enabled ? null : (
              <Badge variant="outline" className="text-[10px] font-normal">
                paused
              </Badge>
            )}
            {task.lastStatus === "failed" ? (
              <Badge variant="destructive" className="gap-1 text-[10px] font-normal">
                <AlertTriangleIcon size={10} /> last run failed
              </Badge>
            ) : null}
          </p>
          <p className="text-xs text-muted-foreground">
            {task.scheduleLabel}{" "}
            <span className="font-mono text-[11px] text-muted-foreground/70">{task.schedule}</span>
          </p>
          <p className="line-clamp-2 text-xs/relaxed text-muted-foreground">{task.prompt}</p>
          <p className="text-[11px] text-muted-foreground">
            {task.enabled
              ? task.nextRunAt
                ? `Next ${when(task.nextRunAt)}`
                : "Next run not yet scheduled"
              : "Paused"}
            {" · "}
            {task.runCount === 0
              ? "Never run"
              : `Ran ${task.runCount} time${task.runCount === 1 ? "" : "s"}${
                  task.lastRunAt ? `, last ${when(task.lastRunAt)}` : ""
                }`}
            {task.failureCount > 0 ? ` · ${task.failureCount} failed` : ""}
          </p>
          {task.model ? (
            <p className="text-[11px] text-muted-foreground">
              <span className="font-mono">{task.model}</span>
              {task.provider ? ` on ${task.provider}` : ""}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Switch
            checked={task.enabled}
            aria-label={task.enabled ? "Pause this task" : "Resume this task"}
            onCheckedChange={onToggle}
          />
          {onInspect ? (
            <Button
              size="icon-sm"
              variant="ghost"
              title="Last run"
              onClick={() => onInspect(task)}
            >
              <ClipboardListIcon size={14} />
            </Button>
          ) : null}
          {onEdit ? (
            <Button size="icon-sm" variant="ghost" title="Edit" onClick={() => onEdit(task)}>
              <PencilIcon size={14} />
            </Button>
          ) : null}
          <Button
            size="icon-sm"
            variant="ghost"
            title="Delete"
            onClick={onDelete}
            disabled={onBusy}
          >
            <Trash2Icon size={14} />
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * The task form.
 *
 * `onSubmit` takes the payload the API expects, so the Chat panel and the console
 * page send the same shape and a change to the contract happens in one place.
 * `defaultSchedule` is what the server says a new task should start from, rather
 * than a cron chosen here.
 */
export function TaskForm({
  initial,
  models,
  providers,
  defaultSchedule,
  submitting,
  editing,
  locked,
  onCancel,
  onSubmit,
}: {
  initial: typeof EMPTY
  models: { id: string; name?: string | null }[]
  providers: string[]
  defaultSchedule: string
  submitting: boolean
  editing: boolean
  locked: boolean
  onCancel: () => void
  onSubmit: (payload: {
    name: string
    prompt: string
    schedule: string
    provider: string | null
    model: string | null
  }) => void
}) {
  const [form, setForm] = useState({ ...initial, schedule: initial.schedule || defaultSchedule })

  const modelItems = [
    { value: ANY_PROVIDER, label: "Any model" },
    ...models.map((model) => ({
      value: model.id,
      label: model.name ? `${model.name} (${model.id})` : model.id,
    })),
  ]
  const providerItems = [
    { value: ANY_PROVIDER, label: "Any provider" },
    ...providers.map((provider) => ({ value: provider, label: provider })),
  ]

  const ready =
    !!form.name.trim() &&
    !!form.prompt.trim() &&
    !!form.schedule.trim() &&
    !!form.model.trim() &&
    !submitting &&
    !locked

  return (
    <>
      <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
        <ScrollArea className="-ms-1 -me-2.5 min-h-0 min-w-0" viewportClassName="ps-1 pe-2.5">
          <div className="space-y-4 pb-1">
            <div className="grid gap-1.5">
              <Label htmlFor="task-name">Name</Label>
              <Input
                id="task-name"
                value={form.name}
                placeholder="Morning briefing"
                className="h-8 text-sm"
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="task-prompt">Prompt</Label>
              <Textarea
                id="task-prompt"
                value={form.prompt}
                rows={5}
                placeholder="Summarise anything in my inbox about the release and flag anything that needs a reply today."
                className="text-sm"
                onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="task-schedule">Schedule</Label>
              <Input
                id="task-schedule"
                value={form.schedule}
                placeholder="0 9 * * *"
                className="h-8 font-mono text-xs"
                onChange={(e) => setForm({ ...form, schedule: e.target.value })}
              />
              <div className="flex flex-wrap gap-1.5">
                {SCHEDULE_PRESETS.map((preset) => (
                  <Button
                    key={preset.cron}
                    type="button"
                    size="xs"
                    variant={form.schedule === preset.cron ? "secondary" : "outline"}
                    onClick={() => setForm({ ...form, schedule: preset.cron })}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="task-model">Model</Label>
                <Select
                  items={modelItems}
                  value={form.model || ANY_PROVIDER}
                  onValueChange={(value) =>
                    setForm({ ...form, model: value === ANY_PROVIDER || value === null ? "" : value })
                  }
                >
                  <SelectTrigger id="task-model" className="h-8 w-full text-sm">
                    <SelectValue placeholder="Any model" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY_PROVIDER}>Any model</SelectItem>
                    {models.map((model) => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.name ? `${model.name} (${model.id})` : model.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="task-provider">Provider</Label>
                <Select
                  items={providerItems}
                  value={form.provider}
                  onValueChange={(value) => setForm({ ...form, provider: value ?? ANY_PROVIDER })}
                >
                  <SelectTrigger id="task-provider" className="h-8 w-full text-sm">
                    <SelectValue placeholder="Any provider" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY_PROVIDER}>Any provider</SelectItem>
                    {providers.map((provider) => (
                      <SelectItem key={provider} value={provider}>
                        {provider}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
        </ScrollArea>
      </div>
      <ResponsiveDialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          onClick={() =>
            onSubmit({
              name: form.name.trim(),
              prompt: form.prompt,
              schedule: form.schedule.trim(),
              provider: form.provider === ANY_PROVIDER ? null : form.provider,
              model: form.model.trim() || null,
            })
          }
          disabled={!ready}
        >
          {editing ? "Save" : "Create"}
        </Button>
      </ResponsiveDialogFooter>
    </>
  )
}

export default function Tasks() {
  const { data, isLoading } = useTasks()
  const { data: models = [] } = useRoutableModels()
  const create = useCreateTask()
  const update = useUpdateTask()
  const removePending = useDeleteTask()

  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<ScheduledTask | null>(null)
  const [inspecting, setInspecting] = useState<ScheduledTask | null>(null)

  const rows = data?.tasks ?? []
  const locked = !!data && !data.encryptionAvailable

  /* Distinct providers the catalogue actually offers, rather than a list kept
   * here that could name one this gateway no longer has. */
  const providers = [...new Set(models.map((m) => m.owned_by).filter((v): v is string => !!v))].sort()

  const startNew = () => {
    setEditing(null)
    setOpen(true)
  }

  const startEdit = (row: ScheduledTask) => {
    setEditing(row)
    setOpen(true)
  }

  const submit = (payload: {
    name: string
    prompt: string
    schedule: string
    provider: string | null
    model: string | null
  }) => {
    const done = {
      onSuccess: () => {
        setOpen(false)
        toast.success(editing ? "Saved" : "Created")
      },
      onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
    }
    if (editing) update.mutate({ id: editing.id, ...payload }, done)
    else create.mutate(payload, done)
  }

  /* What the form starts from: a task being edited, or the server's default. */
  const initial = editing
    ? {
        name: editing.name,
        prompt: editing.prompt,
        schedule: editing.schedule,
        provider: editing.provider ?? ANY_PROVIDER,
        model: editing.model ?? "",
      }
    : { ...EMPTY, schedule: data?.defaultSchedule ?? EMPTY.schedule }

  return (
    <div className="space-y-4">
      <PageHeaderActions>
        <Button size="sm" onClick={startNew} disabled={locked}>
          <PlusIcon size={14} /> New task
        </Button>
      </PageHeaderActions>

      {locked ? (
        <p className="text-xs text-destructive">
          Tasks are unavailable: PERSONALIZATION_KEY is not set.
        </p>
      ) : null}

      {isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : null}

      {!isLoading && rows.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CalendarClockIcon />
            </EmptyMedia>
            <EmptyTitle>No scheduled tasks</EmptyTitle>
            <EmptyDescription>Create a prompt to run on a schedule.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={startNew} disabled={locked}>
              <PlusIcon size={14} /> New task
            </Button>
          </EmptyContent>
        </Empty>
      ) : null}

      <div className="grid gap-3 md:grid-cols-2">
        {rows.map((row) => (
          <TaskRow
            key={row.id}
            task={row}
            onToggle={(checked) => update.mutate({ id: row.id, enabled: checked })}
            onInspect={setInspecting}
            onEdit={startEdit}
            onDelete={() => removePending.mutate(row.id)}
            onBusy={removePending.isPending}
          />
        ))}
      </div>

      <ResponsiveDialog open={open} onOpenChange={setOpen} snapPoints={[0.92]}>
        <ResponsiveDialogContent className="sm:max-w-xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>{editing ? "Edit task" : "New task"}</ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <TaskForm
            initial={initial}
            models={models}
            providers={providers}
            defaultSchedule={data?.defaultSchedule ?? EMPTY.schedule}
            submitting={create.isPending || update.isPending}
            editing={!!editing}
            locked={locked}
            onCancel={() => setOpen(false)}
            onSubmit={submit}
          />
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <ResponsiveDialog
        open={!!inspecting}
        onOpenChange={(next) => !next && setInspecting(null)}
        snapPoints={[0.92]}
      >
        <ResponsiveDialogContent className="sm:max-w-xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>{inspecting?.name}</ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {inspecting
                ? `Last run ${when(inspecting.lastRunAt)}${
                    inspecting.lastStatus ? `, ${inspecting.lastStatus}` : ""
                  }.`
                : ""}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
            <ScrollArea className="-ms-1 -me-2.5 min-h-0 min-w-0" viewportClassName="ps-1 pe-2.5">
              <div className="space-y-3 pb-1">
                {inspecting?.lastError ? (
                  <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3">
                    <p className="flex items-center gap-1.5 text-xs font-medium text-destructive">
                      <AlertTriangleIcon size={13} aria-hidden /> The last run failed
                    </p>
                    <p className="mt-1 text-xs/relaxed text-destructive">{inspecting.lastError}</p>
                  </div>
                ) : null}
                {inspecting?.lastOutput ? (
                  <div className="rounded-lg border border-border bg-muted/30 p-3">
                    <pre className="text-xs/relaxed whitespace-pre-wrap">
                      {inspecting.lastOutput}
                    </pre>
                  </div>
                ) : !inspecting?.lastError ? (
                  <Empty className="w-full border p-4">
                    <EmptyHeader>
                      <EmptyTitle>Nothing written back yet</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                ) : null}
              </div>
            </ScrollArea>
          </div>
          <ResponsiveDialogFooter>
            <Button variant="outline" onClick={() => setInspecting(null)}>
              Close
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </div>
  )
}
