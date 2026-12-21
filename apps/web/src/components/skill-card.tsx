/** The two skill cards: one for a row in a personal/shared library, one for a skills.sh result. */
import {
  BadgeCheckIcon,
  BanIcon,
  GlobeIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { CatalogSkill, Skill } from "@/hooks/usePersonalization"

export function SkillCard({
  skill,
  onEdit,
  onToggle,
  onDelete,
  onAdd,
  adding,
  locked,
}: {
  skill: Skill
  onEdit: () => void
  onToggle: () => void
  onDelete: () => void
  onAdd?: () => void
  adding?: boolean
  locked?: boolean
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 transition-all duration-200 animate-in fade-in-0 slide-in-from-bottom-1 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            <span className="truncate">{skill.name}</span>
            {skill.visibility === "public" ? (
              <Badge variant="secondary" className="gap-1 text-[10px] font-normal">
                <GlobeIcon size={10} /> public
              </Badge>
            ) : null}
            {skill.active ? null : (
              <Badge variant="outline" className="text-[10px] font-normal">
                off
              </Badge>
            )}
          </p>
          {skill.description ? (
            <p className="line-clamp-2 text-xs/relaxed text-muted-foreground">{skill.description}</p>
          ) : null}
          <p className="font-mono text-[11px] text-muted-foreground/70">/skill {skill.slug}</p>
        </div>
        {skill.mine ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button size="icon-sm" variant="ghost" title="Edit" onClick={onEdit}>
              <PencilIcon size={14} />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              title={skill.active ? "Switch off" : "Switch on"}
              onClick={onToggle}
            >
              {skill.active ? <BanIcon size={14} /> : <BadgeCheckIcon size={14} />}
            </Button>
            <Button size="icon-sm" variant="ghost" title="Delete" onClick={onDelete}>
              <Trash2Icon size={14} />
            </Button>
          </div>
        ) : onAdd ? (
          <Button size="sm" variant="outline" onClick={onAdd} disabled={adding || locked}>
            <PlusIcon size={14} /> Add
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export function CatalogSkillCard({
  skill,
  onAdd,
  adding,
  locked,
}: {
  skill: CatalogSkill
  onAdd: () => void
  adding?: boolean
  locked?: boolean
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 transition-all duration-200 animate-in fade-in-0 slide-in-from-bottom-1 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            <Badge variant="outline" className="text-[10px] font-normal">
              #{skill.rank}
            </Badge>
            <a
              href={skill.url}
              target="_blank"
              rel="noreferrer"
              className="truncate underline-offset-4 hover:underline"
            >
              {skill.name}
            </a>
          </p>
          <p className="text-xs text-muted-foreground">{skill.source}</p>
          <p className="text-[11px] text-muted-foreground">
            {skill.installs ? `${skill.installs} installs` : "On skills.sh"}
          </p>
        </div>
        {skill.installed ? (
          <Button size="sm" variant="secondary" disabled>
            <BadgeCheckIcon size={14} /> Added
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={onAdd} disabled={adding || locked}>
            <PlusIcon size={14} /> Add
          </Button>
        )}
      </div>
    </div>
  )
}
