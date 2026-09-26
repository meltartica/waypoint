import * as React from "react"
import { createPortal } from "react-dom"

/**
 * The app header reserves a slot to the right of the page title, and a page
 * portals its own controls into it. That keeps a page-level adjustment (the
 * Dashboard's range selector) on the same row as the page name instead of
 * costing a row of its own above the content.
 *
 * The slot is held in state rather than a ref: on the first render pass the
 * header node does not exist yet, so the context is null and nothing is
 * portalled; the ref callback then commits the node and the portal renders.
 * Children keep their own component identity, so their state is untouched.
 */
const PageHeaderSlotContext = React.createContext<HTMLElement | null>(null)

export function PageHeaderSlotProvider({
  slot,
  children,
}: {
  slot: HTMLElement | null
  children: React.ReactNode
}) {
  return <PageHeaderSlotContext.Provider value={slot}>{children}</PageHeaderSlotContext.Provider>
}

/** Renders `children` into the app header slot. Nothing renders outside a Layout. */
export function PageHeaderActions({ children }: { children: React.ReactNode }) {
  const slot = React.useContext(PageHeaderSlotContext)
  if (!slot) return null
  return createPortal(children, slot)
}
