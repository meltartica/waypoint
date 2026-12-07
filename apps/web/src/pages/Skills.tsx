import { useRef, useState } from "react"
import { BookmarkIcon, GlobeIcon, PlusIcon, UploadIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { PageHeaderActions } from "@/components/page-header-actions"
import { CatalogSkillSection, SkillSection } from "@/components/skill-sections"
import { toast } from "@/lib/notify"
import {
  useCreateSkill,
  useDeleteSkill,
  useImportCatalogSkill,
  useSkills,
  useUpdateSkill,
  type CatalogSkill,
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

export default function Skills() {
  const mine = useSkills("mine")
  const library = useSkills("shared")
  const create = useCreateSkill()
  const update = useUpdateSkill()
  const remove = useDeleteSkill()
  const importSkill = useImportCatalogSkill()

  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Skill | null>(null)
  const [content, setContent] = useState("")
  const [isPublic, setIsPublic] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  const rows = mine.data?.skills ?? []
  const shared = library.data?.skills ?? []
  const locked = !!mine.data && !mine.data.encryptionAvailable

  const addShared = (row: Skill) =>
    create.mutate(
      {
        name: row.name,
        description: row.description,
        content: row.content,
        visibility: "private",
      },
      {
        onSuccess: () => toast.success("Added to your skills"),
        onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
      },
    )

  const addCatalog = (skill: CatalogSkill) =>
    importSkill.mutate(
      { source: skill.source, skill: skill.slug },
      {
        onSuccess: () => toast.success(`${skill.name} added to your skills`),
        onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
      },
    )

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
    <div className="space-y-8">
      <PageHeaderActions>
        <Button size="sm" onClick={startNew} disabled={locked}>
          <PlusIcon size={14} /> New skill
        </Button>
      </PageHeaderActions>

      {locked ? (
        <p className="text-xs text-destructive">
          Skills are read-only: PERSONALIZATION_KEY is not set.
        </p>
      ) : null}

      <SkillSection
        title="Saved"
        rows={rows}
        loading={mine.isLoading}
        locked={locked}
        icon={BookmarkIcon}
        emptyTitle="No saved skills"
        emptyDescription="Add your own, or copy one from the library."
        emptyAction={
          <Button size="sm" onClick={startNew} disabled={locked}>
            <PlusIcon size={14} /> New skill
          </Button>
        }
        adding={create.isPending}
        onEdit={startEdit}
        onToggle={(row) => update.mutate({ id: row.id, active: !row.active })}
        onDelete={(row) => remove.mutate(row.id)}
      />

      <SkillSection
        title="Library"
        rows={shared}
        loading={library.isLoading}
        locked={locked}
        icon={GlobeIcon}
        emptyTitle="Nothing shared yet"
        emptyDescription="Public skills from other people will appear here."
        adding={create.isPending}
        onEdit={startEdit}
        onToggle={(row) => update.mutate({ id: row.id, active: !row.active })}
        onDelete={(row) => remove.mutate(row.id)}
        onAdd={addShared}
      />

      <CatalogSkillSection
        title="Popular"
        onAdd={addCatalog}
        adding={importSkill.isPending}
        locked={locked}
      />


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
