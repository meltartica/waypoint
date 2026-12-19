"use client"

import * as React from "react"

import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer"

/**
 * One dialog, two shells.
 *
 * A centred `Dialog` is the right shape on a desktop and the wrong one on a phone: it
 * floats a card in the middle of a screen it could fill, and its close button sits in a
 * corner the thumb cannot reach. A `Drawer` comes up from the bottom edge, is dismissed by
 * the same gesture that opened it, and puts its content where the hand already is. Which
 * one to use is a property of the viewport, not of the caller, so the choice is made here
 * once instead of at every call site.
 *
 * The two primitives are used as shipped: this file only decides which one renders. That
 * is why every part is a thin switch rather than a reimplementation - a single styled
 * `Panel` covering both would have to drop the drawer's swipe handle, its snap points and
 * its backdrop-dismiss gesture, which are most of the reason to use a drawer at all.
 *
 * `useIsMobile` is a `matchMedia` listener, so the shell also swaps live when the window is
 * resized across the breakpoint. It reports `false` on the first render (the media query
 * cannot be read during render without breaking hydration), which is why nothing here may
 * assume the shell is final while the dialog is already open - in practice the dialog is
 * opened by a click, and the effect that reads the viewport has long since run.
 */
type ResponsiveDialogContextValue = {
  isMobile: boolean
}

const ResponsiveDialogContext = React.createContext<ResponsiveDialogContextValue | null>(null)

function useResponsiveDialog() {
  const context = React.useContext(ResponsiveDialogContext)

  if (!context) {
    throw new Error("useResponsiveDialog must be used within a ResponsiveDialog.")
  }

  return context
}

function ResponsiveDialog({
  open,
  onOpenChange,
  snapPoints,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * Drawer-only. A phone sheet that can rest at half height while you type and
   * be pulled up to read results; ignored on the dialog branch, which has no
   * such gesture. Numbers are fractions of the viewport, strings are CSS lengths.
   */
  snapPoints?: (number | string)[]
  children: React.ReactNode
}) {
  const isMobile = useIsMobile()
  const value = React.useMemo(() => ({ isMobile }), [isMobile])

  return (
    <ResponsiveDialogContext.Provider value={value}>
      {isMobile ? (
        <Drawer
          open={open}
          onOpenChange={onOpenChange}
          // `down` rather than `up`: the sheet is dismissed by dragging it back toward the
          // edge it came from, and the handle sits at the top where the swipe starts.
          swipeDirection="down"
          showSwipeHandle
          {...(snapPoints && snapPoints.length > 0 ? { snapPoints } : {})}
        >
          {children}
        </Drawer>
      ) : (
        <Dialog open={open} onOpenChange={onOpenChange}>
          {children}
        </Dialog>
      )}
    </ResponsiveDialogContext.Provider>
  )
}

/*
 * The body of a long document is the one part that needs different structure per shell.
 *
 * A dialog is a grid, so its middle row has to be declared `minmax(0, 1fr)` to be allowed
 * to shrink below its content; a drawer's content is already a `flex flex-col` with
 * `min-h-0`, so the same child only has to be a `flex-1` item. `min-h-0 flex-1
 * overflow-y-auto` is true in both, and the grid rows are the one thing set on the dialog
 * alone.
 */
/*
 * Only `className` and children, deliberately.
 *
 * The two popups take different prop types (`DialogPrimitive.Popup.Props` vs
 * `DrawerPrimitive.Popup.Props`), and a pass-through would have to either pick one and lie
 * about the other or drop the props silently on one branch. Neither is acceptable for a
 * component whose whole job is to be the same thing in two shells, so the surface is
 * narrowed to what both genuinely share.
 */
function ResponsiveDialogContent({
  className,
  children,
  showCloseButton = true,
}: {
  className?: string
  children?: React.ReactNode
  showCloseButton?: boolean
}) {
  const { isMobile } = useResponsiveDialog()

  if (isMobile) {
    return <DrawerContent className={className}>{children}</DrawerContent>
  }

  return (
    <DialogContent
      showCloseButton={showCloseButton}
      className={cn(
        // `max-h` + an explicit `1fr` middle row is what makes the body scroll instead of
        // pushing the footer off the bottom of a short viewport.
        "max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg",
        className
      )}
    >
      {children}
    </DialogContent>
  )
}

function ResponsiveDialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  const { isMobile } = useResponsiveDialog()

  if (isMobile) {
    return <DrawerHeader className={className} {...props} />
  }

  return <DialogHeader className={className} {...props} />
}

function ResponsiveDialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  const { isMobile } = useResponsiveDialog()

  if (isMobile) {
    return <DrawerFooter className={className} {...props} />
  }

  return <DialogFooter className={className} {...props} />
}

/*
 * Title and description are typed minimally on purpose. Both primitives want their own
 * `Title.Props` / `Description.Props`, which carry a `render` prop and a polymorphic ref
 * that do not line up across the two libraries; narrowing to the three props a document
 * heading actually uses keeps the switch honest instead of papering over it with a cast.
 */
type ResponsiveDialogTextProps = {
  className?: string
  children?: React.ReactNode
}

function ResponsiveDialogTitle({ className, children }: ResponsiveDialogTextProps) {
  const { isMobile } = useResponsiveDialog()

  if (isMobile) {
    return <DrawerTitle className={className}>{children}</DrawerTitle>
  }

  return <DialogTitle className={className}>{children}</DialogTitle>
}

function ResponsiveDialogDescription({ className, children }: ResponsiveDialogTextProps) {
  const { isMobile } = useResponsiveDialog()

  if (isMobile) {
    return <DrawerDescription className={className}>{children}</DrawerDescription>
  }

  return <DialogDescription className={className}>{children}</DialogDescription>
}

export {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  /*
   * Exported so a caller can branch on the shell that ACTUALLY rendered instead of
   * re-deriving it from a breakpoint. `useIsMobile()` would answer the same today, but it
   * would be a second copy of the rule: change the shell's condition and the caller's
   * padding silently stops matching the thing it is padding for.
   */
  useResponsiveDialog,
}
