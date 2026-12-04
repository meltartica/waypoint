import { Link, useLocation } from "react-router-dom"

import {
  InstructionsPanel,
  KnowledgePanel,
  MemoryPanel,
  QuickAnswersPanel,
} from "@/components/assistant-settings-panel"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"

/*
 * The assistant settings, as pages.
 *
 * They were four tabs inside a dialog; a dialog is the wrong shell for surfaces
 * you edit at length (a memory list, a knowledge base), so each tab is its own
 * route under `/chat/settings/*`. On a desktop the chat shell swaps in the
 * settings sidebar to list them; on a phone there is no sidebar at all, so the
 * page carries its own navigation: the header's back button and a row of
 * section chips above the content.
 */

const SECTIONS = [
  {
    slug: "instructions",
    title: "Instructions",
    description:
      "Applied from your next message.",
    Panel: InstructionsPanel,
  },
  {
    slug: "memory",
    title: "Memory",
    description: "Facts the assistant keeps about you between conversations.",
    Panel: MemoryPanel,
  },
  {
    slug: "quick-answers",
    title: "Quick answers",
    description: "Canned replies for questions you have already answered, served without a model call.",
    Panel: QuickAnswersPanel,
  },
  {
    slug: "knowledge",
    title: "Knowledge",
    description: "Documents the assistant can quote from, matched by keyword.",
    Panel: KnowledgePanel,
  },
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
            {SECTIONS.map((section) => (
              <Link
                key={section.slug}
                to={`/chat/settings/${section.slug}`}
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
          </div>
        </div>
      )}

      <div className="mb-4 shrink-0">
        <h1 className="text-lg font-semibold">{page.title}</h1>
        <p className="text-sm text-muted-foreground">{page.description}</p>
      </div>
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
