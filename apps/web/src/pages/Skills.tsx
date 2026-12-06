import { useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import {
  BadgeCheckIcon,
  BanIcon,
  BookOpenIcon,
  GlobeIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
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
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Textarea } from "@/components/ui/textarea"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import { PageHeaderActions } from "@/components/page-header-actions"
import { toast } from "@/lib/notify"
import {
  useCreateSkill,
  useDeleteSkill,
  useSkills,
  useUpdateSkill,
  type Skill,
} from "@/hooks/usePersonalization"

/*
 * Skills.
 *
 * A skill is a SKILL.md document: YAML front matter with a name and description,
 * then instructions. The gateway does not invent a format of its own, because the
 * point of the standard is that the same file works in other agents - the
 * document is what gets pasted in, and what gets read back out.
 *
 * The document is the source of truth for the name. The API derives it from the
 * front matter when the body does not carry one, so the form asks for the file
 * and not for four fields that must agree with it. `slug` is assigned by the
 * server for `/skill <slug>`, which is the only thing the model needs in order
 * to load one.
 *
 * Visibility is the one control that leaves the account. A public skill is
 * readable by every account on this gateway, which is what "so it can also be
 * used in other agents" costs, and why it is off by default.
 */

const EXAMPLE = `---
name: release-notes
description: Turn a list of merged commits into release notes
---

# Release notes

Group the commits by area, lead with the change a reader would notice,
and keep behaviour changes above internal refactors.
`

function when(value: string | null): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

export default function Skills() {
  const [scope, setScope] = useState<"all" | "mine">("all")
  const { data, isLoading } = useSkills(scope)
  const create = useCreateSkill()
  const update = useUpdateSkill()
  const remove = useDeleteSkill()

  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Skill | null>(null)
  const [content, setContent] = useState("")
  const [isPublic, setIsPublic] = useState(false)
  const [search, setSearch] = useState("")
  const fileInput = useRef<HTMLInputElement>(null)

  const rows = data?.skills ?? []
  const locked = !!data && !data.encryptionAvailable

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return rows
    return rows.filter(
      (row) =>
        row.name.toLowerCase().includes(term) ||
        row.description.toLowerCase().includes(term) ||
        row.slug.toLowerCase().includes(term),
    )
  }, [rows, search])

  const startNew = () => {
    setEditing(null)
    setContent("")
    setIsPublic(false)
    setOpen(true)
  }

  const startEdit = (row: Skill) => {
    setEditing(row)
    setContent(row.content)
    setIsPublic(row.visibility === "public")
    setOpen(true)
  }

  const submit = () => {
    const payload = { content, visibility: isPublic ? ("public" as const) : ("private" as const) }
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

  const readFile = (file: File) => {
    file.text().then(
      (text) => setContent(text),
      () => toast.error("That file could not be read."),
    )
  }

  return (
    <div className="space-y-6">
      <PageHeaderActions>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <BookOpenIcon size={13} aria-hidden />
          SKILL.md documents, loaded only when a request asks for one
        </span>
      </PageHeaderActions>

      <Section>
        <SectionHeader
          title="Skills"
          description="Loadable instructions for a specific kind of task. Listed by name; the document is pulled in only when a request needs it."
          meta={`${shown.length} of ${rows.length}`}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Search skills"
                placeholder="Search"
                className="h-8 w-40 text-xs"
              />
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
                <PlusIcon size={14} /> New skill
              </Button>
            </div>
          }
        />

        {locked ? (
          <SectionNote className="text-destructive">
            Skills cannot be saved: this gateway has no PERSONALIZATION_KEY set, so a skill
            document could not be encrypted at rest.
          </SectionNote>
        ) : null}

        {isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-20 w-full rounded-xl" />
            ))}
          </div>
        ) : null}

        {!isLoading && rows.length === 0 ? (
          <Empty className="w-full border">
            <EmptyHeader>
              <EmptyTitle>No skills yet</EmptyTitle>
              <EmptyDescription>
                A skill is a markdown document with a name and a description in its front matter: the
                same file works in any agent that reads SKILL.md, which is the reason to keep to that
                format rather than invent a shape here.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}

        {!isLoading && rows.length > 0 && shown.length === 0 ? (
          <Empty className="w-full border p-4">
            <EmptyHeader>
              <EmptyTitle>No skill matches "{search.trim()}".</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : null}

        <div className="grid gap-3 @md/section:grid-cols-2">
          {shown.map((row) => (
            <div key={row.id} className="rounded-xl border border-border bg-card p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span className="truncate">{row.name}</span>
                    {row.visibility === "public" ? (
                      <Badge variant="secondary" className="gap-1 text-[10px] font-normal">
                        <GlobeIcon size={10} /> public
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
                  {row.description ? (
                    <p className="line-clamp-2 text-xs/relaxed text-muted-foreground">
                      {row.description}
                    </p>
                  ) : (
                    <p className="text-xs/relaxed text-muted-foreground">
                      No description, so the index shows only the name.
                    </p>
                  )}
                  <p className="text-[11px] text-muted-foreground">
                    <span className="font-mono">/skill {row.slug}</span>
                    {row.usedCount > 0
                      ? ` · loaded ${row.usedCount} time${row.usedCount === 1 ? "" : "s"}${row.lastUsed ? `, last ${when(row.lastUsed)}` : ""}`
                      : " · never loaded"}
                  </p>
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
              </div>
            </div>
          ))}
        </div>
      </Section>

      <Section>
        <SectionHeader
          title="Asking for one"
          description="Ask in Chat and it loads the one that fits, or name it with /skill <slug>."
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" render={<Link to="/" />}>
            Draft one in Chat
          </Button>
          <SectionNote className="max-w-xl">
            In Chat, a question about scheduling loads the built-in <span className="font-mono">scheduled-tasks</span>{" "}
            skill, and <span className="font-mono">/skill &lt;slug&gt;</span> loads any skill here by name.
          </SectionNote>
        </div>
      </Section>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit skill" : "New skill"}</DialogTitle>
            <DialogDescription>
              Paste a SKILL.md document, or upload one. The name and description are read from its
              front matter when the document has them.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Textarea
              value={content}
              rows={14}
              aria-label="Skill document"
              placeholder={EXAMPLE}
              className="font-mono text-xs"
              onChange={(e) => setContent(e.target.value)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInput}
                type="file"
                accept=".md,.markdown,.txt,text/markdown,text/plain"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file) readFile(file)
                  e.target.value = ""
                }}
              />
              <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                <UploadIcon size={14} /> Upload a file
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setContent(EXAMPLE)}
                disabled={content.trim().length > 0}
              >
                Use the example
              </Button>
            </div>
            <label className="flex items-start gap-3 rounded-lg border border-border p-3">
              <Switch
                checked={isPublic}
                onCheckedChange={setIsPublic}
                aria-label="Make this skill public"
              />
              <span className="min-w-0 space-y-1">
                <span className="block text-sm font-medium">Anyone on this gateway can use it</span>
                <span className="block text-xs text-muted-foreground">
                  A public skill appears in every account's list and can be loaded by their
                  requests. Your own skill wins if two share a name.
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
              disabled={!content.trim() || create.isPending || update.isPending}
            >
              {editing ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
