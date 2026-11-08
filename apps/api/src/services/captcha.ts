import { logger } from "@waypoint/utils";

/**
 * Cap (trycap.dev) proof-of-work human check.
 *
 * The widget runs in the browser and returns an opaque token; only this module talks to
 * the Cap server, and only to ask one question: is this token one that Cap minted and has
 * not yet spent? Cap's `/siteverify` is the only authority, so nothing here tries to
 * validate a token locally - a token is not signed, it is a random string Cap remembers
 * (`token:<value>` in its Redis) and deletes on first use.
 *
 * Configured or not, not required or optional. `CAP_SITE_KEY` + `CAP_SECRET_KEY` are the
 * whole switch: with both set the login route demands a token, with either missing it
 * behaves exactly as it did before. That is the same shape as OIDC (`OIDC_ISSUER` +
 * `OIDC_CLIENT_ID`), and it means a half-configured captcha is not a locked door - an
 * operator who sets a site key and forgets the secret still gets a working login page
 * rather than a permanent 400.
 *
 * The keys stay in env rather than in `instance-settings.ts` on purpose: the secret is a
 * credential, and that registry is readable and writable from the dashboard.
 */
export interface CaptchaConfig {
  siteKey: string;
  /** The KEY secret (`sk-...`), never Cap's `ADMIN_KEY`. */
  secretKey: string;
  /** Cap's base URL as the API container reaches it. */
  endpoint: string;
}

/**
 * Where Cap lives from the API's point of view.
 *
 * A compose service name by default (`http://cap:3000`), because the browser never calls
 * Cap directly - nginx proxies `/cap/` so the whole thing stays one origin and Cap needs
 * no CORS grant. Override it when Cap runs somewhere else.
 */
const DEFAULT_ENDPOINT = "http://cap:3000";

export function captchaConfig(): CaptchaConfig | null {
  const siteKey = process.env.CAP_SITE_KEY?.trim();
  const secretKey = process.env.CAP_SECRET_KEY?.trim();
  if (!siteKey || !secretKey) return null;
  const endpoint = (process.env.CAP_ENDPOINT?.trim() || DEFAULT_ENDPOINT).replace(/\/+$/, "");
  return { siteKey, secretKey, endpoint };
}

export function captchaEnabled(): boolean {
  return captchaConfig() !== null;
}

/**
 * Cap mounts siteverify at `/:siteKey/siteverify`, and the site key in the path must be
 * the one the token was minted for - it is also embedded as the token's first segment, so
 * a mismatch is answered 404 rather than verified against another key.
 */
export function siteverifyUrl(config: CaptchaConfig): string {
  return `${config.endpoint}/${config.siteKey}/siteverify`;
}

/**
 * What a siteverify response means.
 *
 * Split out from the request so it can be tested without a server, and because the three
 * outcomes need different answers: `invalid` is the user's problem (solve it again),
 * `unavailable` is the instance's (Cap is down, and nothing the user does will help).
 *
 * Every 4xx is `invalid`. Cap answers 400 for a malformed token, 403 for an expired one
 * and 404 for one it has never seen (or has already spent) - from here they are one fact:
 * this token cannot be accepted. A 5xx, a timeout or an unparseable body is
 * `unavailable`: Cap did not say no, it failed to answer.
 *
 * A 200 WITHOUT `success: true` is also `unavailable`, and that is the deliberate part.
 * Cap has no such response - it answers 200 only to mean yes, and every refusal carries a
 * 4xx - so a 200 this client cannot read is not Cap refusing a token, it is something else
 * answering in Cap's place: a reverse proxy serving a page, a version that changed shape, a
 * truncated body. Treating that as `invalid` would tell the user to solve the widget again,
 * which is the one action guaranteed to keep failing, and it would hide an infrastructure
 * fault behind a message about their browser.
 */
export type CaptchaOutcome = "ok" | "invalid" | "unavailable";

export function interpretSiteverify(status: number, body: unknown): CaptchaOutcome {
  const success =
    typeof body === "object" && body !== null && (body as { success?: unknown }).success === true;
  if (status === 200 && success) return "ok";
  if (status >= 400 && status < 500) return "invalid";
  return "unavailable";
}

/**
 * The three ways a human check can fail, as the HTTP body every router answers with.
 *
 * Lives here rather than in the login route because SSO needs the identical shape and the
 * identical wording. Two copies would drift, and a user who saw "Complete the human
 * verification check before signing in" on one button and something else on the other
 * would reasonably conclude the two buttons are gated differently.
 *
 * `captcha_required` and `captcha_failed` stay separate codes even though the client shows
 * one message for both: in a log, one is a client that never solved the widget and the
 * other is a token Cap refused.
 */
export type CaptchaRejectionCode = "captcha_required" | "captcha_failed" | "captcha_unavailable";

export function captchaRejection(code: CaptchaRejectionCode) {
  return {
    success: false as const,
    error: {
      code: code.toUpperCase(),
      message:
        code === "captcha_unavailable"
          ? "The human verification service is not responding. Try again in a moment."
          : code === "captcha_required"
            ? // Same words as the widget's own label ("Verify you are human"), because the
              // client shows this string under that widget: a user reading both should see
              // one name for one thing. The action is deliberately not named - this route
              // answers both the password form and the SSO start, so any verb here would be
              // wrong for one of them.
              "Verify you are human, then try again."
            : "That verification did not pass. Solve it again and retry.",
    },
  };
}

/**
 * The gate itself, as one call, so every entry point that must be human-checked asks the
 * same question in the same order.
 *
 * Returns a result rather than throwing or answering, because the two callers answer
 * differently: the login route replies JSON, and `/oidc/start` on a GET has to redirect a
 * browser back to the form. A gate that decided the response shape would force one of them
 * to unwind it.
 *
 * A no-op when no captcha is configured, so an instance without one is unchanged.
 */
export type CaptchaGate =
  | { ok: true }
  | { ok: false; status: 400 | 503; body: ReturnType<typeof captchaRejection> };

export async function captchaGate(token: string | null | undefined): Promise<CaptchaGate> {
  if (!captchaEnabled()) return { ok: true };

  const value = token?.trim() ?? "";
  if (!value) {
    return { ok: false, status: 400, body: captchaRejection("captcha_required") };
  }

  const outcome = await verifyCaptcha(value);
  if (outcome === "ok") return { ok: true };
  // 400 for a token that cannot be accepted (solve again), 503 when Cap itself did not
  // answer - retrying the same token is pointless, and the operator needs the difference
  // when reading logs.
  return outcome === "invalid"
    ? { ok: false, status: 400, body: captchaRejection("captcha_failed") }
    : { ok: false, status: 503, body: captchaRejection("captcha_unavailable") };
}

/**
 * Ask Cap whether a token is good, consuming it.
 *
 * A token is single-use by construction (`getdel` on Cap's side), so a caller must not
 * retry a request whose verification succeeded but whose login then failed - the retry
 * would be answered "Token not found". The client resets the widget after every attempt
 * for exactly that reason.
 *
 * A captcha that silently stops checking when its verifier is unreachable is not a gate,
 * so an unreachable Cap fails CLOSED. The cost is real and worth stating: while Cap is
 * down, nobody can sign in, including the operator who would fix it. Recovery does not
 * need this API - `docker compose restart cap`, or unset the two env vars and restart the
 * api, which turns the check off entirely.
 */
export async function verifyCaptcha(token: string): Promise<CaptchaOutcome> {
  const config = captchaConfig();
  if (!config) return "ok";

  let response: Response;
  try {
    response = await fetch(siteverifyUrl(config), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ secret: config.secretKey, response: token }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (err) {
    logger.warn(`Cap siteverify request failed: ${(err as Error).message}`);
    return "unavailable";
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // A non-JSON body is not a rejection, so `interpretSiteverify` reads it as a failure
    // to answer rather than as a bad token.
    body = null;
  }

  const outcome = interpretSiteverify(response.status, body);
  if (outcome === "unavailable") {
    logger.warn(`Cap siteverify answered ${response.status}; treating the check as unavailable.`);
  }
  return outcome;
}
