"use client"

import * as React from "react"

/*
 * The conversation the chat page is showing, shared with the chat sidebar.
 *
 * Chat's history used to live INSIDE the page, as a resizable panel. Moving it
 * into the app sidebar split the state in two: the sidebar renders the list and
 * knows what was clicked, while the page owns the conversation id, the messages
 * and the send path. Neither can own the other, so the id lives in one small
 * external store both subscribe to.
 *
 * A module store rather than a React context on purpose: the sidebar is rendered
 * by the layout (`components/Layout.tsx`) and the page by the router
 * (`pages/QuickChat.tsx`), so a provider would have to wrap BOTH — which means the
 * provider sits above the route, and the page's own `useLocalStorage` state would
 * still be the real owner. One store, one source of truth, and React re-renders
 * both subscribers when it changes.
 *
 * It intentionally holds ONLY the id. Messages, streaming state and the composer
 * belong to the page; putting them here would make every keystroke notify the
 * sidebar's subscriber.
 */

type Listener = () => void

const listeners = new Set<Listener>()

/*
 * The snapshot is REPLACED, never mutated, because `useSyncExternalStore`
 * compares by identity: returning a new object from the getter on every render
 * would loop forever, and mutating one in place would never notify. So every
 * change builds a fresh object here and the getter just hands it back.
 *
 * `revision` counts INTENTS rather than states. "New conversation" produces
 * `id: null`, which is the same value as "nothing selected yet", but the page has
 * to react to the click either way — including two New clicks in a row. The
 * counter is what makes those distinguishable; the id alone cannot.
 */
type Snapshot = { id: string | null; revision: number }

let snapshot: Snapshot = { id: null, revision: 0 }

function emit() {
  for (const listener of listeners) listener()
}

/** Point both the sidebar and the page at one conversation; null starts a new one. */
export function setActiveConversation(id: string | null) {
  snapshot = { id, revision: snapshot.revision + 1 }
  emit()
}

/** The conversation id alone, for callers that only need to read it. */
export function activeConversationId(): string | null {
  return snapshot.id
}

/**
 * Subscribe to the selected conversation.
 *
 * Returns the id, an `open` setter, and the `revision` counter described above so
 * the page can tell a repeated "New" click from an unchanged value.
 */
export function useConversationSelection() {
  const subscribe = React.useCallback((listener: Listener) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])
  const getSnapshot = React.useCallback(() => snapshot, [])
  /*
   * The third argument (server snapshot) is the same getter: this app never
   * server-renders, and passing the client getter keeps a future SSR pass from
   * throwing on a missing argument.
   */
  const current = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return {
    activeId: current.id,
    revision: current.revision,
    open: React.useCallback((id: string | null) => setActiveConversation(id), []),
  }
}
