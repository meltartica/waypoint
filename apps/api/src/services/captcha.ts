import { logger } from "@waypoint/utils";
import type { HumanCheckMode } from "./human-check-config.js";
import { captchaRejection, humanCheckMode, resolveHumanCheck, type HumanCheckConfig } from "./human-check.js";

/**
 * The verification half of the human check: turning a solved widget into "yes" or "no".
 *
 * The widget runs in the browser and returns an opaque token; only this module talks to the
 * verifier, and only to ask one question: did this provider mint this token, and has it not
 * been spent? For Cap that is `/siteverify` against its Redis (`token:<value>`, deleted on
 * first use); for Turnstile it is `challenges.cloudflare.com/turnstile/v0/siteverify`.
 * Neither token is signed in a way this process could check, so nothing here validates one
 * locally. Which verifier to call, and with which keys, is `human-check.ts`.
 */

/**
 * What one siteverify response means.
 *
 * Split out from the request so it can be tested without a server, and because the three
 * outcomes need different answers: `invalid` is the user's problem (solve it again),
 * `unavailable` is the instance's (the verifier is down, and nothing the user does will help).
 */
export type CaptchaOutcome = "ok" | "invalid" | "unavailable";

/**
 * Cap's response.
 *
 * Every 4xx is `invalid`. Cap answers 400 for a malformed token, 403 for an expired one and
 * 404 for one it has never seen (or has already spent) - from here they are one fact: this
 * token cannot be accepted. A 5xx, a timeout or an unparseable body is `unavailable`: Cap did
 * not say no, it failed to answer.
 *
 * A 200 WITHOUT `success: true` is also `unavailable`, and that is the deliberate part. Cap
 * has no such response - it answers 200 only to mean yes, and every refusal carries a 4xx - so
 * a 200 this client cannot read is not Cap refusing a token, it is something else answering in
 * Cap's place: a reverse proxy serving a page, a version that changed shape, a truncated body.
 * Treating that as `invalid` would tell the user to solve the widget again, which is the one
 * action guaranteed to keep failing, and it would hide an infrastructure fault behind a
 * message about their browser.
 */
export function interpretSiteverify(status: number, body: unknown): CaptchaOutcome {
  const success =
    typeof body === "object" && body !== null && (body as { success?: unknown }).success === true;
  if (status === 200 && success) return "ok";
  if (status >= 400 && status < 500) return "invalid";
  return "unavailable";
}

/**
 * Turnstile's response - the mirror image of Cap's, which is why it is a separate function
 * rather than a flag.
 *
 * Turnstile answers **200 for everything**, including a bad token (`success: false` plus
 * `error-codes`), so status tells us almost nothing: a non-200 means the request itself was
 * wrong or Cloudflare is down, and both are `unavailable`. A 200 with `success: false` is
 * normally `invalid`, except for the codes that describe our side of the exchange -
 * `internal-error`, and a secret Cloudflare rejects - because "solve it again" is useless
 * advice from a server holding a bad secret.
 */
export function interpretTurnstile(status: number, body: unknown): CaptchaOutcome {
  if (status !== 200) return "unavailable";
  if (typeof body !== "object" || body === null) return "unavailable";
  const payload = body as { success?: unknown; "error-codes"?: unknown };
  if (payload.success === true) return "ok";
  const codes = Array.isArray(payload["error-codes"]) ? payload["error-codes"] : [];
  const ours = ["internal-error", "invalid-input-secret", "missing-input-secret"];
  if (codes.some((code) => ours.includes(String(code)))) return "unavailable";
  // `invalid-input-response`, `timeout-or-duplicate`, and anything new: the token cannot be
  // accepted, and a fresh one might be.
  return "invalid";
}

/**
 * The gate itself, as one call, so every entry point that must be human-checked asks the same
 * question in the same order.
 *
 * Returns a result rather than throwing or answering, because the two callers answer
 * differently: the login route replies JSON, and `/oidc/start` has to redirect a browser back
 * to the form. A gate that decided the response shape would force one of them to unwind it.
 */
export type CaptchaGate =
  | { ok: true }
  | { ok: false; status: 400 | 503; body: ReturnType<typeof captchaRejection> };

/** The gate for the configured mode. A no-op when nothing is configured. */
export async function captchaGate(token: string | null | undefined): Promise<CaptchaGate> {
  return humanCheckGate(humanCheckMode(), token);
}

/**
 * The gate for one explicit mode, so a test does not have to move the settings snapshot.
 * Passing the mode in also means `captchaGate` reads the setting once, not twice.
 */
export async function humanCheckGate(mode: HumanCheckMode, token: string | null | undefined): Promise<CaptchaGate> {
  const { config } = resolveHumanCheck(mode);
  if (!config) return { ok: true };

  const value = token?.trim() ?? "";
  if (!value) {
    return { ok: false, status: 400, body: captchaRejection("captcha_required") };
  }

  const outcome = await verifyHumanCheck(config, value);
  if (outcome === "ok") return { ok: true };
  // 400 for a token that cannot be accepted (solve again), 503 when the verifier itself did
  // not answer - retrying the same token is pointless, and the operator needs the difference
  // when reading logs.
  return outcome === "invalid"
    ? { ok: false, status: 400, body: captchaRejection("captcha_failed") }
    : { ok: false, status: 503, body: captchaRejection("captcha_unavailable") };
}

/** The request each provider expects: Cap reads JSON, Turnstile reads a form. */
function verifyRequest(config: HumanCheckConfig, token: string): RequestInit {
  if (config.provider === "turnstile") {
    return {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ secret: config.secretKey, response: token }),
      signal: AbortSignal.timeout(10_000),
    };
  }
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ secret: config.secretKey, response: token }),
    signal: AbortSignal.timeout(5_000),
  };
}

/**
 * Ask the verifier whether a token is good, consuming it.
 *
 * A token is single-use by construction (`getdel` on Cap's side, one redemption at Turnstile),
 * so a caller must not retry a request whose verification succeeded but whose login then
 * failed - the retry is answered "not valid" / "timeout-or-duplicate". The client resets the
 * widget after every attempt for exactly that reason.
 *
 * A check that silently stops checking when its verifier is unreachable is not a gate, so an
 * unreachable verifier fails CLOSED. The cost is real and worth stating: while the verifier is
 * down nobody can sign in, including the operator who would fix it. Recovery needs no API -
 * the verifier coming back, or the mode switched to Off in Settings, which turns the check off
 * entirely.
 */
export async function verifyHumanCheck(config: HumanCheckConfig, token: string): Promise<CaptchaOutcome> {
  let response: Response;
  try {
    response = await fetch(config.verifyUrl, verifyRequest(config, token));
  } catch (err) {
    logger.warn(`${config.provider} siteverify request failed: ${(err as Error).message}`);
    return "unavailable";
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // A non-JSON body is not a rejection, so the interpreters read it as a failure to answer
    // rather than as a bad token.
    body = null;
  }

  const outcome =
    config.provider === "turnstile"
      ? interpretTurnstile(response.status, body)
      : interpretSiteverify(response.status, body);
  if (outcome === "unavailable") {
    logger.warn(`${config.provider} siteverify answered ${response.status}; treating the check as unavailable.`);
  }
  return outcome;
}
