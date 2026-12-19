import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { prisma } from "./prisma.js";
import { setting, settingMs } from "./instance-settings.js";
import { sessionForClaim } from "./sessions.js";
import { loginLookup, normalizeUsername } from "./user-profile.js";

/*
 * The signing key for every token this instance issues.
 *
 * There is deliberately no fallback. A default would mean a deployment that forgot
 * JWT_SECRET signs tokens with a string that is already in this file, so anyone who
 * can read the repository can mint an admin session - a silent, total auth bypass.
 * The placeholders that ship in `.env.example` are rejected for the same reason:
 * they are published, so they are not secrets.
 *
 * Resolved lazily rather than at import, so a unit test can supply its own value and
 * so a missing key names the variable instead of surfacing as a module-load crash.
 */
const PUBLISHED_PLACEHOLDER_SECRETS = new Set([
  "change-this-to-a-random-secret",
  "dev-secret-change-me",
]);

/** The instance secret. Exported so a signed URL (the link preview's assets) can reuse it. */
export function jwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret || PUBLISHED_PLACEHOLDER_SECRETS.has(secret)) {
    throw new Error(
      "JWT_SECRET is not set to a real secret. Generate one with `openssl rand -hex 32` and set it in .env. Every token this instance issues is signed with it.",
    );
  }
  return secret;
}

/*
 * Session lifetimes are SETTINGS, not constants - see `instance-settings.ts`.
 *
 * They are resolved through the synchronous snapshot because `jwt.sign` takes `expiresIn`
 * on the spot, and a policy value is not worth making every token issue async for.
 */
const accessTokenTtl = (): jwt.SignOptions["expiresIn"] => String(setting("auth.accessTokenTtl")) as jwt.SignOptions["expiresIn"];
const refreshTokenTtl = (): jwt.SignOptions["expiresIn"] => String(setting("auth.refreshTokenTtl")) as jwt.SignOptions["expiresIn"];

/**
 * What a verified token says about its bearer.
 *
 * `sessionId` is null for a token that carries no session claim, which is the honest
 * description of a token minted before session records existed - it is still a valid
 * credential, it simply cannot be listed or revoked. Callers must not substitute a
 * "most recent session" guess for the null: that would label the wrong browser as the
 * current one exactly when two sign-ins happen close together.
 */
export interface AuthPayload {
  userId: string;
  sessionId: string | null;
}

/**
 * A password hash that no bcrypt comparison can ever match.
 *
 * SSO accounts carry `sso:<random>` in `password_hash` (see `services/oidc.ts`) rather than a
 * real hash, because the column is not nullable. That makes the column useless for telling
 * "this account has a password" from "this account can only sign in through the identity
 * provider" - so `isLocalPasswordHash` is the test, and it lives here next to the hashing so
 * the two cannot drift apart.
 */
export function isLocalPasswordHash(hash: string | null | undefined): boolean {
  return typeof hash === "string" && hash.length > 0 && !hash.startsWith("sso:");
}

/**
 * Record a sign-in and return its session id, or null if the record could not be written.
 *
 * Imported lazily inside the function on purpose. `sessions.ts` pulls in the Prisma client,
 * and the auth test suite imports this module without a database on the promise that nothing
 * here connects at import time - a top-level import of `sessions.ts` would still be safe
 * today, but the lazy import makes that guarantee local to the call instead of a property
 * someone has to remember.
 */
export async function openSession(
  userId: string,
  c: Parameters<typeof import("./sessions.js")["createSession"]>[1],
): Promise<string | null> {
  const { createSession } = await import("./sessions.js");
  return createSession(userId, c);
}

export class AuthService {
  async register(email: string, password: string, name?: string, username?: string) {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new Error("Email already registered");
    }
    const handle = username === undefined ? null : normalizeUsername(username);
    if (username !== undefined && !handle) {
      throw new Error("Invalid username");
    }
    if (handle) {
      const taken = await prisma.user.findUnique({ where: { username: handle }, select: { id: true } });
      if (taken) throw new Error("Username already taken");
    }

    // Registration is only reachable during first-run setup (the route refuses
    // once an account exists), so the registrant owns the gateway. The `admin`
    // role is seeded at boot, so this connect cannot miss.
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await prisma.user.create({
      data: {
        email,
        username: handle,
        passwordHash,
        name: name ?? null,
        role: { connect: { name: "admin" } },
      },
    });

    return this.generateTokens(user.id);
  }

  async login(identifier: string, password: string) {
    const lookup = loginLookup(identifier);
    const user = lookup ? await prisma.user.findUnique({ where: lookup }) : null;
    if (!user) {
      throw new Error("Invalid credentials");
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      throw new Error("Invalid credentials");
    }

    return this.generateTokens(user.id);
  }

  async verifyToken(token: string): Promise<AuthPayload> {
    const payload = jwt.verify(token, jwtSecret()) as { userId: string; sessionId?: string };
    /*
     * The session claim is checked HERE rather than in the middleware, so every caller of
     * `verifyToken` inherits revocation - including the protocol surfaces that accept a
     * dashboard JWT. Checking it in only one caller is how a "revoke" button ends up
     * ending one session out of four.
     */
    const sessionId = await sessionForClaim(payload.userId, payload.sessionId);
    return { userId: payload.userId, sessionId };
  }

  /**
   * The user id behind a REFRESH token, or null if the token is unusable.
   *
   * Why this exists at all: `generateTokens` has always issued a 7-day refresh token and
   * reported `expiresIn` to the client, but **nothing could consume it** - the access token
   * lasts 24h and then the session was simply over, with no renewal path and no way for the
   * UI to tell "expired" from "forbidden". A client that stored the refresh token held a
   * credential it could never spend.
   *
   * The `type` claim is checked, and that check is the whole security value: an ACCESS token
   * verifies against the same secret, so without it any access token - including one leaked
   * from a log or a proxy - could be replayed here to mint a fresh 24-hour session
   * indefinitely. Refreshing may only extend a session that was explicitly given the right
   * to be extended.
   *
   * The `sessionId` claim comes back with the user id, and `null` is meaningful: a token
   * that names no session is a token from before session records existed, and the caller
   * must mint a fresh one rather than inventing an id. **The revocation check is
   * deliberately NOT here** - this runs inside `POST /auth/refresh`, whose entire job is to
   * rescue a session whose access token has expired, so refusing a revoked refresh token is
   * correct but refusing an EXPIRED access token is not. Callers hand the returned claim to
   * `sessionForClaim` on the paths where a revoked session must not be revived.
   */
  refreshTokenClaims(token: string): AuthPayload | null {
    try {
      const payload = jwt.verify(token, jwtSecret()) as {
        userId?: string;
        type?: string;
        sessionId?: string;
      };
      if (payload.type !== "refresh" || !payload.userId) return null;
      return { userId: payload.userId, sessionId: payload.sessionId ?? null };
    } catch {
      // Expired, tampered with, or signed with another secret: all the same answer.
      return null;
    }
  }

  /** A fresh pair for a renewing session, so the caller gets a new refresh window too. */
  refresh(userId: string, sessionId?: string | null) {
    return this.generateTokens(userId, sessionId);
  }

  /**
   * Issue a session for a user who authenticated elsewhere (SSO).
   *
   * Public and separate from `login` on purpose: no password is involved, so nothing here
   * should be reachable from a password flow, and the caller must have already verified
   * who the person is.
   */
  issueSession(userId: string, sessionId?: string | null) {
    return this.generateTokens(userId, sessionId);
  }

  /**
   * Open a new session for a user who proved who they are.
   *
   * The two steps are separate calls on purpose: `openSession` needs the request (for the
   * user agent and IP) and `generateTokens` must stay synchronous, because `jwt.sign` takes
   * `expiresIn` from the settings snapshot without awaiting. Callers do:
   *
   * ```ts
   * const sessionId = await openSession(user.id, c);
   * return c.json({ success: true, data: authService.issueSession(user.id, sessionId) });
   * ```
   *
   * `sessionId` is null when the record could not be written; the tokens are still issued,
   * and are then simply not revocable - see `createSession`.
   */
  private generateTokens(userId: string, sessionId?: string | null) {
    /*
     * Two claims rather than one, deliberately: `sessionId` is what makes revocation real,
     * and `hasSession` is what makes the login response honest. A caller must be able to
     * tell "this sign-in was recorded" from "no session record exists", and a missing
     * `sessionId` cannot carry that on its own without every reader inventing a rule.
     */
    const accessClaims = sessionId ? { userId, sessionId } : { userId };
    const refreshClaims = sessionId
      ? { userId, sessionId, type: "refresh" }
      : { userId, type: "refresh" };

    const accessToken = jwt.sign(accessClaims, jwtSecret(), {
      expiresIn: accessTokenTtl(),
    });
    const refreshToken = jwt.sign(refreshClaims, jwtSecret(), {
      expiresIn: refreshTokenTtl(),
    });

    return {
      accessToken,
      refreshToken,
      /*
       * Reported from the SAME setting the token was signed with. It was a hardcoded 86400
       * and would have kept telling clients "24h" after an operator changed the lifetime -
       * a client that trusts it would renew at the wrong moment or not at all.
       */
      expiresIn: Math.floor(settingMs("auth.accessTokenTtl") / 1000),
      /**
       * False when the session record could not be written, so the dashboard can say the
       * sign-in will not appear in the session list instead of quietly showing a list that
       * is missing the browser the user is looking at it from.
       */
      hasSession: sessionId != null,
    };
  }
}

export const authService = new AuthService();
