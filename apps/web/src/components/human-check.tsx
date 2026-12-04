import { Captcha, type CaptchaConfig } from "@/components/captcha"
import { Turnstile } from "@/components/turnstile"

/**
 * The one place a page asks for a human.
 *
 * `/auth/captcha` names the provider; this picks the widget. A caller should not branch on
 * `provider` itself, because the fallback is the subtle part: a server that predates the
 * choice setting sends no provider at all, and the only widget it could ever have served is
 * Cap. Reading that as "no widget" would quietly turn the check off during a rolling upgrade.
 *
 * The props are the intersection of the two widgets' vocabularies (`onToken`, `onError`,
 * `resetSignal`, `disabled`, `id`, `className`), so a caller writes one call and gets whichever
 * widget the instance is configured for.
 */

export type ProviderConfig = Pick<
  CaptchaConfig,
  "provider" | "siteKey" | "apiEndpoint" | "assetsBase" | "scriptUrl"
>

export interface HumanCheckProps {
  config: ProviderConfig
  onToken: (token: string | null) => void
  onError?: (message: string | null) => void
  /** Bump after a submit attempt: both providers issue tokens that are redeemable once. */
  resetSignal?: number
  disabled?: boolean
  id?: string
  className?: string
}

/** `cap` is also the answer for a server too old to send a provider. */
export function humanCheckProvider(config: ProviderConfig): "cap" | "turnstile" {
  return config.provider ?? "cap"
}

export function HumanCheck({ config, ...rest }: HumanCheckProps) {
  // No site key means the chosen mode has no keys; the page shows that as a notice instead of
  // an empty box. Rendering nothing here is the honest answer - a widget without a site key
  // cannot be built, and a placeholder would look like a widget that failed to load.
  if (!config.siteKey) return null

  if (humanCheckProvider(config) === "turnstile") {
    return <Turnstile siteKey={config.siteKey} scriptUrl={config.scriptUrl} {...rest} />
  }

  return (
    <Captcha
      siteKey={config.siteKey}
      apiEndpoint={config.apiEndpoint}
      assetsBase={config.assetsBase}
      {...rest}
    />
  )
}
