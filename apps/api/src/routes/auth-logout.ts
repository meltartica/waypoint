/**
 * Ending a sign-in, across both shells.
 *
 * This is small enough to look like it belongs in `routes/auth.ts`, and it did: sign-out has to
 * revoke the SESSION row, and the session claim only exists on the refresh token - so the same
 * token this deletes from the cookie is the one that names what to revoke. Kept apart for the
 * file budget, and because the reasoning is self-contained: a shared cookie makes local
 * `clearAuth()` insufficient, and a stateless refresh token makes deleting the cookie
 * insufficient on its own.
 */
import { Hono } from "hono";
import { authService } from "../services/auth.js";
import { revokeSession } from "../services/sessions.js";
import { clearedRefreshCookie, readRefreshCookie } from "../services/auth-cookie.js";

export const authLogoutRoutes = new Hono();

/**
 * POST /auth/logout - end this sign-in on BOTH shells.
 *
 * Signing out used to be `dispatch(clearAuth())`: the token lived in one origin's
 * `localStorage` and deleting it ended the session there. A shared cookie breaks that - the
 * other shell would mint a session from it the moment it loaded, and so would the shell that
 * just signed out on its next page load. "Sign out" has to mean the sign-in is over, and the
 * server is the only place that can say so.
 *
 * No auth header: the caller sends the token it wants revoked, which is the only way to name
 * the session. A wrong or expired token is not an error - the answer is identical either way,
 * so this cannot be used to probe which tokens are live.
 */
authLogoutRoutes.post("/logout", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const token =
    typeof body?.refreshToken === "string" && body.refreshToken
      ? body.refreshToken
      : readRefreshCookie(c);

  if (token) {
    const claims = authService.refreshTokenClaims(token);
    /*
     * Revoking the SESSION, not just this token: a refresh token is a stateless JWT, so
     * deleting the cookie leaves the copy that the other shell holds in `localStorage`
     * working for the rest of its seven days. The session row is the only shared fact, and
     * `updateMany` with `revokedAt: null` makes a second logout a no-op rather than an error.
     */
    if (claims?.sessionId) await revokeSession(claims.userId, claims.sessionId);
  }

  c.header("Set-Cookie", clearedRefreshCookie(c), { append: true });
  return c.json({ success: true, data: { signedOut: true } });
});

