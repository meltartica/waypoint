"use client"

import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  useResponsiveDialog,
} from "@/components/ui/responsive-dialog"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { LegalDocumentContent, LegalSection } from "@/hooks/useLegal"
import { cn } from "@/lib/utils"
import { ExternalLink } from "lucide-react"
import { useState, type ReactNode } from "react"

/*
 * One legal document, in a dialog on a desktop and a drawer on a phone.
 *
 * The TEXT no longer lives here. It is instance content an operator edits, stored in
 * `system_settings` and served by `GET /legal` already split into sections; keeping a copy
 * in this file would mean the dialog and the settings page could disagree about what the
 * policy says, and the copy that a visitor actually reads is the wrong one to be stale.
 *
 * What is left here is the presentation: one renderer for every document, so a heading level
 * that drifted between them - invisible in review, wrong for a screen reader - cannot happen.
 *
 * A document can carry three things, any subset of which may be present: a LOGO, TEXT and a
 * LINK. The logo is whatever mark the operator was given, so it is rendered as an image and
 * hidden if it fails to load rather than left as a broken-image glyph above the title. The
 * link is offered as a footer action, because a document that has text is read here and the
 * link is where the reader goes next.
 */

function LegalBody({ sections }: { sections: LegalSection[] }) {
  return (
    <div className="flex flex-col gap-5">
      {sections.map((section, index) => (
        <section key={`${section.heading}-${index}`} className="flex flex-col gap-2">
          {/*
            * A duplicate heading is a plausible thing for an operator to write, so the key
            * includes the index; a heading-only key would collapse the second section.
            */}
          <h3 className="font-heading text-sm font-medium text-foreground">{section.heading}</h3>
          {section.paragraphs.map((paragraph, paragraphIndex) => (
            <p
              key={paragraphIndex}
              className="text-sm leading-relaxed break-words text-muted-foreground"
            >
              {paragraph}
            </p>
          ))}
        </section>
      ))}
    </div>
  )
}

/**
 * The operator's mark, if there is one.
 *
 * `onError` hides it: a logo URL that 404s or is blocked would otherwise render the browser's
 * broken-image icon at the top of a legal document, which reads as a broken page rather than
 * as a missing image. The alt text is empty on purpose, because the title beside it already
 * names the document and a screen reader should not hear it twice.
 */
function LegalLogo({ src }: { src: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return null
  return (
    <img
      src={src}
      alt=""
      className="mb-2 h-8 w-auto max-w-[12rem] object-contain"
      onError={() => setFailed(true)}
    />
  )
}

/**
 * The scroll container, and the one place the two shells do not share a style.
 *
 * The body is the only element given a scroll container, and it gets the same one in both
 * shells.
 *
 * The frame is a GRID with a single `minmax(0, 1fr)` row rather than a flex column, and that
 * is load-bearing rather than stylistic. `ScrollArea`'s viewport is `size-full`, i.e.
 * `height: 100%`, and a percentage height only resolves against a DEFINITE one. A flex item's
 * flexed height is not definite for its children: measured in the drawer shell, the viewport
 * came out at the content's 1147px instead of the row's 599px, so the drawer's own
 * `overflow-hidden` clipped the document and there was nothing to scroll. A `1fr` grid track
 * IS definite, so the viewport resolves and scrolls in both shells (measured 599/1147 after
 * the change, in the drawer and in the dialog).
 *
 * `min-h-0` on the frame and on the scroller is the other half of that: without it a grid or
 * flex item refuses to shrink below its content, the body grows past the viewport, and the
 * footer is pushed off the bottom instead of the text scrolling.
 *
 * The right padding is the scrollbar's gutter, not a margin. Base UI positions its scrollbar
 * absolutely against the root's inline end, and the dialog's own `p-4` sits underneath it, so
 * a flush viewport would let the thumb lie on the last few pixels of every line. 12px clears
 * the 10px track, and the bar itself then rides in the dialog's padding where it belongs.
 *
 * The rest of the padding is on the GROUP, not on the scroller. Padding on a scroll container
 * is content: it scrolls away, so after one swipe the first heading sits flush under the title
 * and the last paragraph flush against the footer. Putting the padding on the element that
 * CONTAINS the scroller makes it structural instead - the scroller's viewport is inset by it,
 * so the text can never touch either edge no matter how far it is scrolled.
 *
 * Only the DRAWER needs that inset. `DialogContent` already pads all four sides (`p-4`) and
 * its footer bleeds back out with `-mx-4 -mb-4`, so adding the group padding there stacked a
 * second 24px on top of the dialog's own 16px and pushed the first heading further from the
 * title than the grid had asked for. The drawer's content is flush to its edges - the header
 * is `p-4 pb-0` and the footer `p-4 pt-0` - so it is the shell that has to supply the body's
 * padding itself.
 *
 * `useResponsiveDialog` reports which shell rendered, rather than re-reading the breakpoint,
 * so this padding cannot drift out of step with the shell it is padding for.
 */
function LegalBodyFrame({ children }: { children: ReactNode }) {
  const { isMobile } = useResponsiveDialog()

  return (
    <div className={cn("grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)]", isMobile && "px-4 py-6")}>
      <ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5">{children}</ScrollArea>
    </div>
  )
}

/**
 * One document, in a dialog on a desktop and a drawer on a phone.
 *
 * The document is passed in rather than looked up by name, because the list is the operator's:
 * a component that could only render `terms` or `privacy` is the hardcoded pair this replaced.
 */
export function LegalDialog({
  document,
  open,
  onOpenChange,
}: {
  document: LegalDocumentContent
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  /*
   * No query here. The caller only mounts this with a document it already has, so there is
   * no loading state to render and a second read of the same cache entry would be dead code
   * pretending to be a skeleton.
   */
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent>
        <ResponsiveDialogHeader>
          {document.logo ? <LegalLogo src={document.logo} /> : null}
          <ResponsiveDialogTitle>{document.title}</ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        <LegalBodyFrame>
          {document.sections.length > 0 ? (
            <LegalBody sections={document.sections} />
          ) : (
            <p className="text-sm leading-relaxed text-muted-foreground">
              This document has no text of its own.
            </p>
          )}
        </LegalBodyFrame>
        <ResponsiveDialogFooter>
          {document.link ? (
            <Button
              variant="outline"
              render={
                <a href={document.link} target="_blank" rel="noreferrer noopener" />
              }
            >
              Open page
              <ExternalLink />
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
