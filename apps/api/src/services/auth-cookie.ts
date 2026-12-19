/**
 * The refresh token as a cookie, so one sign-in covers both shells.
 *
 * The console and chat are two ORIGINS on purpose: separate documents, separate bundles, and
 * `localStorage` that one cannot read from the other. The cost was documented and paid - "one
 * sign-in per shell, for the same account". This is the other side of that trade: the session
 * lives in a cookie scoped to the shared parent domain, so the second shell finds it and is
 * already signed in, without either document gaining access to the other's storage.
 *
 * Why the REFRESH token and not the access token:
 *
 *  - An access token in a cookie would have to be readable by script (both shells attach it as
 *    a Bearer header), which throws away the one thing a cookie buys here - `HttpOnly`.
 *  - The refresh token only has to reach `POST /api/auth/refresh` and `POST /api/auth/logout`,
 *    which is why the cookie is scoped to that path. A stolen cookie grants nothing on its own:
 *    an attacker still has to be able to make the call from a context where the answer is
 *    readable, and `SameSite=Lax` keeps a cross-site POST from carrying it.
 *  - The refresh response is a normal JSON body read by the calling origin's script, so the
 *    browser's origin policy still decides who can turn the cookie into a session.
 *
 * `AUTH_COOKIE_DOMAIN` is the only deployment fact: `.wincs.dev` for `waypoint.wincs.dev` +
 * `chat.wincs.dev`. Unset means a host-only cookie - the same feature on a single-origin
 * deployment (`localhost:3000`), and the reason the code path is exercised in development.
 */
import type { Context } from "hono";

/** Narrow enough that no other handler can be handed it by accident. */
export const REFRESH_COOKIE_PATH = "/api/auth";

/**
 * `Secure` is decided by the scheme the CLIENT used, not by `$scheme` in nginx.
 *
 * TLS commonly terminates in front of this stack (Cloudflare, traefik), where the socket nginx
 * sees is plain http - a `Secure` cookie would then be dropped by the browser on a perfectly
 * secure page, and the symptom is "single sign-on does nothing, no error". The header chain is
 * the only thing that knows the truth; `X-Forwarded-Proto` is forwarded by `common.conf`'s
 * `$waypoint_proto` map for exactly this kind of decision.
 */
export function isSecureRequest(c: Context): boolean {
  const proto = (c.req.header("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase();
  if (proto) return proto === "https";
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function domainAttribute(): string {
  const domain = process.env.AUTH_COOKIE_DOMAIN?.trim();
  // A leading dot is the legacy spelling of "this domain and its subdomains"; browsers ignore
  // it, so it is stripped rather than rejected - an operator copying `.example.com` out of an
  // old document should not silently get a different scope.
  // Return a bare attribute fragment: the callers join with "; ", so a leading
  // semicolon here produced `; ; Domain=...` and browsers dropped the Domain.
  return domain ? `Domain=${domain.replace(/^\./, "")}` : "";
}

/**
 * The `Set-Cookie` value for a freshly issued refresh token.
 *
 * `SameSite=Lax` and not `Strict`: `Strict` would drop the cookie when someone arrives at the
 * console from a link in an email or from the chat origin, which is the exact journey this
 * feature exists for. `Lax` still refuses to attach it to a cross-site POST, which is the only
 * verb these two endpoints accept.
 */
export function refreshCookie(c: Context, token: string): string {
  const secure = isSecureRequest(c) ? "; Secure" : "";
  return [
    `wp_refresh=${token}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    domainAttribute(),
    "HttpOnly",
    "SameSite=Lax",
  ]
    // A missing Domain contributes an empty string, and `join` would turn that into a stray
    // `; ` - some clients read a bare attribute as a syntax error and drop the whole cookie.
    .filter(Boolean)
    .join("; ") + secure;
}

/**
 * The `Set-Cookie` that removes it.
 *
 * Same attributes as the one that set it - a mismatched `Path` or `Domain` leaves the original
 * cookie in place, and the visible symptom is a sign-out that signs itself back in on the next
 * page load.
 */
export function clearedRefreshCookie(c: Context): string {
  const secure = isSecureRequest(c) ? "; Secure" : "";
  return [
    "wp_refresh=",
    `Path=${REFRESH_COOKIE_PATH}`,
    domainAttribute(),
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ]
    .filter(Boolean)
    .join("; ") + secure;
}

/** The token from the request's `Cookie` header, if it carries one. */
export function readRefreshCookie(c: Context): string {
  const header = c.req.header("cookie") ?? "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== "wp_refresh") continue;
    const value = part.slice(index + 1).trim();
    if (value) return decodeURIComponent(value);
  }
  return "";
}
