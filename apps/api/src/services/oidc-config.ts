/**
 * SSO configuration, and the callback URL for the origin a flow runs on.
 *
 * Split out of `oidc.ts` when the chat shell became a second origin: the protocol half
 * (discovery, PKCE, id_token verification, role mapping, tickets) is already the largest
 * service in the API and had no room for the one question this file answers - *which* URL
 * this gateway tells the provider to call back.
 *
 * That question only exists because of the two-origin split. The console (:3000) and the
 * chat shell (:3100) hold separate browser sessions on purpose, so a sign-in that starts
 * on one of them has to return to that one; a single fixed callback URL signs you in on
 * the shell you were not looking at, which leaves the other one unusable for an account
 * that has no password.
 *
 * Nothing here touches the network or the database: `oidcConfig` reads env, and
 * `redirectUriFor` is pure, which is why the tests for it need no fixtures.
 */

import { logger } from "@waypoint/utils";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  /**
   * The callback URL used when the origin the flow started on has no entry of its own.
   * Kept as a single value because that is what a one-origin deployment configures.
   */
  redirectUri: string;
  /**
   * Every callback URL this gateway may be reached on - one per browser origin.
   *
   * The provider validates `redirect_uri` against the value registered with it AND against
   * the one sent in the code exchange, so both ends of one flow have to agree exactly.
   */
  redirectUris: string[];
  scopes: string;
  buttonLabel: string;
  /** Claim carrying the user's groups/roles. */
  roleClaim: string;
  /** Claim value -> gateway role name. */
  roleMap: Record<string, string>;
  defaultRole: string;
  autoCreate: boolean;
  allowedDomains: string[];
  allowedGroups: string[];
}

/** The path every origin serves the callback on; only the origin varies. */
export const OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";

const DEFAULT_REDIRECT_URI = `http://localhost:3000${OIDC_CALLBACK_PATH}`;

/** Read the configuration. Returns null when SSO is not configured at all. */
export function oidcConfig(): OidcConfig | null {
  const issuer = process.env.OIDC_ISSUER?.trim();
  const clientId = process.env.OIDC_CLIENT_ID?.trim();
  if (!issuer || !clientId) return null;

  let roleMap: Record<string, string> = {};
  const rawMap = process.env.OIDC_ROLE_MAP?.trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        roleMap = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>)
            .filter(([, v]) => typeof v === "string")
            .map(([k, v]) => [k, String(v)]),
        );
      }
    } catch {
      // A malformed map is ignored with a warning rather than disabling SSO: the
      // fallback role still works, and silently refusing every login would be worse.
      logger.warn("OIDC_ROLE_MAP is not valid JSON; ignoring it and using the default role.");
    }
  }

  const list = (value: string | undefined) =>
    (value ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  // Comma-separated, so `OIDC_REDIRECT_URI` keeps working unchanged with one value and
  // covers both origins with two. A single variable beats a second one that has to be
  // kept in step with the first.
  const redirectUris = parsedRedirectUris(process.env.OIDC_REDIRECT_URI);

  return {
    issuer: issuer.replace(/\/+$/, ""),
    clientId,
    clientSecret: process.env.OIDC_CLIENT_SECRET?.trim() || null,
    redirectUri: redirectUris[0] ?? DEFAULT_REDIRECT_URI,
    redirectUris,
    scopes: process.env.OIDC_SCOPES?.trim() || "openid email profile",
    buttonLabel: process.env.OIDC_BUTTON_LABEL?.trim() || "Sign in with SSO",
    roleClaim: process.env.OIDC_ROLE_CLAIM?.trim() || "groups",
    roleMap,
    defaultRole: process.env.OIDC_DEFAULT_ROLE?.trim() || "viewer",
    autoCreate: (process.env.OIDC_AUTO_CREATE ?? "true").toLowerCase() !== "false",
    allowedDomains: list(process.env.OIDC_ALLOWED_DOMAINS),
    allowedGroups: list(process.env.OIDC_ALLOWED_GROUPS),
  };
}

/** The raw list, always at least one entry: an empty allowlist would fall back to nothing. */
function parsedRedirectUris(value: string | undefined): string[] {
  const uris = (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return uris.length > 0 ? uris : [DEFAULT_REDIRECT_URI];
}

export function oidcEnabled(): boolean {
  return oidcConfig() !== null;
}

/**
 * The callback URL for the origin this flow is running on.
 *
 * Both ends of one flow must name the same `redirect_uri`: the authorization request, and
 * the code exchange the provider validates it against. They are also computed in different
 * requests - the start is an XHR that carries `Origin`, the callback is a top-level
 * navigation that carries only `Host` - so both sides call this with whatever origin they
 * can derive and get the same answer as long as that origin is configured.
 *
 * An origin that is NOT in the list falls back to the first configured URL rather than
 * being trusted: the list is the allowlist, and a gateway reachable on some extra hostname
 * must not mint callback URLs for it on demand.
 */
export function redirectUriFor(config: OidcConfig, origin: string | null): string {
  if (!origin) return config.redirectUri;
  const candidate = callbackOn(origin);
  if (!candidate) return config.redirectUri;
  const known = config.redirectUris.some((uri) => sameUri(uri, candidate));
  return known ? candidate : config.redirectUri;
}

/** `http://localhost:3100` -> `http://localhost:3100/api/auth/oidc/callback`. */
function callbackOn(origin: string): string | null {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${url.host}${OIDC_CALLBACK_PATH}`;
  } catch {
    return null;
  }
}

/** Scheme, host and path - not the query, which neither side sends. */
function sameUri(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.protocol === right.protocol && left.host === right.host && left.pathname.replace(/\/+$/, "") === right.pathname.replace(/\/+$/, "");
  } catch {
    return a.trim() === b.trim();
  }
}
