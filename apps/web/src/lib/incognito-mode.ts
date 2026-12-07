/**
 * Whether the chat shell is in incognito, shared across the page and the sidebar.
 *
 * A module store for the same reason `conversation-selection.ts` is one: the sidebar is rendered by
 * the layout and the page by the router, so neither can own the other. Unlike that store this one also
 * drives the THEME - the whole shell turns purple - which is done by one attribute on `<html>` rather
 * than by threading a class through two component trees.
 *
 * The transition is the browser's own View Transition API: the old screenshot is snapshotted, the state
 * changes, and a circle expands from the button to the window edge revealing the new one. No library,
 * no animation framework, and where the API does not exist the mode simply switches - a private mode
 * that fails to fade in is still a private mode, while a mode that does not switch is a bug.
 */
import * as React from "react"

type Listener = () => void

const listeners = new Set<Listener>()
let incognito = false

function emit() {
  for (const listener of listeners) listener()
}

/** `document.documentElement` carries the theme; one attribute, so CSS owns the colours. */
function paint(on: boolean) {
  if (typeof document === "undefined") return
  if (on) document.documentElement.dataset.incognito = "true"
  else delete document.documentElement.dataset.incognito
}

export function useIncognitoMode(): boolean {
  return React.useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => incognito,
    () => false,
  )
}

/** Set the mode without animating. Used on mount and by anything that is not the button. */
export function setIncognitoMode(on: boolean) {
  incognito = on
  paint(on)
  emit()
}

/*
 * The conversation that was open when private mode began. It lives here, beside the mode itself,
 * because the page unmounts when the reader visits a settings route; a component ref would forget it.
 */
let returnToConversation: string | null = null

export function rememberIncognitoReturn(id: string | null) {
  returnToConversation = id
}

/** Take the remembered conversation once, so a later private session does not inherit it. */
export function takeIncognitoReturn(): string | null {
  const id = returnToConversation
  returnToConversation = null
  return id
}

/**
 * Switch the mode, expanding from `from` when the browser can animate.
 *
 * `from` is the button that was pressed: a `circle()` clip path grown from its centre to the farthest
 * corner is what makes the change read as "this came from there" instead of as a repaint.
 */
export function toggleIncognito(from?: HTMLElement | null) {
  const next = !incognito
  const doc = document as Document & { startViewTransition?: (update: () => void) => { ready: Promise<void> } }

  if (!from || typeof doc.startViewTransition !== "function") {
    setIncognitoMode(next)
    return
  }

  const rect = from.getBoundingClientRect()
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  // Far enough to cover the window from wherever the button sits, including a corner.
  const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))

  const transition = doc.startViewTransition(() => setIncognitoMode(next))
  transition.ready
    .then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 460, easing: "ease-out", pseudoElement: "::view-transition-new(root)" },
      )
    })
    .catch(() => {
      // The snapshot failed; the state has already changed, which is the part that matters.
    })
}
