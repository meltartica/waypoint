"use client"

import * as React from "react"

import shadcnMark from "@/assets/brand/shadcn.png"
import xiaomiMark from "@/assets/logo/xiaomi.svg"
import xiaomiWordmark from "@/assets/logo/xiaomi-wordmark.svg"
import { GithubMark, ModelsDevMark, OmniRouteMark } from "@/components/brand-marks"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { DeepSeek, LobeHub, Meta, XiaomiMiMo, Zhipu, type IconType } from "@lobehub/icons"
import { ArrowUpRightIcon, MailIcon, SparklesIcon } from "lucide-react"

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

/** Marks this repo ships as an asset, for brands the icon package lacks. */
const BRAND_ASSETS: Record<string, { src: string; tint?: boolean }> = {
  // The Xiaomi file is a white tile with the wordmark punched out, and a `mask`
  // is the only treatment that renders the wordmark instead of the tile.
  Xiaomi: { src: xiaomiWordmark, tint: true },
  "shadcn/ui": { src: shadcnMark },
}

/** Marks drawn inline in `currentColor`, for the same reason. */
const BRAND_MARKS: Record<
  string,
  (props: { size?: number; className?: string }) => React.ReactElement
> = {
  "models.dev": ModelsDevMark,
  OmniRoute: OmniRouteMark,
}

type ModelGroup = {
  company: string
  /** Mark id for the company, or null when nothing resolves for it. */
  mark: string | null
  models: { name: string; mark: string | null }[]
}

/**
 * Only what this instance actually routes. The icon package carries DeepSeek,
 * the Xiaomi MiMo family and GLM; Muse is Meta's, so it takes the Meta mark,
 * and Zhipu takes the package's Zhipu mark rather than the GLM one. The MiMo
 * models take no mark: the package's MiMo file is a wide two-tone lockup, not a
 * glyph, and at 16px its 31% ink coverage smears into a rectangle. The Xiaomi
 * row above them already carries the company, so the rows stay as text.
 */
const MODEL_GROUPS: ModelGroup[] = [
  {
    company: "DeepSeek",
    mark: "DeepSeek",
    models: [
      { name: "DeepSeek V4 Flash", mark: "DeepSeek" },
      { name: "DeepSeek V4.1 Flash", mark: "DeepSeek" },
    ],
  },
  {
    company: "Xiaomi",
    mark: "Xiaomi",
    models: [
      { name: "MiMo V2.5", mark: null },
      { name: "MiMo V2.5 Pro", mark: null },
      { name: "MiMo V2.6 Flash", mark: null },
    ],
  },
  {
    company: "Muse",
    mark: "Meta",
    models: [
      { name: "Muse Spark 1.3", mark: "Meta" },
      { name: "Muse Spark 1.2 Contributor", mark: "Meta" },
    ],
  },
  {
    company: "Zhipu",
    mark: "Zhipu",
    models: [{ name: "GLM 5.2", mark: "Zhipu" }],
  },
]

/** The projects this build genuinely leans on, each with what it provides. */
const CREDITS = [
  {
    name: "models.dev",
    mark: "models.dev",
    href: "https://models.dev",
    note: "model pricing and capability data",
  },
  {
    name: "Lobe Icons",
    mark: "LobeHub",
    href: "https://lobehub.com/icons",
    note: "the brand icons in this dialog",
  },
  {
    name: "shadcn/ui",
    mark: "shadcn/ui",
    href: "https://ui.shadcn.com",
    note: "the components in this dashboard",
  },
  {
    name: "OmniRoute",
    mark: "OmniRoute",
    href: "https://github.com/diegosouzapw/OmniRoute",
    note: "the provider layers it was researched against",
  },
]

/** The Xiaomi asset is authored for a 24px tile and reads heavy at glyph size. */
const XIAOMI_MARK_SIZE = 18

function Glyph({
  mark,
  size = 16,
  className,
}: {
  mark: string | null
  size?: number
  className?: string
}) {
  const asset = mark ? BRAND_ASSETS[mark] : undefined
  if (asset) {
    const px = mark === "Xiaomi" ? XIAOMI_MARK_SIZE : size
    return (
      <img
        src={asset.src}
        alt=""
        aria-hidden
        width={px}
        height={px}
        className={cn(
          "shrink-0 object-contain",
          // `tint` assets are white tiles with the wordmark punched out, so the
          // element carries the ink color and the asset is used as its mask.
          // A filter cannot do this: it recolors the whole image, tile included,
          // and the mark is a hole rather than a shape.
          asset.tint &&
            "bg-foreground/80 [mask-image:var(--mark)] [mask-mode:alpha] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain] [-webkit-mask-image:var(--mark)] [-webkit-mask-mode:alpha] [-webkit-mask-position:center] [-webkit-mask-repeat:no-repeat] [-webkit-mask-size:contain] [vertical-align:middle]",
          className
        )}
        style={
          asset.tint ? ({ "--mark": `url("${asset.src}")` } as React.CSSProperties) : undefined
        }
      />
    )
  }
  const Mark = mark ? BRAND_MARKS[mark] : undefined
  if (Mark) {
    return <Mark size={size} className={cn("text-foreground/80", className)} />
  }
  const Icon = mark ? BRAND_ICONS[mark] : undefined
  if (!Icon) {
    return (
      <SparklesIcon
        style={{ width: size, height: size }}
        className={cn("shrink-0 text-muted-foreground", className)}
      />
    )
  }
  return <Icon size={size} className={cn("shrink-0 text-foreground/80", className)} />
}

function Fact({
  label,
  value,
  mono = false,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[11px] tracking-wide text-muted-foreground uppercase">{label}</span>
      <span className={cn("truncate text-sm", mono && "font-mono text-xs")}>{value}</span>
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
  const external = !href.startsWith("mailto:")
  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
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

function Section({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {hint ? <span className="text-[11px] text-muted-foreground">{hint}</span> : null}
      </div>
      {children}
    </section>
  )
}

/**
 * Everything below the version badge is real build data: the version, the
 * commit count and SHA, the origin remote and the module list are gathered by
 * the `waypoint:about-manifest` plugin in vite.config.ts at build time.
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
  const built = new Date(about.generatedAt)
  const builtLabel = Number.isNaN(built.getTime())
    ? "-"
    : built.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
  const commitUrl =
    about.sha === "unknown" ? about.repository : `${about.repository}/commit/${about.sha}`
  // How many manifests contributed: the root plus every apps/* and packages/*.
  const manifestCount = new Set(about.modules.flatMap((m) => m.workspaces)).size

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            About Waypoint
            <Badge variant="secondary">{about.version}</Badge>
          </DialogTitle>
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
        <ScrollArea className="min-h-0">
          <div className="flex flex-col gap-6 px-1 pb-1">
            <div className="rounded-xl bg-card p-3 ring-1 ring-foreground/10 ring-inset">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Fact label="Version" value={about.version} />
                <Fact label="Commits" value={about.commits.toLocaleString()} />
                <Fact
                  label="Commit"
                  mono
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
                <Fact label="Built" mono value={builtLabel} />
              </div>
              <div className="grid gap-2 border-t pt-3 sm:grid-cols-2">
                <ContactCard
                  href={about.repository}
                  icon={<GithubMark className="size-4" />}
                  label="Repository"
                  value={about.repository.replace(/^https?:\/\/(www\.)?/, "")}
                />
                {author ? (
                  <ContactCard
                    href={`mailto:${author.email}`}
                    icon={<MailIcon className="size-4" />}
                    label="Maintainer"
                    value={author.email ? `${author.name} (${author.email})` : author.name}
                  />
                ) : null}
              </div>
            </div>

            <Section title="LLM models used" hint="one card per company">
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

            <Section title="Special thanks" hint="the projects this owes">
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

            <Section
              title={`Modules (${about.moduleCount})`}
              hint={`${about.modules.length} entries from ${manifestCount} manifests`}
            >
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
