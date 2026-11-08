/*
 * Session renewal (the `/auth/refresh` path).
 *
 * The property that matters is the one line of type checking in the service: an ACCESS token
 * must not be spendable as a refresh token. `generateTokens` signs both with the same
 * secret, so without the `type` claim any access token - including one copied out of a log,
 * a proxy or a browser history - could be replayed at `/auth/refresh` to mint a fresh
 * 24-hour session, indefinitely. That would turn a leak with a short lifetime into a
 * permanent one, so it gets a test rather than a comment.
 *
 * No database and no network: the service is exercised through the token itself.
 *
 * These tests deliberately do NOT cover revocation: `refreshTokenClaims` answers "is this a
 * refresh token, and whose?" and the route asks the session table separately, because an
 * expired access token is a refresh route's normal input and a strict check here would make
 * renewal impossible exactly when it is needed.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";
import jwt from "jsonwebtoken";

/*
 * The service refuses to sign with a missing or published secret, so this file supplies
 * its own BEFORE importing it. The value is deliberately unlike anything `.env.example`
 * ships: a test that leaned on the old fallback would keep passing while the deployment
 * it was meant to protect signed tokens with a string anyone can read.
 */
const SECRET = "test-only-secret-0123456789abcdef0123456789abcdef";
process.env.JWT_SECRET = SECRET;

const { authService } = await import("../src/services/auth.js");

describe("a refresh token is the only thing that may extend a session", () => {
  test("a refresh token yields the user it was issued to", () => {
    const token = jwt.sign({ userId: "u1", type: "refresh" }, SECRET, { expiresIn: "7d" });
    expect(authService.refreshTokenClaims(token)?.userId).toBe("u1");
  });

  test("the session claim survives the round trip, so renewal keeps the same session row", () => {
    const token = jwt.sign({ userId: "u1", sessionId: "s1", type: "refresh" }, SECRET, { expiresIn: "7d" });
    expect(authService.refreshTokenClaims(token)).toEqual({ userId: "u1", sessionId: "s1" });
  });

  test("an ACCESS token is refused, even though it verifies against the same secret", () => {
    const access = jwt.sign({ userId: "u1" }, SECRET, { expiresIn: "24h" });
    // This is the whole reason the `type` claim exists.
    expect(authService.refreshTokenClaims(access)).toBeNull();
  });

  test("a forged `type` on someone else's signature is still refused", () => {
    const wrongKey = jwt.sign({ userId: "u1", type: "refresh" }, "not-the-secret", { expiresIn: "7d" });
    expect(authService.refreshTokenClaims(wrongKey)).toBeNull();
  });

  test("an expired refresh token is refused", () => {
    const stale = jwt.sign({ userId: "u1", type: "refresh" }, SECRET, { expiresIn: "-1s" });
    expect(authService.refreshTokenClaims(stale)).toBeNull();
  });

  test("a token with no user is refused rather than trusted for an empty id", () => {
    expect(authService.refreshTokenClaims(jwt.sign({ type: "refresh" }, SECRET, { expiresIn: "7d" }))).toBeNull();
    expect(authService.refreshTokenClaims("not-a-jwt")).toBeNull();
    expect(authService.refreshTokenClaims("")).toBeNull();
  });

  test("renewal issues BOTH a new access token and a new refresh window", () => {
    // Returning only a new access token would hand the caller a session that dies in 24h
    // with nothing left to renew it - the exact state this whole path exists to leave.
    const renewed = authService.refresh("u1") as { accessToken: string; refreshToken: string };
    expect(renewed.accessToken).toBeTruthy();
    expect(renewed.refreshToken).toBeTruthy();
    expect(authService.refreshTokenClaims(renewed.refreshToken)?.userId).toBe("u1");
    expect(renewed.refreshToken).not.toBe(renewed.accessToken);
  });
});
