/**
 * Who the request says it is.
 *
 * A subscription is often gated on the CLIENT, not the credential: the same OAuth token or key
 * is accepted from the vendor's own app and refused from anything else, because the vendor
 * checks the `User-Agent` (and occasionally a companion header) before it looks at the token.
 * A gateway that relays the token but announces itself is therefore indistinguishable from a
 * third-party tool scraping a subscription, and gets the 401 - which looks like a broken key.
 *
 * This registry answers one question - "what does this account's request claim to be" - and
 * `provider-headers.ts` applies the answer at the one seam every adapter already uses, so a
 * profile cannot be honoured by twelve providers and forgotten by the thirteenth.
 *
 * ## Precedence, and why it is this way round
 *
 *   custom headers (the caller's ProviderConfig)  <  client profile  <  the provider's own headers
 *
 * The provider's own headers still win, because they carry `Authorization`, the pinned
 * `anthropic-version` and Codex's `client_version` - a settings field that can shadow those is
 * how a subscription account stops authenticating. The profile beats the caller's overlay
 * because the profile IS the identity being asked for; a tenant-id header must not be able to
 * make "OpenCode" send GitHub Copilot's UA.
 *
 * ## What this is not
 *
 * Nothing here invents a flow, a token or a signature. A profile only restates the `User-Agent`
 * (and any header the upstream documents) that the vendor's own client sends, with a version
 * pinned to a real release. `waypoint` - the default - restates nothing.
 */

/** One selectable identity. `userAgent` may contain `{version}`. */
export interface ClientProfile {
  id: string;
  label: string;
  /** Shown beside the select: which providers it is meant for, and what it is for. */
  hint: string;
  userAgent: string;
  /** Substituted into `userAgent`. A pinned real release, never "latest". */
  version?: string;
}

/**
 * The profiles, in the order the UI offers them.
 *
 * `mistral-vibe` restates `vibe/utils/http.py`'s User-Agent for a Mistral-bound request
 * (`mistral-client-python/Mistral-Vibe/<release>`), which is what the Mistral Vibe client sends
 * and what a Mistral account's ID-token grant is accepted from.
 *
 * `opencode` restates the OpenCode CLI's own `User-Agent` (`opencode/<release>`); it is the
 * identity the OpenCode Zen / Go endpoints are opened for.
 */
export const CLIENT_PROFILES: ClientProfile[] = [
  {
    id: "waypoint",
    label: "Waypoint (default)",
    hint: "Send no client identity of its own. Right for every API key.",
    userAgent: "",
  },
  {
    id: "mistral-vibe",
    label: "Mistral Vibe",
    hint: "For Mistral accounts signed in through OAuth rather than an API key.",
    userAgent: "mistral-client-python/Mistral-Vibe/{version}",
    version: "3.2.0",
  },
  {
    id: "opencode",
    label: "OpenCode",
    hint: "For OpenCode Zen and OpenCode Go endpoints.",
    userAgent: "opencode/latest/{version}/desktop",
    version: "2.6.4",
  },
];

/** The default when an account has no choice stored: say nothing. */
export const DEFAULT_CLIENT_PROFILE = "waypoint";

export interface ResolvedClientProfile {
  id: string;
  /** The string to send as `User-Agent`, or null when the profile says nothing. */
  userAgent: string | null;
}

/**
 * Turn an account's stored choice into the identity to send.
 *
 * An unknown id resolves to the default rather than throwing: the column is user-editable and
 * a stale value from an older build must not fail every request that account serves. Saying
 * nothing is the safe fallback - it is exactly what the gateway did before profiles existed.
 */
export function resolveClientProfile(
  account: { clientProfile?: string | null } | null | undefined,
): ResolvedClientProfile {
  const wanted = (account?.clientProfile ?? "").trim() || DEFAULT_CLIENT_PROFILE;
  const profile = CLIENT_PROFILES.find((entry) => entry.id === wanted);
  if (!profile) return { id: DEFAULT_CLIENT_PROFILE, userAgent: null };

  const userAgent = profile.userAgent.replace("{version}", profile.version ?? "");
  return { id: profile.id, userAgent: userAgent.length > 0 ? userAgent : null };
}

/** Whether a value is one this build offers, for the write path to refuse the rest. */
export function isKnownClientProfile(id: string): boolean {
  return CLIENT_PROFILES.some((entry) => entry.id === id);
}
