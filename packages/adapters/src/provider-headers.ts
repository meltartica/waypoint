import { resolveClientProfile } from "./client-profiles.js";

/**
 * Merge a caller's custom headers into a provider's own.
 *
 * `ProviderConfig.customHeaders` is a per-caller overlay (see
 * `provider-config.ts` in the API), and every adapter has to apply it, because
 * each one builds its own HTTP client. Centralising the merge here keeps the
 * precedence rule in one place instead of in nineteen constructors.
 *
 * **The provider's own headers win.** A user adding a tenant id or a routing hint
 * must not be able to shadow `Authorization`, the Codex client identity, or
 * Copilot's token headers - breaking authentication from a settings field is not
 * a feature, and the failure would look like a provider outage.
 */
export function withCustomHeaders(
  own: Record<string, string> | undefined,
  account: { customHeaders?: Record<string, string> | null; clientProfile?: string | null } | null | undefined,
): Record<string, string> | undefined {
  const custom = account?.customHeaders;
  /*
   * The client profile sits BETWEEN the two, and is applied here rather than in each adapter:
   * this is the single seam all twelve providers already call, and the one that knows both the
   * account and the headers being built. See `client-profiles.ts` for the precedence argument.
   */
  const identity = clientIdentityHeaders(account);
  if ((!custom || Object.keys(custom).length === 0) && Object.keys(identity).length === 0) return own;
  return { ...(custom ?? {}), ...identity, ...(own ?? {}) };
}

/**
 * The identity headers a profile contributes.
 *
 * A `User-Agent` only, today: it is the one header both references restate, and inventing
 * companions for it would be guessing at a check nobody has documented.
 */
function clientIdentityHeaders(
  account: { clientProfile?: string | null } | null | undefined,
): Record<string, string> {
  const resolved = resolveClientProfile(account);
  return resolved.userAgent ? { "User-Agent": resolved.userAgent } : {};
}

/**
 * The same rule for a plain header object (fetch/axios call sites, which set
 * their own headers inline rather than through a client constructor).
 */
export function withCustomHeadersInline(
  own: Record<string, string>,
  account: { customHeaders?: Record<string, string> | null; clientProfile?: string | null } | null | undefined,
): Record<string, string> {
  return withCustomHeaders(own, account) ?? own;
}
