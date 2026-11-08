/*
 * A rejected login must not be retried by the 401 interceptor.
 *
 * This was found by driving the real login page with a wrong password after the captcha
 * went in. The toast said "That verification did not pass" instead of "Invalid
 * credentials", and the network log showed why: the first `/auth/login` answered 401, the
 * interceptor renewed the session (there was none) and replayed the POST, and the replay
 * carried the SAME Cap token - which the first attempt had already spent. So the user was
 * told to solve the widget again, for a password they had typed wrong.
 *
 * The captcha is what made it visible, but the retry was always wrong: a 401 from a
 * credential check means "these credentials are bad", never "this session aged out", and
 * replaying it resubmits exactly the credentials the server just refused. Any future
 * single-use element of a login body would be burned the same way.
 *
 * The test is on the classifier rather than on the interceptor because the interceptor
 * needs a live axios adapter to observe; the classifier is the decision that was wrong.
 */
import { describe, expect, test } from "bun:test";
import { isCredentialCheck } from "../src/lib/api";

describe("credential checks are not session renewals", () => {
  test("the login and register paths are credential checks", () => {
    expect(isCredentialCheck("/auth/login")).toBe(true);
    expect(isCredentialCheck("/auth/register")).toBe(true);
  });

  test("a full URL matches too, because axios keeps the request as it was made", () => {
    // With a configured baseURL axios stores `url` as the caller passed it, but a caller
    // may pass an absolute one; both must be recognised or the guard silently misses.
    expect(isCredentialCheck("http://localhost:3001/auth/login")).toBe(true);
    expect(isCredentialCheck("/api/auth/login")).toBe(true);
  });

  test("an ordinary authenticated call is still retried", () => {
    // The retry is the whole point of the interceptor, so the guard must be narrow.
    expect(isCredentialCheck("/accounts")).toBe(false);
    expect(isCredentialCheck("/auth/refresh")).toBe(false);
    expect(isCredentialCheck("/auth/me")).toBe(false);
  });

  test("a path that merely CONTAINS the word is not a credential check", () => {
    // `/auth/login` must not swallow a path that happens to mention logging in.
    expect(isCredentialCheck("/admin/login-attempts")).toBe(false);
    expect(isCredentialCheck("/auth/login-history")).toBe(false);
    expect(isCredentialCheck(undefined)).toBe(false);
  });
});
