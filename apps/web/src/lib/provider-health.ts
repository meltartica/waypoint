/**
 * Is this provider usable right now?
 *
 * Three states, and they are the three an operator acts on differently:
 *
 *   none  no account - grey. "I have not set this up."
 *   bad   an account exists and cannot serve - red. An expired or missing credential, a session that
 *         lapsed, or every account switched off. This is the one that needs a hand: it looks
 *         configured in every list and only fails when a request arrives.
 *   ok    at least one account can serve - green.
 *
 * Deliberately NOT "how many accounts": the question a card answers is "will routing to this
 * provider work", and ten expired accounts answer it worse than one healthy one.
 */
export type ProviderHealthTone = "none" | "bad" | "ok"

export interface ProviderHealth {
  tone: ProviderHealthTone
  /** What the dot means, for the tooltip and the accessible name. */
  label: string
}

/** The fields of `GET /accounts` this decision reads. Deliberately narrow. */
interface HealthAccount {
  active?: boolean
  /**
   * Reported by the API because every credential field in the list is blanked.
   *
   * Without it this file concluded "no credential" for a keyed provider - `apiKey` is `undefined` in
   * the payload (only `apiKeyMasked` survives), so working accounts drew the red dot. Presence is
   * not a secret; the value still never leaves the API.
   */
  hasCredential?: boolean
  apiKey?: string | null
  hasSessionCookie?: boolean | null
  sessionCookie?: string | null
  accessToken?: string | null
  /** Unix **seconds** for OAuth providers. */
  tokenExpiresAt?: number | null
  /** ISO string for web-session providers. */
  sessionExpiresAt?: string | null
}

function expiresAt(account: HealthAccount): number | null {
  if (account.sessionExpiresAt) {
    const parsed = new Date(account.sessionExpiresAt).getTime()
    return Number.isNaN(parsed) ? null : parsed
  }
  // Seconds, not milliseconds: reading it as the wrong unit puts the deadline 50 years out.
  if (account.tokenExpiresAt) return account.tokenExpiresAt * 1000
  return null
}

/**
 * Whether a single account can serve a request.
 *
 * An account with no credential at all is counted as unusable rather than assumed fine: the account
 * row exists, the request would 401, and that is exactly the state worth showing in red.
 */
function canServe(account: HealthAccount, now: number): { ok: boolean; reason: string } {
  if (account.active === false) return { ok: false, reason: "switched off" };

  const credential =
    account.hasCredential === true
      ? "credential"
      : account.apiKey ??
        account.accessToken ??
        (account.sessionCookie || account.hasSessionCookie ? "session" : null);
  if (!credential) return { ok: false, reason: "no credential" };

  const expires = expiresAt(account);
  if (expires !== null && expires <= now) return { ok: false, reason: "credential expired" };

  return { ok: true, reason: "ready" };
}

/**
 * The provider's state, from every account it has.
 *
 * One healthy account is enough for green - routing will find it. If none is healthy, the first
 * failure reason is reported, because "expired" and "switched off" call for different fixes.
 */
export function providerHealth(accounts: HealthAccount[] | null | undefined, now = Date.now()): ProviderHealth {
  if (!accounts || accounts.length === 0) return { tone: "none", label: "Not configured" };

  const states = accounts.map((account) => canServe(account, now));
  if (states.some((state) => state.ok)) return { tone: "ok", label: "Ready" };

  const reason = states[0]?.reason ?? "unusable";
  return { tone: "bad", label: reason.charAt(0).toUpperCase() + reason.slice(1) };
}

/** The dot's classes, so the three tones look the same everywhere they are drawn. */
export function healthDotClass(tone: ProviderHealthTone): string {
  if (tone === "ok") return "bg-emerald-500";
  if (tone === "bad") return "bg-destructive";
  return "bg-muted-foreground/30";
}
