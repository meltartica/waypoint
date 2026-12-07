import { Link, useLocation } from "react-router-dom"

import {
  InstructionsPanel,
  KnowledgePanel,
  MemoryPanel,
  QuickAnswersPanel,
} from "@/components/assistant-settings-panel"
import { PluginSettingsPanel } from "@/components/plugin-settings-panel"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"

/*
 * The assistant settings, as pages.
 *
 * They were four tabs inside a dialog; a dialog is the wrong shell for surfaces
 * you edit at length (a memory list, a knowledge base), so each tab is its own
 * route under `/settings/*`. On a desktop the chat shell swaps in the
 * settings sidebar to list them; on a phone there is no sidebar at all, so the
 * page carries its own navigation: the header's back button and a row of
 * section chips above the content.
 */

const SECTIONS = [
  { slug: "instructions", title: "Instructions", Panel: InstructionsPanel },
  { slug: "memory", title: "Memory", Panel: MemoryPanel },
  { slug: "quick-answers", title: "Quick answers", Panel: QuickAnswersPanel },
  { slug: "knowledge", title: "Knowledge", Panel: KnowledgePanel },
  { slug: "plugins", title: "Plugins", Panel: PluginSettingsPanel },
] as const

export default function ChatSettings() {
  const { pathname } = useLocation()
  const isMobile = useIsMobile()
  const slug = pathname.split("/").pop() ?? "instructions"
  const page = SECTIONS.find((section) => section.slug === slug) ?? SECTIONS[0]

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/*
        The phone's own navigation: no column, no sheet, just the way back and
        the four sections as chips that scroll sideways when they do not fit.
      */}
      {isMobile && (
        <div className="mb-3 shrink-0">
          <div className="flex gap-1 overflow-x-auto">
            {/*
              Archived is a chip like the sections but not one of them: it navigates to its
              own page rather than swapping a panel, which is why it is rendered after the
              map instead of inside it.
            */}
            {SECTIONS.map((section) => (
              <Link
                key={section.slug}
                to={`/settings/${section.slug}`}
                className={cn(
                  "shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors",
                  section.slug === page.slug
                    ? "border-transparent bg-secondary text-secondary-foreground"
                    : "border-border/60 text-muted-foreground hover:text-foreground",
                )}
              >
                {section.title}
              </Link>
            ))}
            <Link
              to="/archive"
              className="shrink-0 rounded-full border border-border/60 px-3 py-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground"
            >
              Archived
            </Link>
          </div>
        </div>
      )}

      {/*
        No title and no lede: the app header names the section now ("Memory", "Quick
        answers"), so printing it again inside the page was the same duplication the panels
        used to carry.
      */}
      {/*
        The page owns its scroller, like the chat page: the shell is bounded and
        only this column moves.
      */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="pe-3 pb-6">
          <page.Panel />
        </div>
      </ScrollArea>
    </div>
  )
}
