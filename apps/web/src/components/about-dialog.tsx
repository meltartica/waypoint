"use client"

import * as React from "react"

import shadcnMark from "@/assets/brand/shadcn.png"
import xiaomiMark from "@/assets/logo/xiaomi.svg?raw"
import { GithubMark, ModelsDevMark, OmniRouteMark } from "@/components/brand-marks"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import {
  commitUrlFor,
  formatBuildDate,
  githubAvatarFor,
  githubProfileFor,
  markSize,
  MODEL_GROUPS,
} from "@/lib/about"
import { cn } from "@/lib/utils"
import { DeepSeek, LobeHub, Meta, XiaomiMiMo, Zhipu, type IconType } from "@lobehub/icons"
import { ArrowUpRightIcon, SparklesIcon } from "lucide-react"

/**
 * Icons are looked up by the id they are exported under in `@lobehub/icons`
 * (base export = mono, see the package's `toc`). A mark that resolves to
 * nothing falls back to a neutral sparkle, so an unknown or renamed id
 * degrades instead of crashing the dialog.
 */
const BRAND_ICONS: Record<string, IconType> = {
  DeepSeek,
  LobeHub,
  Meta,
  XiaomiMiMo,
  Zhipu,
}

/** Raster marks this repo ships, for brands the icon package lacks. */
const BRAND_ASSETS: Record<string, string> = {
  "shadcn/ui": shadcnMark,
}

/**
 * Marks this repo ships as an SVG file, injected as markup rather than loaded
 * through `<img>`. An image resolves `currentColor` to black, so the file paints
 * a black glyph on the dark theme no matter what color the element carries;
 * inlined, it inherits `color` exactly like the `@lobehub/icons` marks. Xiaomi
 * is the one brand the icon package has no entry for (it carries `XiaomiMiMo`,
 * which is what the MiMo rows use).
 */
const BRAND_SVGS: Record<string, string> = {
  Xiaomi: xiaomiMark,
}

/** Marks drawn inline in `currentColor`, for the same reason. */
const BRAND_MARKS: Record<
  string,
  (props: { size?: number; className?: string }) => React.ReactElement
> = {
  "models.dev": ModelsDevMark,
  OmniRoute: OmniRouteMark,
}

/** The projects this build genuinely leans on, each with what it provides. */
const CREDITS = [
  {
    name: "models.dev",
    mark: "models.dev",
    href: "https://models.dev",
    note: "Model pricing, metadata, and logos",
  },
  {
    name: "Lobe Icons",
    mark: "LobeHub",
    href: "https://lobehub.com/icons",
    note: "Provider and model icons",
  },
  {
    name: "shadcn/ui",
    mark: "shadcn/ui",
    href: "https://ui.shadcn.com",
    note: "Console and chat UI components",
  },
  {
    name: "OmniRoute",
    mark: "OmniRoute",
    href: "https://github.com/diegosouzapw/OmniRoute",
    note: "Provider, OAuth, and quota reference",
  },
]

function Glyph({
  mark,
  size = 16,
  className,
}: {
  mark: string | null
  size?: number
  className?: string
}) {
  const px = markSize(mark, size)
  const svg = mark ? BRAND_SVGS[mark] : undefined
  if (svg) {
    return (
      <span
        aria-hidden
        style={{ width: px, height: px }}
        className={cn(
          "inline-flex shrink-0 items-center justify-center text-foreground/80",
          "[&>svg]:block [&>svg]:h-full [&>svg]:w-full",
          className
        )}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    )
  }
  const asset = mark ? BRAND_ASSETS[mark] : undefined
  if (asset) {
    return (
      <img
        src={asset}
        alt=""
        aria-hidden
        width={px}
        height={px}
        className={cn("shrink-0 object-contain", className)}
      />
    )
  }
  const Mark = mark ? BRAND_MARKS[mark] : undefined
  if (Mark) {
    return <Mark size={px} className={cn("text-foreground/80", className)} />
  }
  const Icon = mark ? BRAND_ICONS[mark] : undefined
  if (!Icon) {
    return (
      <SparklesIcon
        style={{ width: px, height: px }}
        className={cn("shrink-0 text-muted-foreground", className)}
      />
    )
  }
  return <Icon size={px} className={cn("shrink-0 text-foreground/80", className)} />
}

/**
 * One build fact. Every value is set in the same face and size, the commit hash
 * included: a monospace hash beside a proportional version and date made one
 * cell of a four-cell row read as a different kind of thing.
 */
function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[11px] tracking-wide text-muted-foreground uppercase">{label}</span>
      <span className="truncate text-sm">{value}</span>
    </div>
  )
}

/** One build contact: the origin remote and the maintainer, side by side. */
function ContactCard({
  href,
  icon,
  label,
  value,
}: {
  href: string
  icon: React.ReactNode
  label: string
  value: string
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="group flex min-w-0 items-center gap-3 rounded-xl bg-background/40 px-3 py-2 ring-1 ring-foreground/10 ring-inset transition-colors hover:bg-foreground/5"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-foreground/5 text-foreground/80 ring-1 ring-foreground/10">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[11px] tracking-wide text-muted-foreground uppercase">{label}</span>
        <span className="truncate text-xs font-medium">{value}</span>
      </span>
      <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
    </a>
  )
}

/** Clicking the email inside the maintainer card copies it without leaving the dialog. */
function CopyEmailButton({ email }: { email: string }) {
  const [copied, setCopied] = React.useState(false)
  const copy = (event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    void navigator.clipboard.writeText(email).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <HoverCard>
      <HoverCardTrigger
        render={
          <button
            type="button"
            onClick={copy}
            aria-label={`Copy email ${email}`}
            className="min-w-0 truncate rounded px-1 py-0.5 text-[11px] text-muted-foreground underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground"
          />
        }
      >
        {copied ? "Copied" : email}
      </HoverCardTrigger>
      <HoverCardContent side="top" className="w-auto px-2 py-1 text-xs">
        {copied ? "Copied" : "Click to copy email"}
      </HoverCardContent>
    </HoverCard>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  )
}

/**
 * Everything below the header is real build data: the version, the commit count
 * and SHA, the origin remote and the module list are gathered by the
 * `waypoint:about-manifest` plugin in vite.config.ts at build time.
 */
export function AboutDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const about = __WAYPOINT_ABOUT__
  const author = about.author
  const builtLabel = formatBuildDate(about.generatedAt)
  const commitUrl = commitUrlFor(about.repository, about.sha)
  const profileUrl = githubProfileFor(about.repository)
  const avatarUrl = githubAvatarFor(about.repository)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>About Waypoint</DialogTitle>
          <DialogDescription>
            An LLM gateway that speaks the API protocols your tools already speak, on one normalized
            core. This is what this exact build was made of.
          </DialogDescription>
        </DialogHeader>

        {/* The viewport, not the dialog, carries the scroll: the grid row is the
            only thing with a definite height here. The horizontal padding is on
            the INNER column rather than the viewport: a ring is drawn outside
            the border box, so a card sitting flush against a padded-but-clipped
            viewport loses its ring on that edge and reads as cut off. */}
        <ScrollArea className="min-h-0 pr-3">
          <div className="flex flex-col gap-6 px-1 pb-1">
            <div className="rounded-xl bg-card p-3 ring-1 ring-foreground/10 ring-inset">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Fact label="Version" value={about.version} />
                <Fact label="Commits" value={about.commits.toLocaleString()} />
                <Fact
                  label="Commit"
                  value={
                    about.sha === "unknown" ? (
                      "-"
                    ) : (
                      <a
                        href={commitUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="underline underline-offset-3 hover:text-primary"
                      >
                        {about.sha}
                      </a>
                    )
                  }
                />
                <Fact label="Built" value={builtLabel} />
              </div>
              {/*
                `mt-3` as well as `pt-3`: the rule had padding below it and none
                above, so it sat flush against the facts row while the card's own
                `p-3` left 12px at the top. The gap above a divider has to match
                the gap below it, or the facts read as cramped against the line.
              */}
              <div className="mt-3 grid gap-2 border-t pt-3 sm:grid-cols-2">
                <ContactCard
                  href={about.repository}
                  icon={<GithubMark className="size-4" />}
                  label="Repository"
                  value={about.repository.replace(/^https?:\/\/(www\.)?/, "")}
                />
                {author ? (
                  <a
                    href={profileUrl ?? about.repository}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex min-w-0 items-center gap-3 rounded-xl bg-background/40 px-3 py-2 ring-1 ring-foreground/10 ring-inset transition-colors hover:bg-foreground/5"
                  >
                    <span className="size-8 shrink-0 overflow-hidden rounded-lg bg-foreground/5 ring-1 ring-foreground/10">
                      {avatarUrl ? (
                        <img src={avatarUrl} alt="" className="size-8 object-cover" />
                      ) : (
                        <GithubMark className="size-4 m-2" />
                      )}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-[11px] tracking-wide text-muted-foreground uppercase">
                        Maintainer
                      </span>
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate text-xs font-medium">{author.name}</span>
                        {author.email ? <CopyEmailButton email={author.email} /> : null}
                      </span>
                    </span>
                    <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                  </a>
                ) : null}
              </div>
            </div>

            <Section title="Project Built With">
              <div className="grid gap-2 sm:grid-cols-2">
                {MODEL_GROUPS.map((group) => (
                  <Card key={group.company} size="sm" className="gap-2 py-3">
                    <CardHeader className="flex flex-row items-center gap-2">
                      <Glyph mark={group.mark} />
                      <CardTitle className="text-sm">{group.company}</CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-1">
                      {group.models.map((model) => (
                        <div
                          key={model.name}
                          className="flex items-center gap-2 text-xs text-muted-foreground"
                        >
                          {model.mark ? <Glyph mark={model.mark} /> : null}
                          <span className="truncate">{model.name}</span>
                        </div>
                      ))}
                    </CardContent>
                  </Card>
                ))}
              </div>
            </Section>

            <Section title="Special Thanks To">
              <div className="grid gap-2 sm:grid-cols-2">
                {CREDITS.map((credit) => (
                  <a
                    key={credit.name}
                    href={credit.href}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex min-w-0 items-center gap-3 rounded-xl px-3 py-2 ring-1 ring-foreground/10 ring-inset transition-colors hover:bg-foreground/5"
                  >
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-foreground/5 ring-1 ring-foreground/10">
                      <Glyph mark={credit.mark} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-xs font-medium">{credit.name}</span>
                      <span className="truncate text-[11px] text-muted-foreground">
                        {credit.note}
                      </span>
                    </span>
                    <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                  </a>
                ))}
              </div>
            </Section>

            <Section title={`Modules (${about.moduleCount})`}>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                {about.modules.map((module) => (
                  <div
                    key={`${module.name}@${module.version}`}
                    className="flex min-w-0 items-baseline justify-between gap-2"
                  >
                    <span
                      className="truncate font-mono text-[11px] text-foreground/90"
                      title={`${module.name} (${module.workspaces.join(", ")})`}
                    >
                      {module.name}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {module.version}
                    </span>
                  </div>
                ))}
              </div>
            </Section>
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
