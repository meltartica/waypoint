import { Hono } from "hono";
import type { Context } from "hono";
import { authService, openSession } from "../services/auth.js";
import { refreshCookie } from "../services/auth-cookie.js";
import { captchaGate } from "../services/captcha.js";
import {
  OidcError,
  completeOidcFlow,
  issueLoginTicket,
  oidcConfig,
  oidcEnabled,
  redeemLoginTicket,
  resolveOidcRole,
  sanitiseRedirect,
  startOidcFlow,
  upsertOidcUser,
} from "../services/oidc.js";
import { notify } from "../services/webhooks.js";
import { logger } from "@waypoint/utils";

/**
 * SSO endpoints (T3-4).
 *
 * The callback runs on the server, so it cannot hand the dashboard a session without
 * putting SOMETHING in a URL. It puts an opaque single-use ticket there, and the SPA
 * exchanges that for the real tokens over XHR - so no JWT ever appears in browser history,
 * a proxy log or a `Referer` header.
 */
export const oidcRoutes = new Hono();

/**
 * The browser origin this request was made from.
 *
 * The two legs of one flow arrive differently: the start is an XHR, which carries an
 * `Origin` header, and the callback is a top-level navigation, which carries none - only
 * `Host` (nginx forwards the browser's, `$host`, with `X-Forwarded-Proto`). Both answer
 * the same origin for the same browser, which is what makes the callback URL agree with
 * the one the authorization request named.
 */
function requestOrigin(c: Context): string | null {
  const fromHeader = c.req.header("origin");
  if (fromHeader) return fromHeader;

  const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
  if (!host) return null;
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() ?? new URL(c.req.url).protocol.replace(/:$/, "");
  return `${proto}://${host}`;
}

/** Public: the login page needs to know whether to offer the button. */
oidcRoutes.get("/oidc/config", (c) => {
  const config = oidcConfig();
  return c.json({
    success: true,
    data: {
      enabled: config !== null,
      // The issuer is disclosed deliberately: a user checking which identity provider
      // they are about to be sent to is the point of SSO, not a leak.
      issuer: config?.issuer ?? null,
      buttonLabel: config?.buttonLabel ?? null,
    },
  });
});

/**
 * Begin the flow: store the state row, then hand back the provider's authorization URL.
 *
 * POST, not GET, and JSON rather than a 302, for one reason: the human check. The token
 * Cap mints is a credential, and a GET would have to carry it in the query string, which
 * puts it in the browser's history, in the `Referer` of the redirect that follows and in
 * this server's access log. A POST body is not recorded in any of those. The SPA then sets
 * `window.location.href` to the URL it gets back, so the browser still performs a real
 * top-level navigation and still follows the provider's redirects with its own cookies -
 * which is the only way this flow works at all.
 *
 * The gate runs before `startOidcFlow` because that function makes an outbound discovery
 * request. Without the check, an unauthenticated caller could use this route to make the
 * API fetch an arbitrary operator-configured issuer on demand, which is a small amplifier
 * and a free one.
 */
oidcRoutes.post("/oidc/start", async (c) => {
  if (!oidcEnabled()) {
    return c.json({ success: false, error: { code: "SSO_DISABLED", message: "SSO is not configured on this gateway." } }, 404);
  }

  const body = (await c.req.json().catch(() => ({}))) as { captchaToken?: unknown; redirect?: unknown };
  const gate = await captchaGate(typeof body.captchaToken === "string" ? body.captchaToken : null);
  if (!gate.ok) return c.json(gate.body, gate.status);

  try {
    const { url } = await startOidcFlow({
      redirectTo: sanitiseRedirect(typeof body.redirect === "string" ? body.redirect : null),
      origin: requestOrigin(c),
    });
    return c.json({ success: true, data: { url } });
  } catch (err) {
    logger.warn(`OIDC start failed: ${(err as Error).message}`);
    return c.json({ success: false, error: { code: "SSO_START_FAILED", message: (err as Error).message } }, 502);
  }
});

/**
 * The provider's callback.
 *
 * Every failure ends in a redirect back to the login page with a `?ssoError=` code rather
 * than a JSON body: this URL is loaded by a BROWSER following a redirect, so answering
 * with JSON would leave the user looking at raw text.
 */
oidcRoutes.get("/oidc/callback", async (c) => {
  if (!oidcEnabled()) return c.redirect("/login?ssoError=SSO_DISABLED", 302);

  const error = c.req.query("error");
  if (error) {
    // The provider refused (the user cancelled, consent was declined, …).
    return c.redirect(`/login?ssoError=${encodeURIComponent(error)}`, 302);
  }
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) return c.redirect("/login?ssoError=MISSING_CODE", 302);

  let redirectTo: string | null = null;
  try {
    const config = oidcConfig()!;
    const result = await completeOidcFlow(code, state, requestOrigin(c));
    redirectTo = result.redirectTo;

    const decision = await resolveOidcRole(config, result.identity);
    if (!decision.allowed) {
      notify({
        type: "request.refused",
        userId: null,
        dedupeKey: `sso-denied:${result.identity.email}`,
        payload: { reason: "sso_not_entitled", email: result.identity.email, message: decision.reason },
      });
      return c.redirect(`/login?ssoError=${encodeURIComponent(decision.reason)}`, 302);
    }

    const { user, created } = await upsertOidcUser(config, result.identity, decision.role);
    logger.info(`OIDC login for ${user.email}${created ? " (account created)" : ""} with role ${decision.role}.`);

    const ticket = await issueLoginTicket(user.id);
    // The ticket is in the query string on OUR origin only, and expires in a minute.
    const target = redirectTo && redirectTo.startsWith("/") ? redirectTo : "/";
    return c.redirect(`/login?ticket=${ticket}&redirect=${encodeURIComponent(target)}`, 302);
  } catch (err) {
    const status = err instanceof OidcError ? err.status : 500;
    const code2 = err instanceof OidcError ? err.code : "SSO_FAILED";
    logger.warn(`OIDC callback failed (${code2}): ${(err as Error).message}`);
    return c.redirect(`/login?ssoError=${encodeURIComponent(`${code2}:${(err as Error).message.slice(0, 160)}`)}`, 302);
  }
});

/** Exchange the single-use ticket for a session. */
oidcRoutes.post("/oidc/exchange", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { ticket?: unknown };
  const ticket = typeof body.ticket === "string" ? body.ticket : "";
  if (!ticket) {
    return c.json({ success: false, error: { code: "MISSING_TICKET", message: "A ticket is required." } }, 400);
  }
  const userId = await redeemLoginTicket(ticket);
  if (!userId) {
    return c.json(
      { success: false, error: { code: "INVALID_TICKET", message: "This sign-in link has already been used or has expired. Sign in again." } },
      401,
    );
  }
  /*
   * SSO signs a session like any other credential, so it is recorded like any other.
   * Leaving it out would have made the one sign-in path this gateway cannot
   * password-check the only one that never appears in the session list - which is
   * precisely where a user would look to notice an unexpected sign-in.
   */
  const sessionId = await openSession(userId, c);
  const issued = authService.issueSession(userId, sessionId);
  // SSO is a sign-in like any other: the shared cookie is set here too, or a person who signs
  // in with SSO on one shell would be asked to repeat it on the other.
  c.header("Set-Cookie", refreshCookie(c, issued.refreshToken), { append: true });
  return c.json({ success: true, data: issued });
});
