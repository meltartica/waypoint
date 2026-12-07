/**
 * One shelf of skills: five cards, then a responsive drawer with the full list and a search box.
 * The drawer is the only place a search lives, which keeps the page itself quiet.
 */
import { useDeferredValue, useMemo, useState, type ReactNode } from "react"
import { ArrowRight, Search, Sparkles, type LucideIcon } from "lucide-react"
import { Section, SectionHeader } from "@/components/section"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { CatalogSkillCard, SkillCard } from "@/components/skill-card"
import { useSkillCatalog, type CatalogSkill, type Skill } from "@/hooks/usePersonalization"

const PREVIEW = 5

/** The console dashboard's tail action: full-width, below the rows, not a control in the heading. */
function ShowMore({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="ghost" size="sm" className="w-full text-muted-foreground" onClick={onClick}>
      Show more
      <ArrowRight className="size-3.5" />
    </Button>
  )
}

function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  return (
    <div className="relative shrink-0">
      <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-9 ps-8"
      />
    </div>
  )
}

export function SkillSection({
  title,
  rows,
  loading,
  locked,
  icon: Icon,
  emptyTitle,
  emptyDescription,
  emptyAction,
  adding,
  onEdit,
  onToggle,
  onDelete,
  onAdd,
}: {
  title: string
  rows: Skill[]
  loading: boolean
  locked: boolean
  icon: LucideIcon
  emptyTitle: string
  emptyDescription: string
  emptyAction?: ReactNode
  adding: boolean
  onEdit: (skill: Skill) => void
  onToggle: (skill: Skill) => void
  onDelete: (skill: Skill) => void
  onAdd?: (skill: Skill) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const deferred = useDeferredValue(search)
  const shown = useMemo(() => {
    const term = deferred.trim().toLowerCase()
    if (!term) return rows
    return rows.filter((row) =>
      `${row.name} ${row.description} ${row.slug}`.toLowerCase().includes(term),
    )
  }, [rows, deferred])

  return (
    <Section className="animate-in fade-in-0 duration-300">
      <SectionHeader title={title} meta={String(rows.length)} />

      {loading ? (
        <div className="grid gap-3 @md/section:grid-cols-2">
          {Array.from({ length: 3 }).map((_, index) => (
            <Skeleton key={index} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon />
            </EmptyMedia>
            <EmptyTitle>{emptyTitle}</EmptyTitle>
            <EmptyDescription>{emptyDescription}</EmptyDescription>
          </EmptyHeader>
          {emptyAction ? <EmptyContent>{emptyAction}</EmptyContent> : null}
        </Empty>
      ) : (
        <div className="grid gap-3 @md/section:grid-cols-2">
          {rows.slice(0, PREVIEW).map((row) => (
            <SkillCard
              key={row.id}
              skill={row}
              adding={adding}
              locked={locked}
              onEdit={() => onEdit(row)}
              onToggle={() => onToggle(row)}
              onDelete={() => onDelete(row)}
              onAdd={row.mine || !onAdd ? undefined : () => onAdd(row)}
            />
          ))}
        </div>
      )}

      {rows.length > PREVIEW ? <ShowMore onClick={() => setOpen(true)} /> : null}

      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="flex h-[min(85dvh,42rem)] flex-col gap-4 overflow-hidden p-5 sm:max-w-3xl">
          <ResponsiveDialogHeader className="shrink-0">
            <ResponsiveDialogTitle>{title}</ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <SearchBox value={search} onChange={setSearch} placeholder={`Search ${title.toLowerCase()}`} />
          <ScrollArea className="min-h-0 flex-1" viewportClassName="pb-2">
            {shown.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Search />
                  </EmptyMedia>
                  <EmptyTitle>No matches</EmptyTitle>
                  <EmptyDescription>Try another search.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {shown.map((row) => (
                  <SkillCard
                    key={row.id}
                    skill={row}
                    adding={adding}
                    locked={locked}
                    onEdit={() => onEdit(row)}
                    onToggle={() => onToggle(row)}
                    onDelete={() => onDelete(row)}
                    onAdd={row.mine || !onAdd ? undefined : () => onAdd(row)}
                  />
                ))}
              </div>
            )}
          </ScrollArea>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </Section>
  )
}

export function CatalogSkillSection({
  title,
  onAdd,
  adding,
  locked,
}: {
  title: string
  onAdd: (skill: CatalogSkill) => void
  adding: boolean
  locked: boolean
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const deferred = useDeferredValue(search)
  const preview = useSkillCatalog("", true)
  const results = useSkillCatalog(deferred, open)
  const rows = preview.data?.skills ?? []
  const found = results.data?.skills ?? []

  return (
    <Section className="animate-in fade-in-0 duration-300">
      <SectionHeader title={title} meta="skills.sh" />

      {preview.isLoading ? (
        <div className="grid gap-3 @md/section:grid-cols-2">
          {Array.from({ length: 3 }).map((_, index) => (
            <Skeleton key={index} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : preview.isError ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Sparkles />
            </EmptyMedia>
            <EmptyTitle>skills.sh is unavailable</EmptyTitle>
            <EmptyDescription>The leaderboard could not be reached.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="outline" onClick={() => void preview.refetch()}>
              Retry
            </Button>
          </EmptyContent>
        </Empty>
      ) : rows.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Sparkles />
            </EmptyMedia>
            <EmptyTitle>Nothing popular yet</EmptyTitle>
            <EmptyDescription>The leaderboard returned no skills.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="grid gap-3 @md/section:grid-cols-2">
          {rows.slice(0, PREVIEW).map((skill) => (
            <CatalogSkillCard
              key={skill.id}
              skill={skill}
              adding={adding}
              locked={locked}
              onAdd={() => onAdd(skill)}
            />
          ))}
        </div>
      )}

      {rows.length > PREVIEW ? <ShowMore onClick={() => setOpen(true)} /> : null}

      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="flex h-[min(85dvh,42rem)] flex-col gap-4 overflow-hidden p-5 sm:max-w-3xl">
          <ResponsiveDialogHeader className="shrink-0">
            <ResponsiveDialogTitle>{title}</ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          <SearchBox value={search} onChange={setSearch} placeholder="Search skills.sh" />
          <ScrollArea className="min-h-0 flex-1" viewportClassName="pb-2">
            {results.isLoading ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {Array.from({ length: 4 }).map((_, index) => (
                  <Skeleton key={index} className="h-24 w-full rounded-xl" />
                ))}
              </div>
            ) : results.isError ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Sparkles />
                  </EmptyMedia>
                  <EmptyTitle>skills.sh is unavailable</EmptyTitle>
                  <EmptyDescription>The search could not be completed.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button size="sm" variant="outline" onClick={() => void results.refetch()}>
                    Retry
                  </Button>
                </EmptyContent>
              </Empty>
            ) : found.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Search />
                  </EmptyMedia>
                  <EmptyTitle>No matches</EmptyTitle>
                  <EmptyDescription>Try another search.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {found.map((skill) => (
                  <CatalogSkillCard
                    key={skill.id}
                    skill={skill}
                    adding={adding}
                    locked={locked}
                    onAdd={() => onAdd(skill)}
                  />
                ))}
              </div>
            )}
          </ScrollArea>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </Section>
  )
}
