import { Hono } from "hono";
import { z } from "zod";
import { authService, openSession } from "../services/auth.js";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { sessionForClaim } from "../services/sessions.js";
import { isLocalPasswordHash } from "../services/auth.js";
import { consumeBackupCode, verifySecondFactor } from "../services/second-factor.js";
import { captchaGate } from "../services/captcha.js";
import { humanCheckBrowserConfig } from "../services/human-check.js";
import {
  clearedRefreshCookie,
  readRefreshCookie,
  refreshCookie,
} from "../services/auth-cookie.js";

export const authRoutes = new Hono();

const registerSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  email: z.string().email(),
  password: z.string().min(8).max(128),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  /**
   * The Cap token, when this instance has a captcha configured.
   *
   * Optional in the SCHEMA and required in the handler, for the same reason as `code`:
   * whether it is needed depends on the deployment, which the schema cannot see. A
   * required field would make every request a 400 on an instance without a captcha.
   */
  captchaToken: z.string().max(512).optional(),
  /**
   * The TOTP or backup code, for an account with 2FA on.
   *
   * Optional in the SCHEMA and enforced in the handler, not declared as required
   * here: whether a code is needed depends on the account being signed into, which
   * the schema cannot see. A required field would turn "you forgot the code" into a
   * 400 validation error and hide the one instruction the user actually needs.
   */
  code: z.string().trim().max(32).optional(),
});

/**
 * Read the user id back out of a token `authService` just minted.
 *
 * `login`/`register` return tokens rather than a user row, and the session record
 * needs the id. Re-reading the JWT we signed microseconds ago is not a security
 * decision - it is already trusted by construction - but it must not be a place
 * where a decode failure crashes a working sign-in, hence the null.
 */
function userFromTokens(accessToken: string): string | null {
  try {
    const payload = JSON.parse(
      Buffer.from(accessToken.split(".")[1]!, "base64url").toString("utf8"),
    ) as { userId?: string };
    return payload.userId ?? null;
  } catch {
    return null;
  }
}

/**
 * Every failed second factor answers the same way.
 *
 * One message for a missing code, a wrong code and a spent code, because the
 * differences are only useful to someone guessing, and the user's next action is
 * the same in all three cases: open the authenticator and try again.
 */
function secondFactorRejection(missing: boolean) {
  return {
    success: false as const,
    error: {
      code: "TWO_FACTOR_REQUIRED",
      message: missing
        ? "Enter the 6-digit code from your authenticator app to finish signing in."
        : "That code is not valid. Check your authenticator app and try again.",
    },
  };
}

// One-time setup: registration is only allowed while no account exists yet.
authRoutes.get("/setup", async (c) => {
  const users = await prisma.user.count();
  return c.json({ success: true, data: { needsSetup: users === 0 } });
});

/**
 * Public: the login page needs to know whether to render the human check, which widget to
 * render, and with which site key, before anyone has a session.
 *
 * The SITE key is published on purpose - it is in the widget's markup and in every challenge
 * request. The SECRET key is not, and there is no code path that returns it. The body is built
 * in `services/human-check.ts`, next to the mode it describes, so the three providers are
 * described in one place rather than in a route that must be updated for each of them.
 */
authRoutes.get("/captcha", (c) => c.json({ success: true, data: humanCheckBrowserConfig() }));

/**
 * Every failed human check answers in the same shape as the rest of this router. The
 * wording and the codes live in `services/captcha.ts`, because `/oidc/start` refuses for
 * the same reason and the two must not describe it differently.
 */

authRoutes.post("/register", async (c) => {
  const existing = await prisma.user.count();
  if (existing > 0) {
    return c.json(
      {
        success: false,
        error: { code: "REGISTRATION_DISABLED", message: "An account already exists. Sign in instead." },
      },
      403,
    );
  }

  const body = await c.req.json();
  const parsed = registerSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  try {
    const tokens = await authService.register(parsed.data.email, parsed.data.password, parsed.data.name);
    /*
     * Setup signs the first administrator in, so it opens a session like any other
     * sign-in. Without this the very first session would be the one browser that
     * cannot appear in its own session list.
     *
     * The response shape is unchanged: `accessToken`, `refreshToken`, `expiresIn`,
     * plus the additive `hasSession`. The web client reads the tokens it already
     * knew about, so adding a field here breaks nothing.
     */
    const userId = userFromTokens(tokens.accessToken);
    const sessionId = userId ? await openSession(userId, c) : null;
    return c.json({
      success: true,
      data: sessionId ? authService.issueSession(userId!, sessionId) : tokens,
    });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "REGISTRATION_FAILED", message: err.message } },
      400,
    );
  }
});

authRoutes.post("/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = loginSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  /*
   * The human check runs FIRST, before the password is even compared.
   *
   * Not an ordering preference: bcrypt at cost 12 is deliberately expensive, so a
   * password-first order would let anyone spend this server's CPU on unverified
   * requests - the exact load the captcha exists to refuse. It also keeps the answer
   * honest, because a rejected captcha says nothing about whether the credentials
   * would have been right.
   *
   * The gate is a no-op unless `CAP_SITE_KEY` and `CAP_SECRET_KEY` are both set, so an
   * instance without a captcha is unchanged.
   */
  const gate = await captchaGate(parsed.data.captchaToken);
  if (!gate.ok) return c.json(gate.body, gate.status);

  let tokens: Awaited<ReturnType<typeof authService.login>>;
  try {
    tokens = await authService.login(parsed.data.email, parsed.data.password);
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "LOGIN_FAILED", message: err.message } },
      401,
    );
  }

  const userId = userFromTokens(tokens.accessToken)!;

  /*
   * The second factor is checked AFTER the password and never before it.
   *
   * Answering "that account needs a code" to a caller who has not proved the
   * password would confirm, to anyone who guesses an email address, which accounts
   * have 2FA on - a small disclosure, but a free one to avoid, since the check
   * costs nothing here.
   */
  const account = await prisma.user.findUnique({
    where: { id: userId },
    select: { twoFactorEnabled: true, twoFactorSecret: true, twoFactorBackupCodes: true },
  });

  if (account?.twoFactorEnabled && account.twoFactorSecret) {
    const submitted = parsed.data.code ?? "";
    if (!submitted) {
      return c.json(secondFactorRejection(true), 401);
    }

    /*
     * A backup code is accepted only when it is a backup code's SHAPE and it matches
     * a stored one. `verifySecondFactor` handles the 6-digit TOTP; anything else
     * with a hyphen is treated as a recovery code, so a user whose phone is gone can
     * still sign in. The code is spent on use, which is the whole point of a
     * recovery code being single-use.
     */
    const viaTotp = /^\d{6}$/.test(submitted.replace(/\s/g, ""))
      ? verifySecondFactor(account.twoFactorSecret, submitted)
      : false;

    const backup = viaTotp
      ? null
      : await consumeBackupCode(userId, account.twoFactorBackupCodes, submitted);

    if (!viaTotp && !backup) {
      return c.json(secondFactorRejection(false), 401);
    }

    /*
     * A spent backup code is reported in the response rather than only in the toast
     * after it has been used. It is the last warning the user gets before running
     * out, and it is invisible until they try to use one.
     */
    if (backup) {
      const sessionId = await openSession(userId, c);
      const issued = sessionId ? authService.issueSession(userId, sessionId) : tokens;
      return c.json({ success: true, data: { ...issued, backupCodeUsed: true, backupCodesLeft: backup.left } });
    }
  } else if (account?.twoFactorEnabled && !account.twoFactorSecret) {
    /*
     * The requirement is on but no secret is stored, which should be impossible.
     * Failing CLOSED is the only defensible reading: 2FA was switched on and the
     * secret is gone, so the account cannot prove itself. It is a state an operator
     * has to clear in the database, and that is a better outcome than silently
     * downgrading the account to password-only.
     */
    return c.json(
      {
        success: false,
        error: {
          code: "TWO_FACTOR_MISCONFIGURED",
          message: "Two-factor is switched on for this account but the secret is missing. An operator has to reset it.",
        },
      },
      401,
    );
  }

  const sessionId = await openSession(userId, c);
  const issued = sessionId ? authService.issueSession(userId, sessionId) : tokens;
  // The cookie is what makes the OTHER shell already signed in - see `auth-cookie.ts`.
  c.header("Set-Cookie", refreshCookie(c, issued.refreshToken), { append: true });
  return c.json({ success: true, data: issued });
});

// POST /auth/refresh — exchange a refresh token for a new pair
authRoutes.post("/refresh", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  // Body first, then the cookie: the same-origin path keeps its stored token, and a shell that
  // never signed in has only the one the other origin's login left in the shared cookie.
  const token =
    typeof body?.refreshToken === "string" && body.refreshToken
      ? body.refreshToken
      : readRefreshCookie(c);
  if (!token) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "A refreshToken is required." } },
      400,
    );
  }

  const claims = authService.refreshTokenClaims(token);
  if (!claims) {
    return c.json(
      {
        success: false,
        error: { code: "REFRESH_TOKEN_INVALID", message: "Your session has expired. Sign in again." },
      },
      401,
    );
  }

  /*
   * The user is re-read rather than trusted from the token's claim.
   *
   * A refresh token lives for 7 days, and in that time the account can be deleted. Without
   * this check, a deleted user would keep minting valid 24-hour sessions for a week - the
   * one case where "the token is cryptographically valid" and "this session should exist"
   * come apart.
   */
  const user = await prisma.user.findUnique({ where: { id: claims.userId }, select: { id: true } });
  if (!user) {
    return c.json(
      { success: false, error: { code: "REFRESH_TOKEN_INVALID", message: "Your session has expired. Sign in again." } },
      401,
    );
  }

  /*
   * The session's revocation state is checked here and not inside
   * `refreshTokenClaims`, because this route is the one place where an EXPIRED access
   * token is the expected input and must not be the reason for refusal. A refresh
   * token whose session row was revoked, though, must not be able to mint another
   * 24 hours: otherwise "Revoke" would only hide a row until the browser renewed,
   * which is exactly the shape of a revoke button that does nothing.
   *
   * A refresh token with no `sessionId` claim is a token from before session records
   * existed. It is left working rather than refused: revoking it is impossible
   * (there is no row), and signing those users out of a working session to enforce a
   * rule that cannot be satisfied would be a bug, not a security win. The claim is
   * present on every token issued from now on.
   */
  const sessionId = claims.sessionId
    ? await sessionForClaim(claims.userId, claims.sessionId, { fresh: true })
    : null;
  if (claims.sessionId && !sessionId) {
    return c.json(
      {
        success: false,
        error: { code: "SESSION_REVOKED", message: "This session was signed out. Sign in again." },
      },
      401,
    );
  }

  // The new pair carries the same session id, so renewing does not orphan the row and
  // rotate the user into a session the list has never seen.
  const renewed = authService.refresh(claims.userId, sessionId);
  // Refresh the cookie in step: it may have been the source, so a stale value would keep
  // re-issuing from a token whose lifetime is running out for the other shell.
  c.header("Set-Cookie", refreshCookie(c, renewed.refreshToken), { append: true });
  return c.json({ success: true, data: renewed });
});

// GET /auth/me — current user profile
authRoutes.get("/me", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      role: { select: { id: true, name: true, label: true, permissions: true } },
    },
  });

  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found" } },
      404,
    );
  }

  // Permissions travel with the profile so the dashboard can hide what it cannot
  // do. This is a convenience, never the control: every route re-checks.
  return c.json({
    success: true,
    data: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role?.name ?? "viewer",
      roleLabel: user.role?.label ?? "Viewer",
      permissions: user.role?.permissions ?? [],
    },
  });
});