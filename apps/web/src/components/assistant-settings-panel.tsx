"use client"

import { useRef, useState } from "react"
import {
  BadgeCheckIcon,
  BanIcon,
  BookOpenIcon,
  BrainIcon,
  CalendarClockIcon,
  CheckIcon,
  GlobeIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Tabs, TabsContent } from "@/components/ui/tabs"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  EmptySurface,
  EncryptionNotice,
  Field,
  Loading,
  ToggleRow,
  when,
} from "@/pages/Personalization"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { useAssistantSettingsTab, type AssistantSettingsTab } from "@/lib/assistant-settings-tab"
import { useRoutableModels } from "@/hooks/useApi"
import {
  useCreateKnowledge,
  useCreateMemory,
  useCreateQuickAnswer,
  useCreateSkill,
  useCreateTask,
  useDeleteKnowledge,
  useDeleteMemory,
  useDeleteQuickAnswer,
  useDeleteSkill,
  useDeleteTask,
  useForgetAllMemories,
  useKnowledge,
  useMemories,
  usePersonalization,
  useQuickAnswers,
  useSkills,
  useTasks,
  useTones,
  useUpdateKnowledge,
  useUpdateMemory,
  useUpdatePersonalization,
  useUpdateQuickAnswer,
  useUpdateSkill,
  useUpdateTask,
  type KnowledgeEntry,
  type PersonalizationInput,
  type QuickAnswer,
  type Skill,
} from "@/hooks/usePersonalization"

/*
 * The assistant panel, in Chat.
 *
 * The console page works as a place to set the account up; it is the wrong place
 * to be sent WHILE writing the message that needs it. "You should have used a
 * knowledge entry" is a thought you have mid-sentence, and a trip to the console
 * across the app loses the composer draft, the model choice and the thread.
 *
 * So this dialog shows the SAME FOUR SURFACES against the same hooks: identity
 * and instructions, memory, quick answers and knowledge, plus skills. It is not a
 * second implementation. The tab bodies are assembled from the console page's own
 * exported pieces (`Field`, `ToggleRow`, `EmptySurface`, ...) so a change to one
 * place cannot make Chat and the console disagree about what a memory row looks
 * like. Their query keys are identical, so editing here invalidates the console
 * page's cache and vice versa: the two views are one state.
 *
 * Skills earn their place in this dialog rather than being a link: the whole
 * reason to open this in Chat is to fix the CURRENT request, and "what skills do
 * I have, and what is this one called" is the other half of that.
 */

/** The tab ids shared with the console page. Scheduled tasks and Skills are pages now. */
type PanelTab = "instructions" | "memory" | "quick-answers" | "knowledge"

const PANEL_TABS: { id: PanelTab; label: string }[] = [
  { id: "instructions", label: "Instructions" },
  { id: "memory", label: "Memory" },
  { id: "quick-answers", label: "Quick answers" },
  { id: "knowledge", label: "Knowledge" },
]

/* -------------------------------------------------------------- instructions */

export function InstructionsPanel() {
  const { data, isLoading } = usePersonalization()
  const { data: tones = [] } = useTones()
  const save = useUpdatePersonalization()
  const [draft, setDraft] = useState<PersonalizationInput>({})

  const dirty = Object.keys(draft).length > 0
  const locked = !!data && !data.encryptionAvailable

  const shown = {
    nickname: draft.nickname !== undefined ? draft.nickname : data?.nickname,
    occupation: draft.occupation !== undefined ? draft.occupation : data?.occupation,
    moreInfo: draft.moreInfo !== undefined ? draft.moreInfo : data?.moreInfo,
    customInstructions:
      draft.customInstructions !== undefined ? draft.customInstructions : data?.customInstructions,
    tone: draft.tone ?? data?.tone ?? "default",
    enabled: draft.enabled ?? data?.enabled ?? true,
  }

  const set = (patch: PersonalizationInput) => setDraft((current) => ({ ...current, ...patch }))

  const commit = () => {
    save.mutate(draft, {
      onSuccess: () => {
        setDraft({})
        toast.success("Saved")
      },
      onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
    })
  }

  if (isLoading) return <Loading rows={3} />

  return (
    <div className="space-y-5">
      <ToggleRow
        checked={shown.enabled}
        disabled={locked}
        onCheckedChange={(checked) => set({ enabled: checked })}
        title="Use my personalization"
        description="Off means no instructions, memory, knowledge or tone reach a model. Saved answers still work: they replace the model instead of prompting it."
      />

      {locked ? (
        <EncryptionNotice>
          Saving is disabled: this gateway has no PERSONALIZATION_KEY set, so none of this could be
          encrypted at rest.
        </EncryptionNotice>
      ) : null}

      <div className="grid gap-4 @md/section:grid-cols-2">
        <Field
          label="Nickname"
          value={shown.nickname ?? ""}
          placeholder="Win"
          disabled={locked}
          onChange={(v) => set({ nickname: v })}
        />
        <Field
          label="Occupation"
          value={shown.occupation ?? ""}
          placeholder="Software engineer"
          disabled={locked}
          onChange={(v) => set({ occupation: v })}
        />
      </div>

      <Field
        label="More about you"
        multiline
        rows={3}
        value={shown.moreInfo ?? ""}
        placeholder="Comfortable with TypeScript and Postgres; new to Kubernetes."
        disabled={locked}
        onChange={(v) => set({ moreInfo: v })}
      />
      <Field
        label="Custom instructions"
        multiline
        rows={5}
        value={shown.customInstructions ?? ""}
        placeholder="Keep answers short unless I ask for depth. Show the command before explaining it."
        disabled={locked}
        onChange={(v) => set({ customInstructions: v })}
      />

      {/*
        Tone as a compact grid here rather than the console's full-width list.
        The dialog is the narrow column; seven two-line rows stacked in it would
        make the tab scroll before you reached the fields you came for, and the
        preset id is what is stored either way.
      */}
      <div className="space-y-2">
        <p className="text-sm font-medium">Style and tone</p>
        <div className="grid gap-2 @sm/section:grid-cols-2">
          {tones.map((tone) => {
            const selected = shown.tone === tone.id
            return (
              <button
                key={tone.id}
                type="button"
                disabled={locked}
                aria-pressed={selected}
                onClick={() => set({ tone: tone.id })}
                className={cn(
                  "flex items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-60",
                  selected ? "border-ring/60 bg-accent/40" : "border-border hover:bg-accent/50",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium">{tone.label}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">{tone.hint}</span>
                </span>
                {selected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
              </button>
            )
          })}
        </div>
      </div>

      {dirty ? (
        <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t border-border bg-background/95 py-2 backdrop-blur">
          <span className="me-auto text-xs text-muted-foreground">Unsaved changes</span>
          <Button size="sm" variant="ghost" onClick={() => setDraft({})}>
            Discard
          </Button>
          <Button size="sm" onClick={commit} disabled={save.isPending || locked}>
            Save
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------- memory */

export function MemoryPanel() {
  const { data, isLoading } = useMemories()
  const { data: personalization } = usePersonalization()
  const savePersonalization = useUpdatePersonalization()
  const add = useCreateMemory()
  const update = useUpdateMemory()
  const remove = useDeleteMemory()
  const forgetAll = useForgetAllMemories()
  const [text, setText] = useState("")
  const [confirming, setConfirming] = useState(false)
  /** The empty state's button puts the caret where the work starts. */
  const inputRef = useRef<HTMLInputElement | null>(null)

  const rows = data?.memories ?? []
  const locked = !!data && !data.encryptionAvailable

  const submit = () => {
    const content = text.trim()
    if (!content) return
    add.mutate(
      { content },
      {
        onSuccess: () => {
          setText("")
          toast.success("Remembered")
        },
        onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
      },
    )
  }

  return (
    <div className="space-y-4">
      {/*
        The page header above already says what memory is for, so this row carries actions
        only: a second sentence under a heading is the duplication that made these three
        panels read as forms with commentary rather than surfaces.
      */}
      {rows.length > 0 ? (
        <div className="flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => setConfirming(true)}
            disabled={forgetAll.isPending}
          >
            <Trash2Icon size={14} /> Delete all
          </Button>
          </div>
      ) : null}

      {locked ? (
        <EncryptionNotice>
          Memory cannot be saved: this gateway has no PERSONALIZATION_KEY set.
        </EncryptionNotice>
      ) : null}

      <div className="flex items-center gap-2">
        <Input
          ref={inputRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              submit()
            }
          }}
          disabled={locked || add.isPending}
          aria-label="Remember something"
          placeholder="Prefers TypeScript over JavaScript for new work"
          className="text-sm"
        />
        <Button className="shrink-0" onClick={submit} disabled={locked || !text.trim() || add.isPending}>
          <PlusIcon size={14} /> Remember
        </Button>
      </div>

      {/*
        "Learn from my conversations": one extraction call after each turn, which may save a
        durable fact with `source: "auto"`. Off by default - it costs money per turn, and that is
        the person's decision, not the gateway's. The switch is here rather than in the profile
        section because this is the list it writes to: a toggle three tabs away from its own
        output is how a setting becomes invisible.
      */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5">
        <div className="min-w-0">
          <Label htmlFor="auto-capture" className="text-sm font-normal">
            Learn from my conversations
          </Label>
          <p className="text-[11px] text-muted-foreground">
            One extra model call per reply. Facts are added below and can be switched off.
          </p>
        </div>
        <Switch
          id="auto-capture"
          checked={Boolean(personalization?.autoCapture)}
          disabled={savePersonalization.isPending || !personalization}
          onCheckedChange={(checked) =>
            savePersonalization.mutate(
              { autoCapture: checked },
              {
                onSuccess: () =>
                  toast.success(checked ? "Memories will be saved automatically" : "Automatic capture is off"),
                onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
              },
            )
          }
        />
      </div>

      {isLoading ? <Loading rows={2} /> : null}

      {!isLoading && rows.length === 0 ? (
        <EmptySurface
          icon={BrainIcon}
          title="Nothing remembered yet"
          action={
            <Button size="sm" onClick={() => inputRef.current?.focus()} disabled={locked}>
              <PlusIcon size={14} /> Add a memory
            </Button>
          }
        >
          Switch one off later instead of deleting it, so a fact that stops being true is one click away.
        </EmptySurface>
      ) : null}

      {/*
        Rendered only when there is something in it. An empty `<ul>` still draws its own
        border, so the list drew a second box - and a divider - directly under the empty
        state that had just said the list was empty.
      */}
      {rows.length > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm/relaxed text-pretty">{row.content}</p>
                <p className="text-[11px] text-muted-foreground">
                  {row.source === "auto"
                    ? "Learned from a conversation"
                    : row.source === "chat"
                      ? "Saved from a chat"
                      : "Added by you"}{" "}
                  · {when(row.createdAt)}
                  {row.active ? "" : " · switched off"}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Switch
                  checked={row.active}
                  aria-label={row.active ? "Switch this memory off" : "Switch this memory on"}
                  onCheckedChange={(checked) => update.mutate({ id: row.id, active: checked })}
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title="Delete this memory"
                  onClick={() => remove.mutate(row.id)}
                  disabled={remove.isPending}
                >
                  <Trash2Icon size={14} />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete every memory?</DialogTitle>
            <DialogDescription>
              All {rows.length} saved {rows.length === 1 ? "memory" : "memories"} will be permanently
              removed. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={forgetAll.isPending}
              onClick={() =>
                forgetAll.mutate(undefined, {
                  onSuccess: (result) => {
                    setConfirming(false)
                    toast.success(`Removed ${result.removed}`)
                  },
                  onError: (err: any) =>
                    toast.error(err.response?.data?.error?.message ?? err.message),
                })
              }
            >
              Delete all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* ------------------------------------------------------------- quick answers */

const EMPTY_QUICK_ANSWER = { title: "", triggers: "", body: "", command: "", direct: true }

export function QuickAnswersPanel() {
  const { data, isLoading } = useQuickAnswers()
  const create = useCreateQuickAnswer()
  const update = useUpdateQuickAnswer()
  const remove = useDeleteQuickAnswer()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<QuickAnswer | null>(null)
  const [form, setForm] = useState(EMPTY_QUICK_ANSWER)

  const rows = data?.quickAnswers ?? []
  const locked = !!data && !data.encryptionAvailable

  const startNew = () => {
    setEditing(null)
    setForm(EMPTY_QUICK_ANSWER)
    setOpen(true)
  }

  const startEdit = (row: QuickAnswer) => {
    setEditing(row)
    setForm({
      title: row.title,
      triggers: row.triggers,
      body: row.body,
      command: row.command ?? "",
      direct: row.direct,
    })
    setOpen(true)
  }

  const submit = () => {
    const payload = {
      title: form.title.trim(),
      triggers: form.triggers,
      body: form.body,
      command: form.command.trim() === "" ? null : form.command.trim(),
      direct: form.direct,
    }
    const done = {
      onSuccess: () => {
        setOpen(false)
        toast.success(editing ? "Saved" : "Added")
      },
      onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
    }
    if (editing) update.mutate({ id: editing.id, ...payload }, done)
    else create.mutate(payload, done)
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button size="sm" onClick={startNew} disabled={locked}>
          <PlusIcon size={14} /> New
        </Button>
      </div>

      {locked ? (
        <EncryptionNotice>
          Quick answers cannot be saved: this gateway has no PERSONALIZATION_KEY set.
        </EncryptionNotice>
      ) : null}

      {isLoading ? <Loading rows={2} /> : null}

      {!isLoading && rows.length === 0 ? (
        <EmptySurface
          icon={ZapIcon}
          title="Nothing saved yet"
          action={
            <Button size="sm" onClick={startNew} disabled={locked}>
              <PlusIcon size={14} /> New quick answer
            </Button>
          }
        >
          Write the trigger phrase exactly as you would type it. A single common word catches more
          than you meant.
        </EmptySurface>
      ) : null}

      {rows.length > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="truncate">{row.title}</span>
                  {row.command ? (
                    <Badge variant="secondary" className="font-mono text-[10px] font-normal">
                      /{row.command}
                    </Badge>
                  ) : null}
                  <Badge variant="outline" className="text-[10px] font-normal">
                    {row.direct ? "answers directly" : "as context"}
                  </Badge>
                  {row.active ? null : (
                    <Badge variant="outline" className="text-[10px] font-normal">
                      off
                    </Badge>
                  )}
                </p>
                <p className="line-clamp-2 text-xs/relaxed text-muted-foreground text-pretty">
                  {row.body}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button size="icon-sm" variant="ghost" title="Edit" onClick={() => startEdit(row)}>
                  <PencilIcon size={14} />
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title={row.active ? "Switch off" : "Switch on"}
                  onClick={() => update.mutate({ id: row.id, active: !row.active })}
                >
                  {row.active ? <BanIcon size={14} /> : <BadgeCheckIcon size={14} />}
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title="Delete"
                  onClick={() => remove.mutate(row.id)}
                  disabled={remove.isPending}
                >
                  <Trash2Icon size={14} />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit quick answer" : "New quick answer"}</DialogTitle>
            <DialogDescription>
              Triggers are comma or newline separated and matched against the whole question.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              value={form.title}
              aria-label="Title"
              placeholder="Title"
              className="text-sm"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
            <Input
              value={form.triggers}
              aria-label="Triggers"
              placeholder="deploy, how do I deploy, release process"
              className="text-sm"
              onChange={(e) => setForm({ ...form, triggers: e.target.value })}
            />
            <Input
              value={form.command}
              aria-label="Slash command"
              placeholder="slash command without the slash (optional)"
              className="font-mono text-xs"
              onChange={(e) => setForm({ ...form, command: e.target.value })}
            />
            <Textarea
              value={form.body}
              rows={7}
              aria-label="Answer"
              placeholder="The answer, in full."
              className="text-sm"
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
            <label className="flex items-start gap-3 rounded-xl border border-border p-3.5">
              <Switch
                checked={form.direct}
                onCheckedChange={(checked) => setForm({ ...form, direct: checked })}
                aria-label="Answer directly"
                className="mt-0.5 shrink-0"
              />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm font-medium">Answer directly</span>
                <span className="block text-xs/relaxed text-muted-foreground text-pretty">
                  On: the answer is returned as the reply, with no model call. Off: it is given to
                  the model as context, so the model can adapt it.
                </span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={submit}
              disabled={!form.title.trim() || !form.body.trim() || create.isPending || update.isPending}
            >
              {editing ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/* ----------------------------------------------------------------- knowledge */

const EMPTY_KNOWLEDGE = { title: "", body: "", keywords: "", scope: "private" as const }

export function KnowledgePanel() {
  const { data, isLoading } = useKnowledge("all")
  const create = useCreateKnowledge()
  const update = useUpdateKnowledge()
  const remove = useDeleteKnowledge()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<KnowledgeEntry | null>(null)
  const [form, setForm] = useState<{
    title: string
    body: string
    keywords: string
    scope: "private" | "shared"
  }>(EMPTY_KNOWLEDGE)

  const rows = data?.entries ?? []
  const locked = !!data && !data.encryptionAvailable

  const startNew = () => {
    setEditing(null)
    setForm(EMPTY_KNOWLEDGE)
    setOpen(true)
  }

  const startEdit = (row: KnowledgeEntry) => {
    setEditing(row)
    setForm({ title: row.title, body: row.body, keywords: row.keywords, scope: row.scope })
    setOpen(true)
  }

  const submit = () => {
    const payload = {
      title: form.title.trim(),
      body: form.body,
      keywords: form.keywords,
      scope: form.scope,
    }
    const done = {
      onSuccess: () => {
        setOpen(false)
        toast.success(editing ? "Saved" : "Added")
      },
      onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
    }
    if (editing) update.mutate({ id: editing.id, ...payload }, done)
    else create.mutate(payload, done)
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button size="sm" onClick={startNew} disabled={locked}>
          <PlusIcon size={14} /> New
        </Button>
      </div>

      {locked ? (
        <EncryptionNotice>
          Knowledge cannot be saved: this gateway has no PERSONALIZATION_KEY set.
        </EncryptionNotice>
      ) : null}

      {isLoading ? <Loading rows={2} /> : null}

      {!isLoading && rows.length === 0 ? (
        <EmptySurface
          icon={BookOpenIcon}
          title="Nothing filed yet"
          action={
            <Button size="sm" onClick={startNew} disabled={locked}>
              <PlusIcon size={14} /> Add an entry
            </Button>
          }
        >
          Use the keywords you would actually type. Up to three entries are used per request.
        </EmptySurface>
      ) : null}

      {rows.length > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="truncate">{row.title}</span>
                  {row.scope === "shared" ? (
                    <Badge variant="secondary" className="gap-1 text-[10px] font-normal">
                      <GlobeIcon size={10} /> shared
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="gap-1 text-[10px] font-normal">
                      <LockIcon size={10} /> private
                    </Badge>
                  )}
                  {row.mine ? null : (
                    <Badge variant="outline" className="text-[10px] font-normal">
                      someone else's
                    </Badge>
                  )}
                </p>
                <p className="line-clamp-3 text-xs/relaxed text-muted-foreground text-pretty">
                  {row.body}
                </p>
                <span className="flex flex-wrap items-center gap-1">
                  {row.keywords
                    .split(/[,\n]/)
                    .map((word) => word.trim())
                    .filter(Boolean)
                    .map((word) => (
                      <Badge
                        key={word}
                        variant="outline"
                        className="font-mono text-[10px] font-normal text-muted-foreground"
                      >
                        {word}
                      </Badge>
                    ))}
                </span>
              </div>
              {row.mine ? (
                <div className="flex shrink-0 items-center gap-1">
                  <Button size="icon-sm" variant="ghost" title="Edit" onClick={() => startEdit(row)}>
                    <PencilIcon size={14} />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title={row.active ? "Switch off" : "Switch on"}
                    onClick={() => update.mutate({ id: row.id, active: !row.active })}
                  >
                    {row.active ? <BanIcon size={14} /> : <BadgeCheckIcon size={14} />}
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title="Delete"
                    onClick={() => remove.mutate(row.id)}
                    disabled={remove.isPending}
                  >
                    <Trash2Icon size={14} />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit entry" : "New entry"}</DialogTitle>
            <DialogDescription>
              A shared entry is offered to every account on this gateway. A private one never leaves
              yours.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              value={form.title}
              aria-label="Title"
              placeholder="Title"
              className="text-sm"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
            <Input
              value={form.keywords}
              aria-label="Keywords"
              placeholder="keywords, comma separated"
              className="text-sm"
              onChange={(e) => setForm({ ...form, keywords: e.target.value })}
            />
            <Textarea
              value={form.body}
              rows={7}
              aria-label="Entry"
              placeholder="The answer, in full."
              className="text-sm"
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
            <label className="flex items-start gap-3 rounded-xl border border-border p-3.5">
              <Switch
                checked={form.scope === "shared"}
                onCheckedChange={(checked) =>
                  setForm({ ...form, scope: checked ? "shared" : "private" })
                }
                aria-label="Share with everyone"
                className="mt-0.5 shrink-0"
              />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block text-sm font-medium">Share with everyone</span>
                <span className="block text-xs/relaxed text-muted-foreground text-pretty">
                  Every account on this gateway can match it. Useful for facts about shared
                  infrastructure; wrong for anything about you.
                </span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={submit}
              disabled={!form.title.trim() || !form.body.trim() || create.isPending || update.isPending}
            >
              {editing ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
