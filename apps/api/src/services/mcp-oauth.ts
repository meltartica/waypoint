/**
 * The OAuth flow for a remote MCP server: start it, finish it, and keep the stored
 * token usable.
 *
 * The flow is the MCP 2025-11-25 one, in order: discover the authorization server,
 * register this gateway as a client (once per server), send the operator to the
 * authorization endpoint with a PKCE challenge and an RFC 8707 `resource`, then
 * exchange the code at the token endpoint and store the result on the server row.
 *
 * Two things live here rather than in a cron:
 *
 *  - **The pending flow is a database row** (`mcp_oauth_states`), like `OidcState`,
 *    so a callback that lands on another replica still finds it. It is deleted when
 *    redeemed, whatever happens next, because a reusable state is a replayed grant.
 *  - **Refresh is lazy**, at the moment a call is about to be made. A background
 *    refresher would need to know every server's schedule; the call site already
 *    knows the token is about to be used, which is the only time freshness matters.
 *
 * The token never leaves the server: `describeAuth` reports the authorization
 * server's host and nothing else.
 */
import { randomBytes } from "node:crypto";
import { prisma } from "./prisma.js";
import { asAuth, mcpRequestHeaders, type OAuthAuth } from "./mcp-auth.js";
import { callbackUrl } from "./mcp-oauth-urls.js";
import {
  b64url,
  discover,
  pkcePair,
  registerClient,
  type AuthorizationServer,
  type Discovered,
} from "./mcp-oauth-discovery.js";

const STATE_TTL_MS = 10 * 60 * 1000;

/** Refresh a little early, so a token cannot expire in flight. */
const EXPIRY_LEEWAY_MS = 60_000;

const TOKEN_TIMEOUT_MS = 10_000;

export { callbackUrl, consoleReturnUrl } from "./mcp-oauth-urls.js";

/**
 * Start a flow and hand back the URL to send the browser to.
 *
 * Discovery and registration happen on every start rather than being cached on the
 * row: a client_id issued by an authorization server that later rotated its
 * registration endpoint is a failure that looks like "the button does nothing",
 * and the cost is two small GETs and one POST.
 */
export async function startMcpOAuth(opts: {
  serverId: string;
  userId: string;
  redirectUri: string;
}): Promise<string> {
  const row = await prisma.mcpServer.findFirst({
    where: { id: opts.serverId, userId: opts.userId },
  });
  if (!row) throw new Error("Server not found");
  if (row.transport !== "http" || !row.url) {
    throw new Error("OAuth applies to a remote (http) server");
  }

  const found: Discovered = await discover(row.url);
  const scope = found.scopes.join(" ");
  const client = await registerClient(found.meta, {
    redirectUri: opts.redirectUri,
    scope,
    clientName: "Waypoint",
  });

  const state = b64url(randomBytes(24));
  const { verifier, challenge } = pkcePair();

  await prisma.mcpOAuthState.create({
    data: {
      state,
      serverId: row.id,
      userId: opts.userId,
      codeVerifier: verifier,
      redirectUri: opts.redirectUri,
      resource: found.resource,
      tokenEndpoint: found.meta.tokenEndpoint,
      authorizationServer: found.authorizationServer,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      scope: scope || null,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });

  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: opts.redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    // RFC 8707: the token is bound to THIS MCP server, and the parameter is
    // required on the authorization request as well as the token request.
    resource: found.resource,
    ...(scope ? { scope } : {}),
  });
  return `${found.meta.authorizationEndpoint}?${params.toString()}`;
}

/** Post a form to the token endpoint and hand back the parsed body or throw. */
async function tokenRequest(endpoint: string, body: URLSearchParams): Promise<Record<string, unknown>> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    // The body can name the reason (invalid_grant, invalid_target); it cannot name a
    // secret, so it is safe to surface as an error message.
    throw new Error(`The authorization server refused the token request (${res.status}) ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("The authorization server returned a token that is not JSON");
  }
}

/**
 * The stored shape of a token response.
 *
 * `expiresAt` is an absolute epoch in milliseconds rather than `expires_in`,
 * because it is read at call time on another replica after an unknown delay, and a
 * relative number would need its own `issuedAt` to mean anything.
 */
function toStoredAuth(
  token: Record<string, unknown>,
  meta: { tokenEndpoint: string; clientId: string; clientSecret: string | null; resource: string; scope: string | null; authorizationServer: string },
  previous?: OAuthAuth,
): OAuthAuth {
  const accessToken = typeof token.access_token === "string" ? token.access_token : "";
  if (!accessToken) throw new Error("The authorization server returned no access token");
  const expiresIn = typeof token.expires_in === "number" ? token.expires_in : null;
  const refreshToken =
    typeof token.refresh_token === "string" ? token.refresh_token : (previous?.refreshToken ?? undefined);

  return {
    mode: "oauth",
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
    tokenEndpoint: meta.tokenEndpoint,
    clientId: meta.clientId,
    ...(meta.clientSecret ? { clientSecret: meta.clientSecret } : {}),
    resource: meta.resource,
    ...(meta.scope ? { scope: meta.scope } : {}),
    authorizationServer: meta.authorizationServer,
  };
}

/**
 * Redeem a callback's code and store the token on the server row.
 *
 * The state row is deleted FIRST: a code that arrives twice, or a duplicate
 * callback from a double-submitted page, must find nothing to redeem rather than
 * exchange the same code again.
 */
export async function completeMcpOAuth(opts: {
  state: string;
  code: string;
}): Promise<{ serverId: string }> {
  const pending = await prisma.mcpOAuthState.findUnique({ where: { state: opts.state } });
  if (!pending) throw new Error("Unknown or already used sign-in state");
  await prisma.mcpOAuthState.delete({ where: { state: opts.state } });
  if (pending.expiresAt.getTime() < Date.now()) {
    throw new Error("This sign-in took too long. Start it again.");
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.codeVerifier,
    resource: pending.resource,
  });
  if (pending.clientSecret) body.set("client_secret", pending.clientSecret);

  const token = await tokenRequest(pending.tokenEndpoint, body);
  const auth = toStoredAuth(token, {
    tokenEndpoint: pending.tokenEndpoint,
    clientId: pending.clientId,
    clientSecret: pending.clientSecret,
    resource: pending.resource,
    scope: pending.scope,
    authorizationServer: pending.authorizationServer,
  });

  await prisma.mcpServer.update({
    where: { id: pending.serverId },
    data: {
      auth: auth as never,
      // The stored health was earned without a token, so it is not evidence about
      // this server any more.
      status: null,
      statusMessage: null,
      toolCount: null,
      lastCheckedAt: null,
    },
  });
  return { serverId: pending.serverId };
}

/**
 * The credential to send, refreshed if it is about to expire.
 *
 * Returns the auth as-is when it is an API key (nothing to refresh), when the
 * server never said when the token expires, or when there is no refresh token:
 * in every one of those cases a 401 from the server is more honest than a refresh
 * attempt that cannot succeed.
 */
export async function ensureFreshAuth(server: { id: string; auth?: unknown }): Promise<unknown> {
  const auth = asAuth(server.auth);
  if (!auth || auth.mode !== "oauth") return server.auth;
  if (!auth.expiresAt || auth.expiresAt - EXPIRY_LEEWAY_MS > Date.now()) return auth;
  if (!auth.refreshToken) return auth;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: auth.refreshToken,
    client_id: auth.clientId,
    resource: auth.resource,
  });
  if (auth.clientSecret) body.set("client_secret", auth.clientSecret);

  try {
    const token = await tokenRequest(auth.tokenEndpoint, body);
    const next = toStoredAuth(
      token,
      {
        tokenEndpoint: auth.tokenEndpoint,
        clientId: auth.clientId,
        clientSecret: auth.clientSecret ?? null,
        resource: auth.resource,
        scope: auth.scope ?? null,
        authorizationServer: auth.authorizationServer,
      },
      auth,
    );
    await prisma.mcpServer.update({ where: { id: server.id }, data: { auth: next as never } });
    return next;
  } catch {
    /*
     * A failed refresh returns the expired token, so the call fails as a 401 and
     * the operator sees "reconnect" in the dashboard. Throwing here would turn a
     * credential problem into a broken chat turn.
     */
    return auth;
  }
}

/** The authorization server's document, exposed for the start route's error text. */
export type { AuthorizationServer };

/**
 * The headers for one outbound MCP request, with a stale OAuth token refreshed.
 *
 * One function so `callHttp` stays a single call site: it is the only place a
 * refresh may happen, and mixing "which auth mode is this" into the transport is
 * how the API-key path and the OAuth path would drift apart.
 */
export async function outboundHeaders(opts: {
  server: { id: string; auth?: unknown };
  sessionId?: string;
  protocolVersion: string;
}): Promise<Record<string, string>> {
  return mcpRequestHeaders({
    auth: await ensureFreshAuth(opts.server),
    sessionId: opts.sessionId,
    protocolVersion: opts.protocolVersion,
  });
}
