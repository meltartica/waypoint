import { Hono } from "hono";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { authMiddleware } from "../middleware/auth.js";
import { isLocalPasswordHash } from "../services/auth.js";
import { forgetSession, sweepSessions } from "../services/sessions.js";
import {
  beginTwoFactorSetup,
  describeSecondFactor,
  disableTwoFactor,
  enableTwoFactor,
} from "../services/second-factor.js";
import { generateSecret, otpauthUrl } from "../services/totp.js";

/*
 * The caller's own account.
 *
 * Every route here acts on `c.get("userId")` and none of them accepts a user id from
 * the request. That is the whole security posture of this file: "change your password"
 * and "change someone's password" must not be the same code path, because the day one
 * of them forgets a check is the day the other one becomes an account takeover. There
 * is no `:id` parameter, no `userId` field in any body, and nothing here can be pointed
 * at another person.
 *
 * A field is never echoed back except where the user has to read it once: the TOTP
 * secret appears only in the setup response, and the recovery codes only in the enable
 * response. `GET /account` reports `hasPassword` and `twoFactorEnabled` as booleans so
 * the page can render a status without ever holding the credential.
 *
 * The other routes that modify users live in `users-admin.ts` and act on other people,
 * behind `users.manage`. This file is the one place a person edits themselves, and it
 * deliberately has no permission gate at all: requiring a permission to change your own
 * password would mean a viewer could not.
 */
export const accountSelfRoutes = new Hono();

accountSelfRoutes.use("*", authMiddleware);

/* ------------------------------------------------------------------ profile */

const updateProfileSchema = z
  .object({
    /**
     * Space-only names are rejected rather than trimmed to empty by the client.
     *
     * `.trim()` runs BEFORE `.min(1)`, so `"   "` fails here as `""` - the right
     * outcome, and it happens on the server where it cannot be skipped.
     */
    name: z.string().trim().min(1, "Enter a name.").max(64).optional(),
    email: z.string().email("Enter a valid email address.").optional(),
  })
  .refine((value) => value.name !== undefined || value.email !== undefined, {
    message: "Nothing to update.",
  });

/** The caller's profile, as the Account page reads it. */
accountSelfRoutes.get("/", async (c) => {
  const userId = c.get("userId");

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      createdAt: true,
      passwordHash: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
      twoFactorBackupCodes: true,
      role: { select: { name: true } },
    },
  });

  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found." } },
      404,
    );
  }

  const twoFactor = describeSecondFactor(user);

  return c.json({
    success: true,
    data: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role?.name ?? "viewer",
      createdAt: user.createdAt,
      twoFactorEnabled: user.twoFactorEnabled,
      /*
       * Derived from the hash PREFIX, not from the column being null.
       *
       * SSO accounts are created with `sso:<random>` in `password_hash`, because the
       * column is not nullable - so "has a hash" is true for exactly the accounts
       * that have no password, and the naive check reports the opposite. The prefix
       * test lives in `isLocalPasswordHash` so this rule exists once.
       */
      hasPassword: isLocalPasswordHash(user.passwordHash),
      // Additive, and the page needs it to say how many recovery codes are left. The
      // secret itself is never in this response.
      twoFactorBackupCodesLeft: twoFactor.backupCodesLeft,
      twoFactorHasSecret: twoFactor.hasSecret,
    },
  });
});

accountSelfRoutes.patch("/", async (c) => {
  const userId = c.get("userId");
  const parsed = updateProfileSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { name, email } = parsed.data;

  if (email) {
    /*
     * Checked before the write so the answer is a 409 with a sentence a person can
     * act on, rather than Prisma's unique-constraint error surfacing as a 500. The
     * database constraint is still the authority - this is a nicer message for the
     * common case, not a replacement for it - so the create/update below still
     * catches the race where two people claim the same address at once.
     */
    const taken = await prisma.user.findFirst({
      where: { email, id: { not: userId } },
      select: { id: true },
    });
    if (taken) {
      return c.json(
        {
          success: false,
          error: { code: "EMAIL_TAKEN", message: "That email address is already in use." },
        },
        409,
      );
    }
  }

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        // Only the provided fields are written, so a PATCH that changes the name does
        // not clear the email (which an `undefined` would do if it were spread).
        ...(name !== undefined ? { name } : {}),
        ...(email !== undefined ? { email } : {}),
      },
      select: { id: true, email: true, name: true, createdAt: true },
    });

    return c.json({ success: true, data: user });
  } catch (err: any) {
    // P2002 is Prisma's unique-constraint violation: the other half of the check above.
    if (err?.code === "P2002") {
      return c.json(
        {
          success: false,
          error: { code: "EMAIL_TAKEN", message: "That email address is already in use." },
        },
        409,
      );
    }
    throw err;
  }
});

/* ----------------------------------------------------------------- password */

const passwordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password."),
  newPassword: z.string().min(8, "Use at least 8 characters.").max(128),
});

accountSelfRoutes.post("/password", async (c) => {
  const userId = c.get("userId");
  const parsed = passwordSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true },
  });
  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found." } },
      404,
    );
  }

  /*
   * An SSO account has no password to compare against, so this is a 400 with a
   * sentence rather than a confusing "wrong password" for a password that was never
   * set. Setting a FIRST password on such an account is deliberately not offered:
   * it would let someone signed in through the identity provider add a second,
   * unmanaged way into the account, which is a decision that belongs to whoever runs
   * the provider rather than to this endpoint.
   */
  if (!isLocalPasswordHash(user.passwordHash)) {
    return c.json(
      {
        success: false,
        error: {
          code: "PASSWORD_NOT_SET",
          message: "This account signs in through single sign-on and has no password to change.",
        },
      },
      400,
    );
  }

  const valid = await bcrypt.compare(parsed.data.currentPassword, user.passwordHash);
  if (!valid) {
    return c.json(
      { success: false, error: { code: "PASSWORD_INCORRECT", message: "That current password is not correct." } },
      400,
    );
  }

  // The same cost factor the register and seed paths use, so a changed password is
  // no weaker than the one it replaces.
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);

  /*
   * Nothing else is touched, and in particular no session is revoked.
   *
   * Signing the caller's OWN session out on a password change is a foot-gun that reads
   * as a bug: the user is told the password changed, then bounced to the login screen
   * and has to sign in again with the password they just set. The sessions they would
   * want ended are the other ones, and that is what `GET /account/sessions` and its
   * revoke buttons are for. Leaving them is a deliberate choice, not an omission.
   */
  await prisma.user.update({ where: { id: userId }, data: { passwordHash } });

  return c.json({ success: true, data: { updated: true } });
});

/* ------------------------------------------------------------------ two-factor */

const codeSchema = z.object({
  /*
   * Loose on the way in: 6 digits, or one of the `xxxxx-xxxxx` recovery codes.
   *
   * Validating the exact shape here would reject a recovery code as a malformed TOTP
   * with a message that sends the user to their authenticator app, which is the one
   * place the code they actually have is not.
   */
  code: z.string().trim().min(6, "Enter the code from your authenticator app.").max(32),
});

accountSelfRoutes.post("/2fa/setup", async (c) => {
  const userId = c.get("userId");

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found." } },
      404,
    );
  }

  const secret = generateSecret();
  await beginTwoFactorSetup(userId, secret);

  /*
   * The secret and the URI are returned here and NOWHERE ELSE.
   *
   * This is the one response that carries the credential, because the user has to be
   * able to read it to put it into their app. Nothing else in the API returns it -
   * not `GET /account`, not the session list - so a stolen session can start a setup
   * but cannot read an existing secret out of the API.
   */
  return c.json({
    success: true,
    data: {
      secret,
      otpauthUrl: otpauthUrl(secret, user.email),
    },
  });
});

accountSelfRoutes.post("/2fa/enable", async (c) => {
  const userId = c.get("userId");
  const parsed = codeSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const codes = await enableTwoFactor(userId, parsed.data.code);
  if (!codes) {
    return c.json(
      {
        success: false,
        error: {
          code: "CODE_INVALID",
          message:
            "That code is not valid. Start the setup again if your authenticator app shows a different account.",
        },
      },
      400,
    );
  }

  return c.json({
    success: true,
    data: {
      enabled: true,
      /*
       * Shown once, on this response only. They are not retrievable afterwards: the
       * page is expected to display them for the user to save, and to say so clearly,
       * because a recovery code nobody wrote down is not a recovery code.
       */
      backupCodes: codes,
    },
  });
});

accountSelfRoutes.post("/2fa/disable", async (c) => {
  const userId = c.get("userId");
  const parsed = codeSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const result = await disableTwoFactor(userId, parsed.data.code);

  if (result === "no-secret") {
    return c.json(
      {
        success: false,
        error: { code: "TWO_FACTOR_NOT_SET_UP", message: "Two-factor is not set up on this account." },
      },
      400,
    );
  }
  if (result === "invalid") {
    return c.json(
      {
        success: false,
        error: { code: "CODE_INVALID", message: "That code is not valid. Check your authenticator app and try again." },
      },
      400,
    );
  }

  return c.json({ success: true, data: { enabled: false } });
});

/* ------------------------------------------------------------------ sessions */

/**
 * How many rows the list will show.
 *
 * Capped because the list is a page, not an export, and because an unbounded query on
 * a sign-in-per-day account is an unbounded response body. The cap is stated in the
 * response shape rather than being silently applied by a `take`.
 */
const SESSION_PAGE_SIZE = 50;

accountSelfRoutes.get("/sessions", async (c) => {
  const userId = c.get("userId");
  const currentSessionId = c.get("sessionId") ?? null;

  const rows = await prisma.session.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: SESSION_PAGE_SIZE,
    select: {
      id: true,
      userAgent: true,
      ip: true,
      createdAt: true,
      lastUsedAt: true,
      revokedAt: true,
    },
  });

  return c.json({
    success: true,
    data: {
      sessions: rows.map((row) => ({
        id: row.id,
        userAgent: row.userAgent,
        ip: row.ip,
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
        /*
         * Resolved from the token's own `sessionId` claim - not from "the newest row"
         * and not from `lastUsedAt`.
         *
         * A guess is wrong in exactly the situation the label exists for: two devices
         * signed in around the same time, or a phone that made a request more recently
         * than the laptop it is being read on. When the claim is absent (a token from
         * before session records) nothing is marked current, and the page says so.
         */
        current: currentSessionId != null && row.id === currentSessionId,
        revoked: row.revokedAt != null,
        revokedAt: row.revokedAt,
      })),
      currentSessionId,
      limit: SESSION_PAGE_SIZE,
      /**
       * Whether the caller's own session is among these rows. False means the token
       * has no session claim, so the browser reading the page cannot revoke itself -
       * and the page must say that instead of showing a Revoke button that would
       * leave the user looking at a page they can no longer authenticate.
       */
      currentIsTracked: currentSessionId != null && rows.some((row) => row.id === currentSessionId),
    },
  });
});

accountSelfRoutes.delete("/sessions/:id", async (c) => {
  const userId = c.get("userId");
  const id = c.req.param("id");

  /*
   * `updateMany` with `userId` in the WHERE, rather than `update` by id.
   *
   * The session id is not a secret - it travels as a JWT claim - so a plain `update`
   * would let anyone holding an id revoke a session belonging to someone else. The
   * filter is what makes this endpoint safe, and `updateMany` is how it becomes both
   * the authorisation check and the write in one statement: it returns a count of
   * zero when the row is not the caller's, and there is no window in between.
   */
  const result = await prisma.session.updateMany({
    where: { id, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  if (result.count === 0) {
    /*
     * Deliberately the same answer whether the row does not exist, belongs to someone
     * else, or was already revoked. A distinct 403 for "not yours" would confirm the
     * existence of another user's session id, and none of the three cases gives the
     * user a different next action.
     */
    return c.json(
      {
        success: false,
        error: { code: "SESSION_NOT_FOUND", message: "That session was not found. It may already be revoked." },
      },
      404,
    );
  }

  /*
   * Drop the in-process cache entry so the revocation takes effect on the NEXT request
   * rather than up to a touch interval later. For the caller's own session this is what
   * makes "sign out this browser" immediate instead of "immediate, in five minutes".
   */
  forgetSession(id);

  return c.json({ success: true, data: { revoked: id } });
});

accountSelfRoutes.delete("/sessions", async (c) => {
  const userId = c.get("userId");
  const currentSessionId = c.get("sessionId") ?? null;

  /*
   * Sign out everywhere else.
   *
   * The caller's own row is excluded - revoking it would sign the user out mid-click
   * and leave them on a page whose next request 401s, which is not what "sign out
   * other devices" means. When the caller has no session claim there is nothing to
   * preserve, so every row is revoked; that is the honest reading of a token that
   * cannot be identified.
   */
  const result = await prisma.session.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(currentSessionId ? { id: { not: currentSessionId } } : {}),
    },
    data: { revokedAt: new Date() },
  });

  // Any cached positive for this user's other sessions is now stale. Those are keyed by
  // session id, so the ones not in this batch are removed by the sweep in `sessions.ts`
  // on their next use - forgetting them here would require listing what was revoked.
  const revoked = await prisma.session.findMany({
    where: { userId, revokedAt: { not: null }, id: { not: currentSessionId ?? "" } },
    select: { id: true },
  });
  for (const row of revoked) forgetSession(row.id);

  // Housekeeping on a path that already writes: cheap, and it keeps the table bounded
  // without a scheduler of its own.
  sweepSessions().catch(() => {});

  return c.json({ success: true, data: { revoked: result.count } });
});
