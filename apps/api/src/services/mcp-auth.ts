/**
 * Credentials for a REMOTE MCP server: how they are stored, how they become
 * request headers, and how they are described back to the dashboard.
 *
 * Three rules this module exists to keep in one place:
 *
 *  1. **The secret never leaves the server.** The list and the edit form receive a
 *     summary (mode, the non-secret hint, the header NAMES), never a token. Without
 *     that, `mcp.view` would be a credential-reader for every remote server.
 *  2. **Credential headers lose to protocol headers.** `buildAuthHeaders` is spread
 *     FIRST in the transport, so an auth config that happens to set `Content-Type`
 *     cannot break the media types the MCP spec requires.
 *  3. **A header value is not a free-form string.** A CR or LF in any value is
 *     header injection, so it is rejected on write rather than escaped on use.
 *
 * Five shapes, because five is what remote servers actually ask for: a bearer
 * token, HTTP basic, a token under a custom scheme (`Token <value>`), a value sent
 * exactly as typed, and an arbitrary header map. OAuth is deliberately ABSENT:
 * an OAuth flow needs discovery, dynamic client registration, PKCE and a redirect
 * URI per origin, and half of that would be a button that cannot work.
 */

export interface BearerAuth {
  mode: "bearer";
  token: string;
}

export interface BasicAuth {
  mode: "basic";
  username: string;
  password: string;
}

export interface PrefixAuth {
  mode: "prefix";
  /** The scheme, e.g. `Token` or `ApiKey`. Sent as `<prefix> <token>`. */
  prefix: string;
  token: string;
}

export interface RawAuth {
  mode: "raw";
  /** The whole Authorization value, sent verbatim. */
  value: string;
}

export interface HeadersAuth {
  mode: "headers";
  headers: Record<string, string>;
}

/**
 * A token obtained by the OAuth flow (`mcp-oauth.ts`), never typed by a human.
 *
 * It is a stored credential like the others, with three extras that make refresh
 * possible: the token endpoint, the registered client, and the resource the token
 * is bound to. `expiresAt` is absolute epoch ms so a replica reading the row later
 * does not have to know when it was issued.
 */
export interface OAuthAuth {
  mode: "oauth";
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
  scope?: string;
  authorizationServer: string;
}

export type McpAuth = BearerAuth | BasicAuth | PrefixAuth | RawAuth | HeadersAuth | OAuthAuth;

export const AUTH_MODES = ["bearer", "basic", "prefix", "raw", "headers"] as const;

/** What the dashboard is allowed to see about a stored credential. */
export interface AuthSummary {
  mode: McpAuth["mode"];
  /** Username for basic, scheme for prefix. Never a secret. */
  hint: string | null;
  /** Header NAMES only, for the `headers` mode. */
  headerNames: string[];
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") return null;
    out[k] = v;
  }
  return out;
}

/**
 * A row's `auth` column, as a typed value.
 *
 * The column is `Json?`, so it can hold anything a previous version wrote. An
 * unrecognised shape returns `null` (treated as unauthenticated) instead of
 * throwing on every request: a malformed credential must not take the server
 * list down, and sending no Authorization header fails visibly as a 401.
 */
export function asAuth(value: unknown): McpAuth | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const mode = str(row.mode);

  if (mode === "bearer") {
    const token = str(row.token);
    return token ? { mode, token } : null;
  }
  if (mode === "basic") {
    const username = str(row.username);
    const password = str(row.password);
    return username && password ? { mode, username, password } : null;
  }
  if (mode === "prefix") {
    const prefix = str(row.prefix);
    const token = str(row.token);
    return prefix && token ? { mode, prefix, token } : null;
  }
  if (mode === "raw") {
    const value2 = str(row.value);
    return value2 ? { mode, value: value2 } : null;
  }
  if (mode === "headers") {
    const headers = stringRecord(row.headers);
    return headers && Object.keys(headers).length > 0 ? { mode, headers } : null;
  }
  if (mode === "oauth") {
    const accessToken = str(row.accessToken);
    const tokenEndpoint = str(row.tokenEndpoint);
    const clientId = str(row.clientId);
    const resource = str(row.resource);
    const authorizationServer = str(row.authorizationServer);
    if (!accessToken || !tokenEndpoint || !clientId || !resource || !authorizationServer) return null;
    return {
      mode,
      accessToken,
      tokenEndpoint,
      clientId,
      resource,
      authorizationServer,
      ...(str(row.refreshToken) ? { refreshToken: str(row.refreshToken)! } : {}),
      ...(str(row.clientSecret) ? { clientSecret: str(row.clientSecret)! } : {}),
      ...(str(row.scope) ? { scope: str(row.scope)! } : {}),
      ...(typeof row.expiresAt === "number" ? { expiresAt: row.expiresAt } : {}),
    };
  }
  return null;
}

/** A header name is an RFC 7230 token; a value may not carry CR or LF. */
export function isSafeHeader(name: string, value: string): boolean {
  if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(name)) return false;
  return !/[\r\n]/.test(value);
}

/**
 * The problem with an auth config's headers, or null.
 *
 * Called on WRITE (a 400) rather than escaped on use: a value with a newline in it
 * is either a bug or an attack, and neither should be quietly rewritten into a
 * header that does not mean what the operator typed.
 */
export function authHeaderProblem(auth: McpAuth): string | null {
  if (auth.mode !== "headers") return null;
  for (const [name, value] of Object.entries(auth.headers)) {
    if (!isSafeHeader(name, value)) return `Unsafe header: ${name || "(empty name)"}`;
  }
  return null;
}

/**
 * The credential headers for one request. Empty when there are none.
 *
 * `raw` and `prefix` write `Authorization`; `headers` writes whatever the operator
 * listed. The caller spreads this BEFORE its own headers so the protocol headers
 * (Content-Type, Accept, MCP-Protocol-Version) always win.
 */
export function buildAuthHeaders(auth: unknown): Record<string, string> {
  const parsed = asAuth(auth);
  if (!parsed) return {};

  if (parsed.mode === "bearer") return { Authorization: `Bearer ${parsed.token}` };
  if (parsed.mode === "basic") {
    // Buffer, not btoa: a password outside latin1 must survive, and btoa throws on it.
    const pair = Buffer.from(`${parsed.username}:${parsed.password}`, "utf8").toString("base64");
    return { Authorization: `Basic ${pair}` };
  }
  if (parsed.mode === "prefix") return { Authorization: `${parsed.prefix} ${parsed.token}` };
  if (parsed.mode === "raw") return { Authorization: parsed.value };
  if (parsed.mode === "oauth") return { Authorization: `Bearer ${parsed.accessToken}` };
  // Names are copied as written; safety was enforced on the way in.
  return { ...parsed.headers };
}

/** The summary the dashboard may see. Never includes a token, password or value. */
export function describeAuth(auth: unknown): AuthSummary | null {
  const parsed = asAuth(auth);
  if (!parsed) return null;
  if (parsed.mode === "basic") return { mode: parsed.mode, hint: parsed.username, headerNames: [] };
  if (parsed.mode === "prefix") return { mode: parsed.mode, hint: parsed.prefix, headerNames: [] };
  if (parsed.mode === "headers") {
    return { mode: parsed.mode, hint: null, headerNames: Object.keys(parsed.headers) };
  }
  if (parsed.mode === "oauth") {
    // Which authorization server issued it, so the operator can tell two servers
    // apart. Never the token, and never the client secret.
    let host: string | null = null;
    try {
      host = new URL(parsed.authorizationServer).host;
    } catch {
      host = null;
    }
    return { mode: parsed.mode, hint: host, headerNames: [] };
  }
  return { mode: parsed.mode, hint: null, headerNames: [] };
}

/**
 * The complete header set for one upstream MCP request.
 *
 * Protocol headers come AFTER the credential ones, so a custom header map cannot
 * override `Content-Type`, `Accept`, the protocol version or the session id. That
 * ordering is the whole reason this lives here rather than at the call site: it is
 * a precedence rule, and precedence rules have exactly one correct implementation.
 */
export function mcpRequestHeaders(input: {
  auth?: unknown;
  sessionId?: string;
  protocolVersion: string;
}): Record<string, string> {
  return {
    ...buildAuthHeaders(input.auth),
    "Content-Type": "application/json",
    // The streamable-HTTP spec requires both media types to be acceptable.
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": input.protocolVersion,
    ...(input.sessionId ? { "Mcp-Session-Id": input.sessionId } : {}),
  };
}
