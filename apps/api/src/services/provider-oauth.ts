/**
 * "Sign in with your account" for a provider, using the flow the provider publishes.
 *
 * Two providers, one mechanism. The shape is the device authorization grant (RFC 8628), chosen
 * over a loopback redirect for a reason worth stating: this gateway normally runs in Docker, where
 * a browser on the host cannot reach a listener inside the container at `127.0.0.1:<port>` - the
 * callback would need the port published and the address the operator's browser uses, which are
 * two deployment facts nobody has at the moment they click Sign in. The device flow needs neither:
 * the browser goes to the provider, the gateway polls. Copilot in this repo already works that way.
 *
 * - **Mistral** publishes everything needed. `https://auth.mistral.ai/.well-known/openid-configuration`
 *   advertises `device_authorization_endpoint` and S256; the client id below is the one their own
 *   CLI ships (`vibe/setup/auth/_oidc_config.py`). The ID token is the bearer for
 *   `api.mistral.ai`, and `x-external-organization-id` must name the organization the token
 *   belongs to, which is read from `GET /v1/users/me/workspaces`.
 * - **OpenCode** does not publish an OAuth authorization server: their CLI asks their own API which
 *   connect methods an integration has, at runtime. There is no value to restate, so this flow is
 *   configured by the deployment instead (`OPENCODE_OAUTH_*`), the same way SSO is configured by
 *   `OIDC_ISSUER`. Missing configuration means the button is not offered - a mode whose keys are
 *   absent is a no-op, never a locked door.
 *
 * Nothing here stores a secret in a response: the start response carries the user code and the URL
 * the operator visits, which is all a device flow ever hands out.
 */
import { prisma } from "./prisma.js";

/** How a provider's device flow is addressed and what the resulting account looks like. */
export interface ProviderOAuthFlow {
  provider: string;
  label: string;
  clientId: string;
  deviceEndpoint: string;
  tokenEndpoint: string;
  /** Sent on both the device request and the token request where the provider wants it. */
  audience?: string;
  scope: string;
  /** Where to read the account's organization, when the API needs it back as a header. */
  workspacesUrl?: string;
  /** Which credential the adapter will send as the bearer. */
  bearer: "id_token" | "access_token";
  /** OpenCode's Console speaks JSON on the device/token endpoints, not form bodies. */
  json?: boolean;
  /** Extra fields OpenCode requires on the device request (`supports_org_scope`). */
  deviceExtra?: Record<string, string | boolean>;
}

const MISTRAL_DEFAULT_ISSUER = "https://auth.mistral.ai";

/** Mistral's published values. The client id is the public one their CLI is built with. */
function mistralFlow(): ProviderOAuthFlow {
  const issuer = (process.env.MISTRAL_OAUTH_ISSUER?.trim() || MISTRAL_DEFAULT_ISSUER).replace(/\/+$/, "");
  return {
    provider: "mistral",
    label: "Mistral account",
    clientId: process.env.MISTRAL_OAUTH_CLIENT_ID?.trim() || "829da7e7-628f-4795-829a-8cca609c76d4",
    deviceEndpoint: `${issuer}/oauth2/device/auth`,
    tokenEndpoint: `${issuer}/oauth2/token`,
    audience: (process.env.MISTRAL_OAUTH_AUDIENCE?.trim() || "https://api.mistral.ai").replace(/\/+$/, ""),
    scope: "openid offline_access email profile",
    workspacesUrl: "https://api.mistral.ai/v1/users/me/workspaces",
    bearer: "id_token",
  };
}

/**
 * OpenCode's published device flow (`anomalyco/opencode`: client_id
 * `opencode-cli`, JSON bodies, `supports_org_scope: true`, response carries
 * `org_id`). Offered for both OpenCode providers; env overrides remain.
 */
function opencodeFlows(): ProviderOAuthFlow[] {
  const server = (process.env.OPENCODE_OAUTH_SERVER_URL?.trim() || "https://opencode.ai/console").replace(
    /\/+$/,
    "",
  );
  const deviceEndpoint =
    process.env.OPENCODE_OAUTH_DEVICE_URL?.trim() || `${server}/auth/device/code`;
  const tokenEndpoint = process.env.OPENCODE_OAUTH_TOKEN_URL?.trim() || `${server}/auth/device/token`;
  const clientId = process.env.OPENCODE_OAUTH_CLIENT_ID?.trim() || "opencode-cli";
  return ["opencode_zen", "opencode_go"].map((provider) => ({
    provider,
    label: "OpenCode account",
    clientId,
    deviceEndpoint,
    tokenEndpoint,
    scope: "",
    bearer: "access_token" as const,
    json: true,
    deviceExtra: { supports_org_scope: true },
  }));
}

/** Every flow this deployment can offer, in the order the console lists them. */
export function providerOAuthFlows(): ProviderOAuthFlow[] {
  return [mistralFlow(), ...opencodeFlows()];
}

export function flowFor(provider: string): ProviderOAuthFlow | null {
  return providerOAuthFlows().find((flow) => flow.provider === provider) ?? null;
}

/** Content type for the flow's request bodies (OpenCode Console requires JSON). */
export function bodyContentType(flow: ProviderOAuthFlow): string {
  return flow.json ? "application/json" : "application/x-www-form-urlencoded";
}

/** The device grant request body: JSON for OpenCode, form for Mistral. */
export function deviceRequestBody(flow: ProviderOAuthFlow): string {
  if (flow.json) {
    return JSON.stringify({ client_id: flow.clientId, ...(flow.deviceExtra ?? {}) });
  }
  const params = new URLSearchParams({ client_id: flow.clientId, scope: flow.scope });
  // Mistral's grant wants the audience it will be spent against; a provider without one must not
  // receive an empty parameter, which some authorization servers reject outright.
  if (flow.audience) params.set("audience", flow.audience);
  return params.toString();
}

/** The poll request: the device code, and nothing else that could identify a user. */
export function pollRequestBody(flow: ProviderOAuthFlow, deviceCode: string): string {
  const grant = "urn:ietf:params:oauth:grant-type:device_code";
  if (flow.json) {
    return JSON.stringify({ client_id: flow.clientId, device_code: deviceCode, grant_type: grant });
  }
  const params = new URLSearchParams({
    client_id: flow.clientId,
    device_code: deviceCode,
    // The RFC 8628 grant type. `authorization_code` here is the single most common mistake and the
    // server answers `unsupported_grant_type`, which reads like a wrong endpoint.
    grant_type: grant,
  });
  if (flow.audience) params.set("audience", flow.audience);
  return params.toString();
}

/** What a token response is allowed to say, with nothing invented. */
export interface TokenSet {
  idToken: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  /** OpenCode's workspace/org id returned directly by the device grant. */
  orgId?: string | null;
  /** Unix seconds, or null when the provider did not say (then the account never auto-expires). */
  expiresAt: number | null;
  /** Present when the grant is still pending, or when it failed. */
  error: string | null;
}

/**
 * Read a token endpoint's answer.
 *
 * A device grant is polled, so "no tokens yet" is the normal case and must not be an error:
 * `authorization_pending` and `slow_down` are progress, exactly as in GitHub's device flow. They
 * surface as `error` with no tokens, which the route reports as "still waiting".
 */
export function parseTokenResponse(body: unknown, now = Date.now()): TokenSet {
  const payload = (body ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  const seconds = Number(payload.expires_in);
  return {
    idToken: text(payload.id_token),
    accessToken: text(payload.access_token),
    refreshToken: text(payload.refresh_token),
    orgId: text(payload.org_id),
    expiresAt: Number.isFinite(seconds) && seconds > 0 ? Math.floor(now / 1000) + seconds : null,
    error: text(payload.error),
  };
}

/** A device grant's first answer: the code to show and the URL to open. */
export interface DeviceGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** The URI with the code pre-filled, when the provider offers one. */
  verificationUriComplete: string | null;
  intervalSeconds: number;
  expiresInSeconds: number;
}

export function parseDeviceResponse(body: unknown): DeviceGrant | null {
  const payload = (body ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  const deviceCode = text(payload.device_code);
  const userCode = text(payload.user_code);
  const verificationUri = text(payload.verification_uri) ?? text(payload.verification_url);
  if (!deviceCode || !userCode || !verificationUri) return null;

  const interval = Number(payload.interval);
  const expires = Number(payload.expires_in);
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: text(payload.verification_uri_complete),
    // A server that omits the interval means five seconds (RFC 8628 §3.2). Polling faster is how a
    // working sign-in earns `slow_down` and appears to stall.
    intervalSeconds: Number.isFinite(interval) && interval > 0 ? interval : 5,
    expiresInSeconds: Number.isFinite(expires) && expires > 0 ? expires : 900,
  };
}

/** Resolve relative device URLs (OpenCode's /console/device) to the provider origin. */
export function absoluteVerificationUri(flow: ProviderOAuthFlow, uri: string): string {
  if (!uri || /^https?:\/\//i.test(uri)) return uri;
  return new URL(uri, new URL(flow.deviceEndpoint).origin).toString();
}

/**
 * The organization and workspace an ID token belongs to.
 *
 * `GET /v1/users/me/workspaces` is the only place they are named, and the organization is not
 * derivable from the token: Mistral's API requires it as `x-external-organization-id` on every
 * call. Shape is tolerated rather than trusted - an empty list means "signed in, no organization",
 * which is a real state (a personal account) and must not fail the sign-in.
 */
export function parseWorkspaces(body: unknown): {
  organizationId: string | null;
  workspaceId: string | null;
} {
  const rows = (body as { workspaces?: unknown })?.workspaces;
  if (!Array.isArray(rows)) return { organizationId: null, workspaceId: null };

  for (const row of rows) {
    const entry = (row ?? {}) as Record<string, unknown>;
    const organizationId =
      typeof entry.organization_id === "string" && entry.organization_id.length > 0
        ? entry.organization_id
        : null;
    if (!organizationId) continue;
    return {
      organizationId,
      workspaceId: typeof entry.id === "string" && entry.id.length > 0 ? entry.id : null,
    };
  }
  return { organizationId: null, workspaceId: null };
}

/**
 * Renew an expired token.
 *
 * A provider signed in by account has no key, and Mistral's ID token lives about an hour - without
 * this the account would silently stop serving after the first hour, which reads as the provider
 * having banned the gateway. The refresh grant needs only the client id (a public client) and the
 * stored refresh token.
 */
export async function refreshAccountTokens(
  flow: ProviderOAuthFlow,
  refreshToken: string,
): Promise<TokenSet> {
  const body = flow.json
    ? JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: flow.clientId,
      })
    : (() => {
        const params = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: flow.clientId,
        });
        if (flow.audience) params.set("audience", flow.audience);
        return params.toString();
      })();

  const response = await fetch(flow.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": bodyContentType(flow), accept: "application/json" },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  return parseTokenResponse(await response.json().catch(() => null));
}

/** The credential an adapter sends as the bearer, per the flow's own declaration. */
export function bearerFor(flow: ProviderOAuthFlow, tokens: TokenSet): string | null {
  return flow.bearer === "id_token" ? tokens.idToken ?? tokens.accessToken : tokens.accessToken ?? tokens.idToken;
}

/**
 * Create a new account for a completed sign-in.
 *
 * Each completed Add Account sign-in creates its own row (the Rust port already
 * does the same); updating the user's first matching account silently swallowed
 * the new login and left the account list unchanged. Token renewal is a separate
 * route keyed by account id.
 *
 * `mistral` is a provider that normally authenticates with a key; an account signed in by OAuth
 * therefore stores no key at all and puts the bearer in `accessToken`, which is what the adapter
 * prefers when `apiKey` is empty (see the provider spec). The organization goes in `orgId`, which
 * the adapter sends as a header - the same field OpenCode and Codex already use for their
 * provider-specific header.
 */
export async function saveAccount(
  flow: ProviderOAuthFlow,
  userId: string,
  tokens: TokenSet,
): Promise<{ accountId: string }> {
  const bearer = bearerFor(flow, tokens);
  if (!bearer) throw new Error("The provider returned no usable token.");

  const data = {
    accessToken: bearer,
    refreshToken: tokens.refreshToken,
    tokenExpiresAt: tokens.expiresAt,
    active: true,
  };

  const account = await prisma.account.create({
    data: {
      provider: flow.provider,
      nickname: flow.label,
      createdByUserId: userId,
      priority: 1,
      ...data,
    },
    select: { id: true },
  });
  return { accountId: account.id };
}
