/**
 * Which human check this instance asks for, and the credentials that make it runnable.
 *
 * Three providers answer one question - prove a person is there before a password is
 * checked - and differ only in where the challenge is served and who verifies the token:
 *
 * - `cap-local` - the Cap container this compose stack ships. nginx proxies `/cap/`, so the
 *   browser stays on one origin and Cap needs no CORS grant.
 * - `cap-remote` - a Cap instance on another host. Nothing here serves it, so the browser
 *   calls it cross-origin (its `CORS_ORIGIN` must list this site) and the API reaches it
 *   over the network.
 * - `turnstile` - Cloudflare's hosted challenge: one fixed script, one siteverify endpoint,
 *   nothing to deploy and nothing to keep alive.
 *
 * The MODE is an instance setting (`auth.humanCheck`): an operator switches it from the
 * dashboard. The CREDENTIALS are environment variables and stay there - `instance-settings`
 * is rendered by the dashboard, and a widget secret is not a value to display.
 *
 * Its two readers both import this file on purpose. The registry needs the default, the gate
 * needs the credentials, and "both keys must be present" is the whole switch; two copies of
 * that rule would drift apart exactly when a provider is half-configured, which is the state
 * where a wrong answer locks the operator out of the page that fixes it.
 */

export type HumanCheckMode = "off" | "cap-local" | "cap-remote" | "turnstile";

/** The dashboard's choices, in the order an operator should consider them. */
export const HUMAN_CHECK_OPTIONS: ReadonlyArray<{ value: HumanCheckMode; label: string }> = [
  { value: "off", label: "Off" },
  { value: "cap-local", label: "Cap, this stack's container" },
  { value: "cap-remote", label: "Cap, another origin" },
  { value: "turnstile", label: "Cloudflare Turnstile" },
];

/** A site key plus its secret: the pair without which a provider cannot be used at all. */
export interface HumanCheckCredentials {
  siteKey: string;
  secretKey: string;
}

const env = (name: string): string => process.env[name]?.trim() ?? "";

/** Both Cap keys, or null. `CAP_SECRET_KEY` is the site's key secret, never `CAP_ADMIN_KEY`. */
export function capCredentials(): HumanCheckCredentials | null {
  const siteKey = env("CAP_SITE_KEY");
  const secretKey = env("CAP_SECRET_KEY");
  return siteKey && secretKey ? { siteKey, secretKey } : null;
}

/** Both Turnstile keys, or null. */
export function turnstileCredentials(): HumanCheckCredentials | null {
  const siteKey = env("TURNSTILE_SITE_KEY");
  const secretKey = env("TURNSTILE_SECRET_KEY");
  return siteKey && secretKey ? { siteKey, secretKey } : null;
}

/** Where the API container reaches Cap when this stack runs it. */
export function capLocalEndpoint(): string {
  return (env("CAP_ENDPOINT") || "http://cap:3000").replace(/\/+$/, "");
}

/** The base URL of a Cap instance elsewhere, without a trailing slash. Empty when unset. */
export function capRemoteEndpoint(): string {
  return env("CAP_REMOTE_URL").replace(/\/+$/, "");
}

/**
 * The mode a fresh install starts in.
 *
 * `CAP_REMOTE_URL` is what tells the two Cap modes apart, so an installation that already had
 * `CAP_SITE_KEY` + `CAP_SECRET_KEY` keeps doing exactly what it did (`cap-local`): adding a
 * setting must not change what an existing stack does. Turnstile is the default only when it
 * is the only thing configured.
 */
export function defaultHumanCheckMode(): HumanCheckMode {
  if (capCredentials()) return capRemoteEndpoint() ? "cap-remote" : "cap-local";
  if (turnstileCredentials()) return "turnstile";
  return "off";
}
