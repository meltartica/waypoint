/**
 * OAuth discovery for a remote MCP server: the half that only reads.
 *
 * Everything here follows MCP 2025-11-25 `basic/authorization`, which defers to
 * RFC 9728 (protected resource metadata), RFC 8414 (authorization server metadata),
 * RFC 7591 (dynamic client registration) and RFC 8707 (resource indicators). The
 * four things that are easy to get wrong, and are the reason this is a module:
 *
 *  1. **Where the authorization server is** is not guessable. A 401's
 *     `WWW-Authenticate: Bearer resource_metadata="…"` names it when present, and
 *     otherwise the server must answer at a well-known URI derived from the MCP
 *     endpoint's PATH first, then at the origin root. Both are required.
 *  2. **PKCE S256 is not optional.** If the authorization server metadata does not
 *     list `code_challenge_methods_supported`, the spec says refuse - a server that
 *     cannot prove PKCE support is a code-interception risk, not a fallback.
 *  3. **`resource` is the canonical MCP URI** (scheme, host, path; no query, no
 *     fragment), and it must be sent on BOTH the authorization and token requests.
 *  4. **A client is registered, not assumed.** Without a `client_id` the flow cannot
 *     start, so the registration endpoint is part of discovery.
 *
 * The parse functions are pure and take JSON/headers, so the decisions above are
 * testable without a network.
 */

import { createHash, randomBytes } from "node:crypto";

/** What one authorization server needs to be usable. */
export interface AuthorizationServer {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  scopes: string[];
  /** Methods the token endpoint accepts; `none` means a public client. */
  tokenAuthMethods: string[];
}

/** Everything the flow needs about one remote MCP server. */
export interface Discovered {
  /** The RFC 8707 `resource` value: canonical MCP endpoint URI. */
  resource: string;
  /** The origin named in the protected-resource metadata. */
  authorizationServer: string;
  scopes: string[];
  meta: AuthorizationServer;
}

/* eslint-disable */
export function b64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

/**
 * The canonical URI of the MCP endpoint, for the `resource` parameter.
 *
 * RFC 8707 §2: drop the query and the fragment, and normalise the path. A token
 * minted for `https://host/mcp?x=1` would not match the resource the server
 * advertises, and the failure reads as "invalid target".
 */
export function canonicalResource(mcpUrl: string): string {
  const url = new URL(mcpUrl);
  url.search = "";
  url.hash = "";
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.toString();
}

/**
 * Well-known locations for protected-resource metadata, in the order to try.
 *
 * RFC 9728 §3.1 puts the path AFTER the well-known segment
 * (`/.well-known/oauth-protected-resource/public/mcp`), and MCP says a client MUST
 * support it before falling back to the root document.
 */
export function protectedResourceCandidates(mcpUrl: string): string[] {
  const url = new URL(mcpUrl);
  const path = url.pathname.replace(/\/+$/, "");
  const base = url.origin;
  const list = [`${base}/.well-known/oauth-protected-resource${path}`];
  if (path) list.push(`${base}/.well-known/oauth-protected-resource`);
  return list;
}

/**
 * Well-known locations for the authorization server metadata, in the order to try.
 *
 * RFC 8414 inserts the well-known segment before the issuer's path; OIDC discovery
 * appends it after. Providers publish one or the other (some publish both), and
 * which one exists is not something a client can decide in advance.
 */
export function authorizationServerCandidates(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const base = url.origin;
  return [
    `${base}/.well-known/oauth-authorization-server${path}`,
    `${base}/.well-known/openid-configuration${path}`,
    `${base}/.well-known/oauth-authorization-server`,
    `${base}/.well-known/openid-configuration`,
  ];
}

/**
 * `resource_metadata` and `scope` out of a `WWW-Authenticate` header.
 *
 * Written by hand rather than with a regex over the whole value: the header is a
 * comma-separated list of `key="value"` pairs and a URL can contain a comma, so a
 * naive split truncates exactly the value being looked for.
 */
export function parseWwwAuthenticate(header: string | null): {
  resourceMetadata: string | null;
  scope: string | null;
} {
  if (!header) return { resourceMetadata: null, scope: null };
  const read = (key: string): string | null => {
    const match = new RegExp(`${key}\\s*=\\s*"([^"]*)"`, "i").exec(header);
    return match?.[1] ?? null;
  };
  return { resourceMetadata: read("resource_metadata"), scope: read("scope") };
}

/** The protected-resource document's fields this flow uses. */
export function readResourceMetadata(json: unknown): {
  resource: string | null;
  authorizationServers: string[];
  scopes: string[];
} {
  const doc = (json ?? {}) as Record<string, unknown>;
  const servers = Array.isArray(doc.authorization_servers)
    ? doc.authorization_servers.filter((v): v is string => typeof v === "string")
    : [];
  const scopes = Array.isArray(doc.scopes_supported)
    ? doc.scopes_supported.filter((v): v is string => typeof v === "string")
    : [];
  return {
    resource: typeof doc.resource === "string" ? doc.resource : null,
    authorizationServers: servers,
    scopes,
  };
}

/**
 * The authorization server document, or a thrown reason it cannot be used.
 *
 * The PKCE check is the spec's, not an opinion: `code_challenge_methods_supported`
 * absent, or present without `S256`, means stop. Proceeding with `plain` would be
 * worse than failing, because it looks like it worked.
 */
export function readAuthorizationServer(json: unknown, issuer: string): AuthorizationServer {
  const doc = (json ?? {}) as Record<string, unknown>;
  const str = (key: string) => (typeof doc[key] === "string" ? (doc[key] as string) : null);
  const list = (key: string) =>
    Array.isArray(doc[key]) ? (doc[key] as unknown[]).filter((v): v is string => typeof v === "string") : [];

  const authorizationEndpoint = str("authorization_endpoint");
  const tokenEndpoint = str("token_endpoint");
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new Error(`${issuer} does not publish authorization_endpoint and token_endpoint`);
  }
  const methods = list("code_challenge_methods_supported").map((m) => m.toUpperCase());
  if (!methods.includes("S256")) {
    throw new Error(`${issuer} does not advertise PKCE S256, so authorizing there is unsafe`);
  }

  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: str("registration_endpoint"),
    scopes: list("scopes_supported"),
    tokenAuthMethods: list("token_endpoint_auth_methods_supported"),
  };
}

/** A PKCE pair: the verifier stays on the server, the challenge travels. */
export function pkcePair(): { verifier: string; challenge: string } {
  // 32 random bytes -> 43 base64url characters, the RFC 7636 minimum length.
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

const DISCOVERY_TIMEOUT_MS = 8_000;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

async function firstJson(urls: string[]): Promise<unknown> {
  const failures: string[] = [];
  for (const url of urls) {
    try {
      return await getJson(url);
    } catch (err: any) {
      failures.push(err?.message ?? String(err));
    }
  }
  throw new Error(failures.join("; "));
}

/**
 * Ask the MCP endpoint who its authorization server is.
 *
 * The 401 is the cheap probe: a real MCP server answers an unauthenticated
 * `initialize` with one, and its `WWW-Authenticate` header names the metadata
 * document. A server that answers something else (200, 405, a plain 500) falls
 * through to the well-known lookups, because those are the documented alternative
 * rather than a lower tier of support.
 */
async function discoverProtectedResource(mcpUrl: string): Promise<{
  authorizationServers: string[];
  scopes: string[];
  resource: string | null;
  hinted: boolean;
}> {
  let hintedUrl: string | null = null;
  try {
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "waypoint", version: "1" } },
      }),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (res.status === 401) hintedUrl = parseWwwAuthenticate(res.headers.get("www-authenticate")).resourceMetadata;
  } catch {
    // An unreachable endpoint is reported by the metadata lookups below.
  }

  const candidates = [...(hintedUrl ? [hintedUrl] : []), ...protectedResourceCandidates(mcpUrl)];
  const doc = await firstJson(candidates);
  const meta = readResourceMetadata(doc);
  if (meta.authorizationServers.length === 0) {
    throw new Error("The protected resource document names no authorization server");
  }
  return { ...meta, hinted: Boolean(hintedUrl) };
}

/**
 * Full discovery: resource metadata, then authorization server metadata.
 *
 * Dynamic client registration is NOT done here - it needs the redirect URI, which
 * is a deployment fact - so the caller registers once it knows its callback.
 */
export async function discover(mcpUrl: string): Promise<Discovered> {
  const resourceDoc = await discoverProtectedResource(mcpUrl);
  const issuer = resourceDoc.authorizationServers[0];
  const doc = await firstJson(authorizationServerCandidates(issuer));
  const meta = readAuthorizationServer(doc, issuer);
  return {
    resource: canonicalResource(resourceDoc.resource ?? mcpUrl),
    authorizationServer: issuer,
    // The resource's own scopes win: they are the least-privilege set for THIS
    // server, and the AS may support many more that are irrelevant here.
    scopes: resourceDoc.scopes.length ? resourceDoc.scopes : meta.scopes,
    meta,
  };
}

/**
 * Register this gateway as a client, once per server.
 *
 * `token_endpoint_auth_method` is chosen from what the AS advertises: a public
 * client (`none`) sends no secret, and a confidential one posts its secret to the
 * token endpoint (the simplest of the three methods an AS can require).
 */
export async function registerClient(
  meta: AuthorizationServer,
  opts: { redirectUri: string; scope: string; clientName: string },
): Promise<{ clientId: string; clientSecret: string | null }> {
  if (!meta.registrationEndpoint) {
    throw new Error(
      `${meta.issuer} has no registration_endpoint, so this gateway cannot obtain a client_id automatically`,
    );
  }
  const method = meta.tokenAuthMethods.includes("client_secret_post")
    ? "client_secret_post"
    : "none";

  const res = await fetch(meta.registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: opts.clientName,
      redirect_uris: [opts.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      ...(opts.scope ? { scope: opts.scope } : {}),
    }),
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Client registration answered ${res.status}`);
  const doc = (await res.json()) as Record<string, unknown>;
  if (typeof doc.client_id !== "string" || !doc.client_id) {
    throw new Error("Client registration returned no client_id");
  }
  return {
    clientId: doc.client_id,
    clientSecret: typeof doc.client_secret === "string" ? doc.client_secret : null,
  };
}
