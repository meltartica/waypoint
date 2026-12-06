/**
 * The two URLs the MCP OAuth flow needs, and where each comes from.
 *
 * Both used to be built from `CONSOLE_ORIGIN`, whose compose default is
 * `http://localhost:3000`. In a deployment served on `console.example.com` that default
 * is not a decision, it is a placeholder - and an authorization server that has
 * `http://localhost:3000/api/mcp/oauth/callback` registered sends the operator's browser
 * to their own machine. The browser already told us which host it is on (`Host` is
 * forwarded by nginx), so that is the fallback, and `CONSOLE_ORIGIN` is only used when
 * the request carries no host at all (a health check, a test).
 *
 * Kept apart from `mcp-oauth.ts` so this precedence can be tested without a database:
 * the module that owns the flow imports Prisma.
 */

/** The minimum a request has to tell us about where it came from. */
export interface OriginHint {
  host?: string | null;
  proto?: string | null;
}

/**
 * The origin a request arrived on, or null when it did not say.
 *
 * `X-Forwarded-Proto` first: nginx terminates TLS and forwards a Host header that no
 * longer says whether the original request was https. Falling back to `http` is honest
 * for a loopback dev run and wrong for a proxy that forgot the header, which is the
 * lesser of the two failures (an http redirect URI is refused loudly by the provider).
 *
 * Note what this is NOT: trust. A spoofed Host can point the registered redirect_uri at
 * another machine, but the code is exchanged by THIS server with a verifier only it
 * holds, so the worst case is a failed sign-in, not a stolen token. The route that uses
 * it is behind `mcp.manage` anyway.
 */
export function originFromRequest(hint: OriginHint): string | null {
  const host = hint.host?.trim();
  if (!host) return null;
  const proto = hint.proto?.trim() || "http";
  return `${proto}://${host}`;
}

function trimOrigin(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/**
 * The callback URL to register with the authorization server.
 *
 * Precedence: explicit `MCP_OAUTH_REDIRECT_URI`, then the request's own origin, then
 * `CONSOLE_ORIGIN`, then `http://localhost:3000`. The last two exist so a misconfigured
 * deployment fails in the authorization server's log with a URL an operator recognises,
 * rather than with `undefined`.
 */
export function callbackUrl(env: NodeJS.ProcessEnv = process.env, requestOrigin?: string | null): string {
  const explicit = env.MCP_OAUTH_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  const origin = trimOrigin(requestOrigin?.trim() || env.CONSOLE_ORIGIN?.trim() || "http://localhost:3000");
  return `${origin}/api/mcp/oauth/callback`;
}

/**
 * Where the browser lands after the callback.
 *
 * Relative when nothing is known, so a same-origin dev run stays same-origin. The path
 * is `/mcp` - the console's MCP page at the root of its origin, since the `/console`
 * prefix was removed.
 */
export function consoleReturnUrl(query: string, origin?: string | null): string {
  const base = trimOrigin(origin?.trim() ?? "");
  return `${base}/mcp?${query}`;
}
