import { useId, useState } from "react"
import {
  BadgeCheckIcon,
  BanIcon,
  BookOpenIcon,
  BrainIcon,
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
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import { PageHeaderActions } from "@/components/page-header-actions"
import { useAssistantSettingsTab } from "@/lib/assistant-settings-tab"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import {
  useCreateKnowledge,
  useCreateQuickAnswer,
  useCreateMemory,
  useDeleteKnowledge,
  useDeleteMemory,
  useDeleteQuickAnswer,
  useForgetAllMemories,
  useKnowledge,
  useMemories,
  usePersonalization,
  useQuickAnswers,
  useTones,
  useUpdateKnowledge,
  useUpdateMemory,
  useUpdatePersonalization,
  useUpdateQuickAnswer,
  type KnowledgeEntry,
  type PersonalizationInput,
  type QuickAnswer,
} from "@/hooks/usePersonalization"

/*
 * Personalization.
 *
 * Four tabs rather than four pages because they answer one question - "what does
 * the gateway know about me?" - and someone adjusting their tone is usually one
 * click away from checking what it remembers. A page per surface would put the
 * memory list behind a nav trip from the thing that made it worth checking.
 *
 * Tabs are CONTROLLED and published through `useAssistantSettingsTab`, because
 * Chat deep-links into this page ("Skills and personalization" in the composer
 * menu) and a page that could only open on its first tab would send someone to
 * the wrong half of it.
 *
 * What is deliberately NOT here: a preview of the assembled prompt. The blocks
 * the server sends are an implementation detail that changes as the features do,
 * and a preview would become a second definition of them, drifting quietly. The
 * page describes what each thing does instead, and the request log shows what
 * was actually sent.
 */

/** The four tabs, in the order they are read, and the anchor names for each. */
export const SETTINGS_TABS = ["instructions", "memory", "quick-answers", "knowledge"] as const
export const SETTINGS_ANCHORS: Record<string, string> = {
  instructions: "instructions",
  memory: "memory",
  "quick-answers": "quick-answers",
  knowledge: "knowledge",
}

export function when(value: string | null): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

/** Saving is refused without a server key; say so before the form is filled in. */
export function EncryptionNotice({ children }: { children: React.ReactNode }) {
  return (
    <SectionNote className="border-s-2 border-destructive/50 ps-3 text-destructive">
      {children}
    </SectionNote>
  )
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-3">
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-16 w-full rounded-xl" />
      ))}
    </div>
  )
}

/**
 * One row of a list surface: a `Switch` and a title, with the detail underneath.
 *
 * These were three copies of a label/switch/explanation grid that had drifted
 * apart in padding and gap. Chat renders the same rows from the same piece, so
 * a settings surface cannot look like one design in the console and another in
 * the sidebar.
 */
export function ToggleRow({
  checked,
  onCheckedChange,
  title,
  description,
  disabled,
  className,
}: {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  title: React.ReactNode
  description: React.ReactNode
  disabled?: boolean
  className?: string
}) {
  return (
    <label
      className={cn(
        "flex items-start gap-3 rounded-xl border border-border bg-card p-3.5 transition-colors has-data-[state=checked]:border-border",
        disabled ? "opacity-60" : "hover:border-ring/40",
        className,
      )}
    >
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        aria-label={typeof title === "string" ? title : undefined}
        className="mt-0.5 shrink-0"
      />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs/relaxed text-muted-foreground text-pretty">{description}</span>
      </span>
    </label>
  )
}

export function EmptySurface({
  icon: Icon,
  title,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>
  title: string
  children: React.ReactNode
}) {
  /*
   * The box is centred and narrow rather than full-bleed.
   *
   * These tabs are mostly empty until they are used, and a dashed rectangle
   * spanning a wide page drew more attention than the one sentence inside it:
   * the border was the loudest thing on the screen. `max-w-md` here (instead of
   * only on the paragraph) keeps the block the size of its own contents.
   */
  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-center gap-2 rounded-xl border border-dashed border-border px-6 py-8 text-center">
      <Icon className="size-5 text-muted-foreground/70" aria-hidden />
      <p className="text-sm font-medium">{title}</p>
      <p className="text-xs/relaxed text-muted-foreground text-pretty">{children}</p>
    </div>
  )
}

/**
 * A field that treats empty as "not set".
 *
 * Clearing the box sends `null`, which the server reads as "remove this" rather
 * than "store an empty string" - the two are different things in a prompt, and
 * an empty string would render a sentence about a person with no name in it.
 *
 * The width is a parameter because the same control is a name box and a long
 * paragraph in one form; a fixed `max-w-md` made the short fields correct and
 * the long ones look like they had been cut short by mistake.
 */
export function Field({
  label,
  hint,
  value,
  onChange,
  placeholder,
  multiline = false,
  rows = 3,
  disabled = false,
  className,
}: {
  label: string
  hint?: string
  value: string
  onChange: (next: string | null) => void
  placeholder?: string
  multiline?: boolean
  rows?: number
  disabled?: boolean
  className?: string
}) {
  const id = useId()
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id} className="text-sm font-medium">
        {label}
      </Label>
      {multiline ? (
        <Textarea
          id={id}
          value={value}
          rows={rows}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
          className="text-sm"
        />
      ) : (
        <Input
          id={id}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
          className="text-sm"
        />
      )}
      {hint ? <p className="text-xs/relaxed text-muted-foreground text-pretty">{hint}</p> : null}
    </div>
  )
}

function InstructionsTab() {
  const { data, isLoading } = usePersonalization()
  const { data: tones = [] } = useTones()
  const save = useUpdatePersonalization()
  const [draft, setDraft] = useState<PersonalizationInput>({})

  const dirty = Object.keys(draft).length > 0
  const locked = !!data && !data.encryptionAvailable

  /* An unset draft field shows the stored value; a field the person touched
   * shows theirs, even when they emptied it (which is `null`, not `undefined`). */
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
      onError: (err: any) =>
        toast.error(err.response?.data?.error?.message ?? err.message),
    })
  }

  if (isLoading) return <Loading rows={4} />

  return (
    <div className="space-y-6">
      <Section>
        <SectionHeader
          title="Custom instructions"
          description="Carried into every request, before anything else. This is the place for what should always be true, not for what is true of one conversation."
        />
        <div className="space-y-4">
          <ToggleRow
            checked={shown.enabled}
            disabled={locked}
            onCheckedChange={(checked) => set({ enabled: checked })}
            title="Use my personalization"
            description="When this is off, nothing on this page reaches a model: no instructions, no memory, no knowledge and no tone. Saved answers still work, because those replace the model rather than prompt it."
          />

          {locked ? (
            <EncryptionNotice>
              Saving is disabled: this gateway has no PERSONALIZATION_KEY set, so none of this
              could be encrypted at rest.
            </EncryptionNotice>
          ) : null}

          {/*
            Two columns of short fields, then the two paragraphs full width: the
            nickname and occupation are one line each and reading them stacked at
            the far left of a wide page left the whole right half empty.
          */}
          <div className="grid max-w-2xl gap-4 @md/section:grid-cols-2">
            <Field
              label="Nickname"
              hint="What the assistant should call you."
              value={shown.nickname ?? ""}
              placeholder="Win"
              disabled={locked}
              onChange={(v) => set({ nickname: v })}
            />
            <Field
              label="Occupation"
              hint="A few words. It sets the register more than the content."
              value={shown.occupation ?? ""}
              placeholder="Software engineer"
              disabled={locked}
              onChange={(v) => set({ occupation: v })}
            />
          </div>

          <div className="space-y-4">
            <Field
              label="More about you"
              multiline
              rows={3}
              hint="Anything that changes how an answer should be pitched: where you are, what you already know, what you are working on."
              value={shown.moreInfo ?? ""}
              placeholder="Based in the UK. Comfortable with TypeScript and Postgres; new to Kubernetes."
              disabled={locked}
              onChange={(v) => set({ moreInfo: v })}
            />
            <Field
              label="Custom instructions"
              multiline
              rows={5}
              hint="Standing instructions, in your own words. Kept word for word."
              value={shown.customInstructions ?? ""}
              placeholder="Keep answers short unless I ask for depth. Show the command before explaining it."
              disabled={locked}
              onChange={(v) => set({ customInstructions: v })}
            />
          </div>
        </div>
      </Section>

      <Section>
        <SectionHeader
          title="Style and tone"
          description="One preset at a time. It is stored as the preset, not as its wording, so a preset can be improved without rewriting what you saved."
        />
        {/*
         * A list of rows, not a select: each preset carries a hint, and the hint
         * is the only thing that tells "Candid" from "Cynical" at a glance. It
         * spans the section width and the rows are wider than they were, because
         * seven two-line rows in a narrow column read as a wall rather than as a
         * set of choices.
         */}
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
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
                  "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors disabled:opacity-60",
                  selected ? "bg-accent/40" : "hover:bg-accent/50",
                )}
              >
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-sm font-medium">{tone.label}</span>
                  <span className="block text-xs/relaxed text-muted-foreground">{tone.hint}</span>
                </span>
                {selected ? (
                  <CheckIcon className="size-4 shrink-0 text-foreground" aria-hidden />
                ) : null}
              </button>
            )
          })}
        </div>
      </Section>

      {dirty ? (
        <div className="pointer-events-none sticky bottom-2 z-10 flex justify-center">
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-border bg-card/95 py-1.5 ps-4 pe-1.5 shadow-lg backdrop-blur">
            <span className="text-xs text-muted-foreground">Unsaved changes</span>
            <Button
              size="sm"
              className="rounded-full"
              onClick={commit}
              disabled={save.isPending || locked}
            >
              Save
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="rounded-full"
              onClick={() => setDraft({})}
            >
              Discard
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------- memory */

function MemoryTab() {
  const { data, isLoading } = useMemories()
  const add = useCreateMemory()
  const update = useUpdateMemory()
  const remove = useDeleteMemory()
  const forgetAll = useForgetAllMemories()
  const [text, setText] = useState("")
  const [confirming, setConfirming] = useState(false)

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
    <div className="space-y-6">
      <Section>
        <SectionHeader
          title="Memory"
          description="Facts worth carrying between conversations. Each one is a row, so a fact that stops being true can be switched off or deleted without rewriting the rest."
          meta={rows.length > 0 ? `${rows.length} saved` : undefined}
          actions={
            rows.length > 0 ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirming(true)}
                disabled={forgetAll.isPending}
              >
                <Trash2Icon size={14} /> Delete all
              </Button>
            ) : undefined
          }
        />

        {locked ? (
          <EncryptionNotice>
            Memory cannot be saved: this gateway has no PERSONALIZATION_KEY set, so a memory
            could not be encrypted at rest.
          </EncryptionNotice>
        ) : null}

        <div className="flex items-center gap-2">
          <Input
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
            className="max-w-xl text-sm"
          />
          <Button
            className="shrink-0"
            onClick={submit}
            disabled={locked || !text.trim() || add.isPending}
          >
            <PlusIcon size={14} /> Remember
          </Button>
        </div>

        {isLoading ? <Loading /> : null}

        {!isLoading && rows.length === 0 ? (
          <EmptySurface icon={BrainIcon} title="Nothing remembered yet">
            The assistant saves here only when asked to. Everything on this tab is editable: a
            fact that stops being true can be switched off instead of deleted.
          </EmptySurface>
        ) : null}

        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start gap-3 px-3.5 py-3">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm/relaxed text-pretty">{row.content}</p>
                <p className="text-[11px] text-muted-foreground">
                  {row.source === "chat" ? "Saved from a chat" : "Added by you"} · {when(row.createdAt)}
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
      </Section>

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

function QuickAnswersTab() {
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
    <div className="space-y-6">
      <Section>
        <SectionHeader
          title="Quick answers"
          description="Answers you have already settled. A question whose wording matches the triggers is answered from here instead of from a model, which costs nothing and cannot drift."
          meta={rows.length > 0 ? `${rows.length} saved` : undefined}
          actions={
            <Button size="sm" onClick={startNew} disabled={locked}>
              <PlusIcon size={14} /> New answer
            </Button>
          }
        />

        {locked ? (
          <EncryptionNotice>
            Quick answers cannot be saved: this gateway has no PERSONALIZATION_KEY set.
          </EncryptionNotice>
        ) : null}

        {isLoading ? <Loading /> : null}

        {!isLoading && rows.length === 0 ? (
          <EmptySurface icon={ZapIcon} title="Nothing saved yet">
            Answers are matched by the trigger phrases you write, so keep them specific: a single
            common word will catch more than you meant.
          </EmptySurface>
        ) : null}

        <div className="grid gap-3 @md/section:grid-cols-2">
          {rows.map((row) => (
            <div key={row.id} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1.5">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span className="truncate">{row.title}</span>
                    {row.command ? (
                      <Badge variant="secondary" className="font-mono text-[10px] font-normal">
                        /{row.command}
                      </Badge>
                    ) : null}
                    {row.direct ? (
                      <Badge variant="outline" className="text-[10px] font-normal">
                        answers directly
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[10px] font-normal">
                        as context
                      </Badge>
                    )}
                    {row.active ? null : (
                      <Badge variant="outline" className="text-[10px] font-normal">
                        off
                      </Badge>
                    )}
                  </p>
                  <p className="line-clamp-3 text-xs/relaxed text-muted-foreground text-pretty">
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
              </div>
              {/* The counters sit on their own baseline at the foot of the card,
                  so two cards in a row line up whether or not one was ever used. */}
              <p className="mt-auto border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                {row.uses > 0 ? `Used ${row.uses} time${row.uses === 1 ? "" : "s"}` : "Never used"}
                {row.lastUsed ? ` · last ${when(row.lastUsed)}` : ""}
              </p>
            </div>
          ))}
        </div>
      </Section>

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
              className="h-8 text-sm"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
            <Input
              value={form.triggers}
              aria-label="Triggers"
              placeholder="deploy, how do I deploy, release process"
              className="h-8 text-sm"
              onChange={(e) => setForm({ ...form, triggers: e.target.value })}
            />
            <Input
              value={form.command}
              aria-label="Slash command"
              placeholder="slash command without the slash (optional)"
              className="h-8 font-mono text-xs"
              onChange={(e) => setForm({ ...form, command: e.target.value })}
            />
            <Textarea
              value={form.body}
              rows={8}
              aria-label="Answer"
              placeholder="The answer, in full."
              className="text-sm"
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
            <label className="flex items-start gap-3 rounded-lg border border-border p-3">
              <Switch
                checked={form.direct}
                onCheckedChange={(checked) => setForm({ ...form, direct: checked })}
                aria-label="Answer directly"
              />
              <span className="min-w-0 space-y-1">
                <span className="block text-sm font-medium">Answer directly</span>
                <span className="block text-xs text-muted-foreground">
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

/* ---------------------------------------------------------------- knowledge */

const EMPTY_KNOWLEDGE = { title: "", body: "", keywords: "", scope: "private" as const }

function KnowledgeTab() {
  const [scope, setScope] = useState<"all" | "mine">("all")
  const { data, isLoading } = useKnowledge(scope)
  const create = useCreateKnowledge()
  const update = useUpdateKnowledge()
  const remove = useDeleteKnowledge()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<KnowledgeEntry | null>(null)
  const [form, setForm] = useState<{ title: string; body: string; keywords: string; scope: "private" | "shared" }>(
    EMPTY_KNOWLEDGE,
  )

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
    <div className="space-y-6">
      <Section>
        <SectionHeader
          title="Knowledge"
          description="Answers you have already settled, kept as reference rather than as a reply. Where a quick answer replaces the model, a knowledge entry is handed to it so it can use your facts instead of working them out again."
          meta={`${rows.length} entr${rows.length === 1 ? "y" : "ies"}`}
          actions={
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant={scope === "all" ? "secondary" : "outline"}
                onClick={() => setScope("all")}
              >
                All
              </Button>
              <Button
                size="sm"
                variant={scope === "mine" ? "secondary" : "outline"}
                onClick={() => setScope("mine")}
              >
                Mine
              </Button>
              <Button size="sm" onClick={startNew} disabled={locked}>
                <PlusIcon size={14} /> New entry
              </Button>
            </div>
          }
        />

        {locked ? (
          <EncryptionNotice>
            Knowledge cannot be saved: this gateway has no PERSONALIZATION_KEY set.
          </EncryptionNotice>
        ) : null}

        {isLoading ? <Loading /> : null}

        {!isLoading && rows.length === 0 ? (
          <EmptySurface icon={BookOpenIcon} title="Nothing filed yet">
            Keywords are matched as whole words against the question, and up to three entries are
            used per request, so write the keyword you would actually type.
          </EmptySurface>
        ) : null}

        <div className="grid gap-3 @md/section:grid-cols-2">
          {rows.map((row) => (
            <div key={row.id} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1.5">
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
                    {row.active ? null : (
                      <Badge variant="outline" className="text-[10px] font-normal">
                        off
                      </Badge>
                    )}
                  </p>
                  <p className="line-clamp-4 text-xs/relaxed text-muted-foreground text-pretty">
                    {row.body}
                  </p>
                </div>
                {/*
                 * Someone else's shared entry is readable and copyable but not
                 * editable: the write routes are scoped to the owner, so offering
                 * the buttons would only produce a 404.
                 */}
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
              </div>
              <div className="mt-auto flex items-center justify-between gap-3 border-t border-border/60 pt-2">
                {/*
                 * Keywords read as tags, not as a sentence: they are what the
                 * matcher looks for, and a comma-separated run in body text hid
                 * that they are a list you can plant several of.
                 */}
                <span className="flex min-w-0 flex-wrap items-center gap-1">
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
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {when(row.updatedAt)}
                </span>
              </div>
            </div>
          ))}
        </div>
      </Section>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit entry" : "New entry"}</DialogTitle>
            <DialogDescription>
              A shared entry is offered to every account on this gateway. A private one never
              leaves yours.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              value={form.title}
              aria-label="Title"
              placeholder="Title"
              className="h-8 text-sm"
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
            <Input
              value={form.keywords}
              aria-label="Keywords"
              placeholder="keywords, comma separated"
              className="h-8 text-sm"
              onChange={(e) => setForm({ ...form, keywords: e.target.value })}
            />
            <Textarea
              value={form.body}
              rows={8}
              aria-label="Entry"
              placeholder="The answer, in full."
              className="text-sm"
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
            <label className="flex items-start gap-3 rounded-lg border border-border p-3">
              <Switch
                checked={form.scope === "shared"}
                onCheckedChange={(checked) => setForm({ ...form, scope: checked ? "shared" : "private" })}
                aria-label="Share with everyone"
              />
              <span className="min-w-0 space-y-1">
                <span className="block text-sm font-medium">Share with everyone</span>
                <span className="block text-xs text-muted-foreground">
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

/* --------------------------------------------------------------------- page */

export default function Personalization() {
  const [tab, setTab] = useAssistantSettingsTab()

  return (
    <div className="space-y-6">
      <PageHeaderActions>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <SparklesIcon size={13} aria-hidden />
          Stored encrypted, and read only when answering you
        </span>
      </PageHeaderActions>

      <Tabs value={tab} onValueChange={setTab} className="gap-6">
        <TabsList className="h-auto flex-wrap justify-start gap-1 p-1 group-data-horizontal/tabs:h-auto">
          <TabsTrigger value="instructions" className="h-7 flex-none px-3">
            Instructions
          </TabsTrigger>
          <TabsTrigger value="memory" className="h-7 flex-none px-3">
            Memory
          </TabsTrigger>
          <TabsTrigger value="quick-answers" className="h-7 flex-none px-3">
            Quick answers
          </TabsTrigger>
          <TabsTrigger value="knowledge" className="h-7 flex-none px-3">
            Knowledge
          </TabsTrigger>
        </TabsList>

        <TabsContent value="instructions" className="focus-visible:outline-none">
          <InstructionsTab />
        </TabsContent>
        <TabsContent value="memory" className="focus-visible:outline-none">
          <MemoryTab />
        </TabsContent>
        <TabsContent value="quick-answers" className="focus-visible:outline-none">
          <QuickAnswersTab />
        </TabsContent>
        <TabsContent value="knowledge" className="focus-visible:outline-none">
          <KnowledgeTab />
        </TabsContent>
      </Tabs>
    </div>
  )
}
