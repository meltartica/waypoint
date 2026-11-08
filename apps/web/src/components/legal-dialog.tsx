"use client"

import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useLegalContent, type LegalSection } from "@/hooks/useLegal"

export type LegalDocument = "terms" | "privacy"

/*
 * The two documents the login page links to.
 *
 * The TEXT no longer lives here. It is instance content an operator edits, stored in
 * `system_settings` and served by `GET /legal` already split into sections; keeping a copy
 * in this file would mean the dialog and the settings page could disagree about what the
 * policy says, and the copy that a visitor actually reads is the wrong one to be stale.
 *
 * What is left here is the presentation: one renderer for both documents, so a heading
 * level that drifted between them - invisible in review, wrong for a screen reader - cannot
 * happen.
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
            <p key={paragraphIndex} className="text-sm leading-relaxed text-muted-foreground">
              {paragraph}
            </p>
          ))}
        </section>
      ))}
    </div>
  )
}

/** The shape of the body while the text is in flight, so the dialog does not open empty. */
function LegalSkeleton() {
  return (
    <div className="flex flex-col gap-5">
      {[0, 1, 2].map((section) => (
        <div key={section} className="flex flex-col gap-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-11/12" />
          <Skeleton className="h-3 w-4/5" />
        </div>
      ))}
    </div>
  )
}

/**
 * One document, in a dialog on a desktop and a drawer on a phone.
 *
 * The body is the only element given a scroll container, and it is given the same one in
 * both shells (`min-h-0 flex-1 overflow-y-auto`): the dialog is a grid whose middle row is
 * `minmax(0, 1fr)`, and the drawer's content is already a `flex flex-col` with `min-h-0`.
 * Without `min-h-0` a flex child refuses to shrink below its content, the body grows past
 * the viewport, and the footer is pushed off the bottom instead of the text scrolling.
 *
 * The padding is on the GROUP, not on the scroller. Padding on a scroll container is
 * content: it scrolls away, so after one swipe the first heading sits flush under the title
 * and the last paragraph flush against the footer. Putting the padding on the flex item
 * that CONTAINS the scroller makes it structural instead - the scroller's viewport is
 * inset by it, so the text can never touch either edge no matter how far it is scrolled.
 * That is the difference between spacing the paragraphs and spacing the component.
 */
export function LegalDialog({
  document,
  open,
  onOpenChange,
}: {
  document: LegalDocument
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  /* Shares the cache entry the footer already populated on mount, so opening is instant. */
  const { data, isPending, isError } = useLegalContent()
  const doc = data?.[document]

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent>
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {doc?.title ?? (document === "terms" ? "Terms of Service" : "Privacy Policy")}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
        {/*
          * `px-4 md:px-0` rather than one value: the dialog already pads its own grid
          * (`p-4`), so extra horizontal padding here would indent the text twice; the
          * drawer has no such padding, so its body needs the 16px. The breakpoint matches
          * the one `useIsMobile` switches on, which is what makes the two agree.
          */}
        <div className="flex min-h-0 flex-1 flex-col px-4 py-6 md:px-0">
          <div className="min-h-0 flex-1 overflow-y-auto">
            {isPending ? (
              <LegalSkeleton />
            ) : isError || !doc ? (
              /*
               * An empty dialog would look like a document with nothing in it. Saying the
               * text could not be loaded is the honest version, and it points at the fix.
               */
              <p className="text-sm leading-relaxed text-muted-foreground">
                This text could not be loaded. Check that the gateway is reachable, then open it again.
              </p>
            ) : (
              <LegalBody sections={doc.sections} />
            )}
          </div>
        </div>
        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
