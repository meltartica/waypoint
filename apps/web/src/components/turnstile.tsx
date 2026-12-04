import { useEffect, useRef } from "react"
import { Field } from "@/components/ui/field"

/**
 * Cloudflare Turnstile, as a React wrapper around its explicit-render script.
 *
 * The alternative - pasting `<div class="cf-turnstile" data-sitekey="...">` into the JSX and
 * letting the script scan the DOM - does not work here for three reasons that all come down
 * to React owning this subtree: the scanner runs when the script loads, which is before or
 * after the form is mounted depending on the network and not on anything this app controls;
 * a re-render replaces the node the widget rendered into and its id goes with it; and there
 * is no handle left to reset, which the login flow needs because a Turnstile token is
 * redeemable **exactly once** (a second siteverify answers `timeout-or-duplicate`).
 *
 * So: `render=explicit`, keep the returned widget id, and reset it after every submit attempt.
 * Same contract as `Cap` in `captcha.tsx`, and the same prop names, so the dispatcher can pass
 * one set of props to either.
 */

interface TurnstileOptions {
  sitekey: string
  theme: "auto" | "light" | "dark"
  callback: (token: string) => void
  "error-callback": (code?: string) => void
  "expired-callback": () => void
  "timeout-callback": () => void
}

/** The imperative surface `api.js` publishes on `window`. */
interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileOptions) => string
  reset: (widgetId?: string) => void
  remove: (widgetId: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

/** The script URL the API sends; this is only the fallback for a server that predates it. */
export const TURNSTILE_SCRIPT_FALLBACK = "https://challenges.cloudflare.com/turnstile/v0/api.js"

/**
 * One `api.js` per page, shared by every widget, as a promise so two components mounting in
 * the same tick cannot inject two scripts.
 *
 * A failed load clears the cache: leaving the rejected promise in place would make the retry
 * fail instantly with the first attempt's error, which reads as a broken form rather than as a
 * blocked CDN.
 */
let scriptLoad: Promise<TurnstileApi> | null = null

function loadTurnstile(source: string): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (scriptLoad) return scriptLoad

  scriptLoad = new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script")
    // `render=explicit` is the whole reason this file exists; see the docblock above.
    script.src = `${source}?render=explicit`
    script.async = true
    script.defer = true
    script.onload = () => {
      if (window.turnstile) resolve(window.turnstile)
      else reject(new Error("The Turnstile script loaded without defining its API."))
    }
    script.onerror = () =>
      reject(new Error("Could not load the Turnstile script. A content blocker or the network refused it."))
    document.head.appendChild(script)
  })
  scriptLoad.catch(() => {
    scriptLoad = null
  })
  return scriptLoad
}

/**
 * The page's own theme, not `prefers-color-scheme`: this app sets `dark` on the document
 * element and ignores the OS preference, so `theme: "auto"` would hand a dark page a light
 * widget whenever the OS is in light mode.
 */
function pageTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "dark"
  return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

export interface TurnstileProps {
  /** The site key from `/auth/captcha`, already known to be non-null. */
  siteKey: string
  /** Where to fetch `api.js` from. Server-supplied so a version bump is not a code change. */
  scriptUrl?: string | null
  /** Reports every token, and `null` when the widget expires, times out or fails. */
  onToken: (token: string | null) => void
  /** The one failure line worth showing; null clears it. */
  onError?: (message: string | null) => void
  /** Bump to clear the widget: the previous token was spent by a submit attempt. */
  resetSignal?: number
  className?: string
  /** An element id, so a refused action can scroll the check into view. */
  id?: string
  disabled?: boolean
}

export function Turnstile({
  siteKey,
  scriptUrl,
  onToken,
  onError,
  resetSignal = 0,
  className,
  id,
  disabled,
}: TurnstileProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const widgetRef = useRef<string | null>(null)

  // Callbacks are read through refs so a re-render with new closures does not tear the widget
  // down and rebuild it mid-solve - the same reason `Captcha` does it.
  const onTokenRef = useRef(onToken)
  const onErrorRef = useRef(onError)
  onTokenRef.current = onToken
  onErrorRef.current = onError

  useEffect(() => {
    let cancelled = false
    const container = containerRef.current
    if (!container) return

    void loadTurnstile(scriptUrl || TURNSTILE_SCRIPT_FALLBACK)
      .then((turnstile) => {
        if (cancelled) return
        widgetRef.current = turnstile.render(container, {
          sitekey: siteKey,
          theme: pageTheme(),
          callback: (token) => {
            onTokenRef.current(token || null)
            onErrorRef.current?.(null)
          },
          // An expired or timed-out challenge leaves no usable token, and one that has been
          // solved and then replaced is dead. Clearing the parent's state is what turns the
          // hidden failure ("the button says solve it again") into the visible one.
          "expired-callback": () => onTokenRef.current(null),
          "timeout-callback": () => onTokenRef.current(null),
          "error-callback": () => {
            onTokenRef.current(null)
            onErrorRef.current?.("Turnstile could not verify this browser.")
          },
        })
      })
      .catch((error: Error) => {
        if (!cancelled) onErrorRef.current?.(error.message)
      })

    return () => {
      cancelled = true
      const widgetId = widgetRef.current
      widgetRef.current = null
      // `remove` also drops the widget from the script's own registry; skipping it leaks an
      // iframe for every mount of the form.
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId)
    }
  }, [siteKey, scriptUrl])

  // Skipped on the first render, so mounting does not throw away a widget the user just solved
  // (and does not restart the entry animation).
  const firstReset = useRef(true)
  useEffect(() => {
    if (firstReset.current) {
      firstReset.current = false
      return
    }
    const widgetId = widgetRef.current
    if (widgetId && window.turnstile) window.turnstile.reset(widgetId)
  }, [resetSignal])

  return (
    <Field id={id} className={className}>
      {/*
       * A fixed-height box: the widget is an iframe that sizes itself, and the form would jump
       * the moment it arrives. 65px is the managed widget's own height, so the reserved space
       * is the space it takes.
       */}
      <div ref={containerRef} className={disabled ? "pointer-events-none min-h-[65px] opacity-50" : "min-h-[65px]"} />
    </Field>
  )
}
