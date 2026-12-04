import { useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { cn } from "@/lib/utils"
import api from "@/lib/api"
import { Field } from "@/components/ui/field"

/**
 * The Cap (trycap.dev) human check, as a React wrapper around the `cap-widget` custom
 * element.
 *
 * Why a wrapper rather than the tag inline: the widget is a Web Component with imperative
 * methods (`solve`, `reset`) and DOM events (`solve`, `error`, `progress`), and the form
 * needs both - the token to send, and the ability to reset it after a failed attempt. A
 * `ref` plus `addEventListener` is the whole API, but it has to happen after the element
 * is defined, which is what the dynamic import below is for.
 *
 * The import is dynamic and client-only. `cap.min.js` touches `window`, `navigator` and
 * `customElements` at module scope, and it registers the element as a side effect of being
 * loaded - so it must not run during a build, and importing it eagerly at the top of this
 * file would pull it into every bundle that renders the login page whether or not a
 * captcha is configured.
 */
export interface CaptchaConfig {
  enabled: boolean
  /**
   * Which widget the server wants. `null` on a server older than the choice setting, and the
   * dispatcher reads that as `cap` - the only widget this app could render before.
   */
  provider: "cap" | "turnstile" | null
  siteKey: string | null
  /** Cap: the challenge prefix the widget appends `challenge` to. Turnstile: null. */
  apiEndpoint: string | null
  /** Cap: where the widget loads its solver wasm from, so a remote Cap serves its own. */
  assetsBase: string | null
  /** Turnstile: the script that defines `window.turnstile`. Cap: null. */
  scriptUrl: string | null
  /**
   * A mode was chosen whose keys are missing, so the form asks for nothing. The only signal
   * that a human check silently went away, which is why the form shows it.
   */
  misconfigured: boolean
}

/**
 * The widget's own events, as the `cap-widget` element dispatches them.
 *
 * `solve` carries the token; `error` carries Cap's own code and message (a network
 * failure, a blocked automated browser, a failed solve). `progress` is a percentage and is
 * not used here - the widget renders its own progress ring.
 */
type CapSolveEvent = CustomEvent<{ token: string }>
type CapErrorEvent = CustomEvent<{ code: string; message: string }>

/** The element's imperative surface, as `cap.d.ts` declares it. */
interface CapWidgetElement extends HTMLElement {
  readonly token: string | null
  reset(): void
}

export function useCaptchaConfig() {
  return useQuery({
    queryKey: ["auth", "captcha"],
    queryFn: () =>
      api.get("/auth/captcha").then((r) => r.data.data as CaptchaConfig),
    // Whether a captcha exists is a deployment fact, not per-user state, so there is
    // nothing to gain from refetching it on every focus.
    staleTime: Infinity,
  })
}

interface CaptchaProps {
  /**
   * The site key from `/auth/captcha`, already known to be non-null.
   *
   * It is also the last segment of the endpoint, because Cap mounts its challenge at
   * `/<siteKey>/challenge`. Kept as its own prop so the fallback endpoint below can be
   * built from it: passing the key and an endpoint that disagree would send the widget to
   * a key Cap does not have.
   */
  siteKey: string
  /**
   * Where the browser reaches Cap, with the site key already in the path.
   *
   * Defaulted rather than required: the shape is a deployment fact this app owns, and a
   * caller that has the site key should not also have to know where Cap is mounted.
   */
  apiEndpoint?: string | null
  /**
   * Where the widget loads its solver wasm from.
   *
   * A local Cap serves it through nginx under `/cap/assets/`; a Cap on another origin serves
   * its own copy, and pointing the widget at this origin in that case would fetch four-oh-four
   * wasm - a widget that renders and never solves.
   */
  assetsBase?: string | null
  /**
   * Reports every token the widget produces, and `null` when it is reset.
   *
   * The parent keeps it in state and sends it with the login. A reset must clear that
   * state, because a Cap token is single-use: resending a spent one is answered "Token
   * not found", which would read as the widget having failed rather than as the token
   * having been used.
   */
  onToken: (token: string | null) => void
  /** Cap's own failure text, shown under the widget when solving cannot proceed. */
  onError?: (message: string | null) => void
  /**
   * Bump this to clear the widget.
   *
   * A token is spent by the server the moment it is verified, so every submit that
   * reached the API leaves the widget holding a dead token. The form resets it after each
   * attempt and the user solves again - which is the honest flow, because the second
   * attempt genuinely needs a fresh token.
   */
  resetSignal?: number
  className?: string
  /**
   * An element id for the field wrapper.
   *
   * Exists so a control further down the form can scroll the check into view when it is
   * the reason an action was refused. The message can say "above", but on a phone the
   * widget is genuinely off-screen from the SSO buttons, so saying it without moving the
   * page leaves the user to find it.
   */
  id?: string
  disabled?: boolean
}

/**
 * Renders nothing until `cap.min.js` has defined the element, then the widget itself.
 *
 * The delay is not cosmetic: a `<cap-widget>` rendered before the element is defined is an
 * unknown element that upgrades later, which is fine in principle but leaves a zero-height
 * gap and, worse, gives the form a chance to submit before the widget exists. Rendering
 * after the import means the widget is always present when the field appears.
 */
export function Captcha({
  siteKey,
  apiEndpoint,
  assetsBase,
  onToken,
  onError,
  resetSignal = 0,
  className,
  id,
  disabled,
}: CaptchaProps) {
  const ref = useRef<CapWidgetElement | null>(null)
  const [ready, setReady] = useState(false)
  // Cap appends `challenge` to whatever prefix it is given, so the site key has to be part
  // of it. Building the fallback from the key keeps that true even if the server ever
  // stops sending the path.
  const endpoint = apiEndpoint ?? `/cap/${siteKey}/`
  const wasmBase = assetsBase ?? "/cap/assets/"

  // Load the widget, once per page. `customElements.get` guards the second import so
  // React's development double-invoke does not log the library's own "already defined"
  // warning.
  //
  // The two `window.CAP_*` globals MUST be set before the import, not after: the module
  // starts prefetching its WASM at module scope, and it reads these during that first
  // evaluation. Pointing them at Cap's own asset server (proxied by nginx under `/cap/`)
  // keeps the login page from calling a public CDN - which would both tell a third party
  // about every sign-in attempt and make the form unusable wherever jsdelivr is blocked.
  // The library's fallback is that CDN, so leaving these unset is the version that
  // quietly depends on the internet.
  useEffect(() => {
    let cancelled = false
    if (customElements.get("cap-widget")) {
      setReady(true)
      return
    }
    window.CAP_CUSTOM_WASM_URL = `${wasmBase}cap_wasm_bg.wasm`
    window.CAP_CUSTOM_HASHWX_URL = `${wasmBase}hashwx.wasm`
    void import("cap-widget").then(() => {
      if (!cancelled) setReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [wasmBase])

  // Bind the events after the element exists. The callbacks are read through refs so a
  // re-render with new closures does not unbind and rebind mid-solve.
  const onTokenRef = useRef(onToken)
  const onErrorRef = useRef(onError)
  onTokenRef.current = onToken
  onErrorRef.current = onError

  useEffect(() => {
    const element = ref.current
    if (!ready || !element) return

    const solved = (event: Event) => {
      const token = (event as CapSolveEvent).detail?.token ?? ""
      onTokenRef.current(token || null)
      onErrorRef.current?.(null)
    }
    const failed = (event: Event) => {
      const detail = (event as CapErrorEvent).detail
      onTokenRef.current(null)
      onErrorRef.current?.(detail?.message ?? "Verification failed")
    }
    const reset = () => {
      onTokenRef.current(null)
    }

    element.addEventListener("solve", solved)
    element.addEventListener("error", failed)
    element.addEventListener("reset", reset)
    return () => {
      element.removeEventListener("solve", solved)
      element.removeEventListener("error", failed)
      element.removeEventListener("reset", reset)
    }
  }, [ready])

  // A disabled submit means the widget must not start a solve either, or a user could
  // spend the proof-of-work while the form is refusing input.
  useEffect(() => {
    const element = ref.current
    if (!element) return
    element.style.pointerEvents = disabled ? "none" : ""
    element.style.opacity = disabled ? "0.5" : ""
  }, [disabled, ready])

  // Clear the widget when the parent asks. Skipped on the initial render: `reset()` is
  // harmless but it re-runs the entry animation on a widget the user has not touched.
  const firstReset = useRef(true)
  useEffect(() => {
    if (firstReset.current) {
      firstReset.current = false
      return
    }
    ref.current?.reset()
  }, [resetSignal])

  return (
    <Field id={id} className={className}>
      {/*
       * The widget spans the field column, the same as the inputs above it.
       *
       * Two things have to be true for that, and only one of them is obvious. The host
       * element needs to fill the column, because the widget's own
       * `:host{display:inline-block}` would otherwise shrink-wrap it. And the inner
       * `.captcha` box is `width: var(--cap-widget-width, 260px)`, so the variable has to
       * be overridden to `100%` - a host at full width with a 260px box inside it is a
       * widget that is wide but looks centred and narrow.
       *
       * The host is `flex`, not `block`. The inner box is `display:inline-block`, and an
       * inline-block child of a block box sits on a text baseline, which leaves the font's
       * descender space underneath - measured as 6px of dead area (host 64px around a 58px
       * box) that read as an uneven gap before the button. A flex child has no baseline to
       * sit on, so the host is exactly the widget.
       *
       * The width is a percentage rather than a breakpoint pair on purpose: the form is
       * `max-w-sm` inside the page's `p-6`/`md:p-10` padding, so its own width already
       * carries every breakpoint. Restating them here would be a second copy of a number
       * that already changes with the viewport, and the two would drift.
       *
       * `[--cap-*]` overrides follow the theme so it does not arrive as a white rectangle
       * in the dark UI.
       */}
      {ready ? (
        <cap-widget
          ref={ref as React.Ref<CapWidgetElement>}
          data-cap-api-endpoint={endpoint}
          data-cap-i18n-initial-state="Verify you are human"
          data-cap-i18n-verifying-label="Verifying"
          data-cap-i18n-solved-label="Verified"
          data-cap-i18n-error-label="Try again"
          className={cn(
            "flex w-full",
            "[--cap-widget-width:100%]",
            "[--cap-background:var(--card)] [--cap-border-color:var(--border)] [--cap-color:var(--foreground)] [--cap-checkbox-background:var(--muted)] [--cap-checkbox-border:1px_solid_var(--input)] [--cap-font:var(--font-sans)]",
            className,
          )}
        />
      ) : (
        // Holds the widget's exact box so the form does not jump when it arrives.
        <div className="h-[58px] w-full animate-pulse rounded-[14px] bg-muted" />
      )}
    </Field>
  )
}

/**
 * The React element name, declared for TypeScript.
 *
 * `cap-widget` is a custom element, so JSX needs it in `JSX.IntrinsicElements` or `tsc`
 * rejects the tag. The library ships this declaration in `cap.d.ts`, but that file is only
 * loaded by an `import` - and this component deliberately imports the library at runtime
 * rather than statically, so the augmentation is repeated here instead of relying on a
 * module that may never be imported during a typecheck.
 */
declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "cap-widget": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        "data-cap-api-endpoint"?: string
        "data-cap-hidden-field-name"?: string
        "data-cap-worker-count"?: string
        "data-cap-i18n-initial-state"?: string
        "data-cap-i18n-verifying-label"?: string
        "data-cap-i18n-solved-label"?: string
        "data-cap-i18n-error-label"?: string
        "data-cap-i18n-required-label"?: string
        "data-cap-troubleshooting-url"?: string
        required?: boolean
        ref?: React.Ref<CapWidgetElement>
      }
    }
  }
}
