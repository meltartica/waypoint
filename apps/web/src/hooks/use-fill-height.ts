import * as React from "react"

interface FillHeightOptions {
  /** Fraction of the visible scroll area the region may occupy. */
  fill?: number
  /** Floor, so a short window still shows a few rows instead of collapsing. */
  min?: number
}

/**
 * Caps a scroll region at a share of the space it actually sits in — the page's
 * scroll container when there is one, otherwise the window — instead of a
 * hardcoded `rem`/`svh` guess. The cap follows window resizes, the sidebar
 * collapsing and any layout change around the region, via `ResizeObserver` plus
 * a `resize` listener. The region's own content height still wins when it is
 * smaller, so a two-row table is never padded out to the cap.
 *
 * Deliberately **not** derived from the region's current offset: an in-flow
 * element that grows as you scroll toward it feeds its own growth back into the
 * offset, which makes the page jump and the scrollbar crawl. A share of the
 * container is stable while scrolling and needs no scroll listener.
 *
 * Returns the ref to attach to the region and the `maxHeight` style to put on
 * the element that actually scrolls (a `ScrollArea`'s viewport — never the root,
 * whose `height: 100%` viewport would then be clipped instead of scrolled).
 */
export function useFillHeight({ fill = 0.85, min = 208 }: FillHeightOptions = {}) {
  // The node is state, not a ref: the region usually mounts late (after the
  // loading branch has rendered skeletons), and a one-shot effect would run
  // while the ref was still null and never measure at all.
  const [node, setNode] = React.useState<HTMLDivElement | null>(null)
  const [maxHeight, setMaxHeight] = React.useState<number>()

  // Layout effect so the cap is in place before the first paint of the region.
  React.useLayoutEffect(() => {
    if (!node) return

    // The enclosing scroller (the page's) when there is one — the region's own
    // viewport is a descendant, so `closest` finds the page.
    const scroller = node.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')

    const measure = () => {
      const visible = scroller ? scroller.clientHeight : window.innerHeight
      setMaxHeight(Math.max(min, Math.round(visible * fill)))
    }

    measure()

    const observer = new ResizeObserver(measure)
    observer.observe(document.documentElement)
    if (scroller) observer.observe(scroller)
    window.addEventListener("resize", measure)

    return () => {
      observer.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [node, fill, min])

  return {
    ref: setNode,
    style: maxHeight ? { maxHeight: `${maxHeight}px` } : undefined,
  }
}
