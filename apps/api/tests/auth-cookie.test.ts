/**
 * The shared refresh cookie.
 *
 * These are the attributes that decide whether the feature works at all, and every one of them
 * fails silently in a browser: a wrong `Path` means the cookie never reaches `/auth/refresh`, a
 * missing `Domain` keeps it to one origin (which is the whole bug), a missing `Secure` on a TLS
 * deployment is a token in the clear, and a cleared cookie whose attributes do not match the
 * one that set it leaves the original in place - a sign-out that signs back in.
 */
import { describe, expect, test } from "bun:test";
import {
  clearedRefreshCookie,
  isSecureRequest,
  readRefreshCookie,
  refreshCookie,
} from "../src/services/auth-cookie.js";

/** The two fields of a Hono context these functions touch. */
function context(url: string, headers: Record<string, string> = {}) {
  return {
    req: {
      url,
      header: (name: string) => headers[name.toLowerCase()],
    },
  } as any;
}

const attributes = (cookie: string) =>
  Object.fromEntries(
    cookie
      .split(";")
      .slice(1)
      .map((part) => {
        const [key, ...rest] = part.trim().split("=");
        return [key, rest.join("=")];
      }),
  );

describe("refreshCookie", () => {
  test("scopes to the shared parent domain and the auth path", () => {
    process.env.AUTH_COOKIE_DOMAIN = ".wincs.dev";
    const cookie = refreshCookie(context("http://api/auth/refresh"), "token-abc");
    const attrs = attributes(cookie);

    expect(cookie.startsWith("wp_refresh=token-abc")).toBe(true);
    expect(attrs.Path).toBe("/api/auth");
    expect(attrs.Domain).toBe("wincs.dev");
    expect(cookie).not.toContain("; ;");
    expect(attrs.HttpOnly).toBeDefined();

    delete process.env.AUTH_COOKIE_DOMAIN;
  });

  test("unset domain leaves it host-only, so a single-origin deployment still works", () => {
    delete process.env.AUTH_COOKIE_DOMAIN;
    const attrs = attributes(refreshCookie(context("http://localhost:3001/auth/refresh"), "t"));
    expect(attrs.Domain).toBeUndefined();
  });

  test("Secure follows X-Forwarded-Proto, not the socket nginx sees", () => {
    // TLS terminated in front: the socket is plain http but the browser is on https.
    const forwarded = refreshCookie(
      context("http://api/auth/refresh", { "x-forwarded-proto": "https" }),
      "t",
    );
    expect(attributes(forwarded).Secure).toBeDefined();

    const plain = refreshCookie(context("http://api/auth/refresh"), "t");
    expect(plain.includes("Secure")).toBe(false);
  });

  test("first entry of a proto chain wins, and case does not matter", () => {
    expect(isSecureRequest(context("http://api/", { "x-forwarded-proto": "HTTPS, http" }))).toBe(true);
    expect(isSecureRequest(context("http://api/", { "x-forwarded-proto": "http, https" }))).toBe(false);
  });

  test("falls back to the request url when no proxy header is present", () => {
    expect(isSecureRequest(context("https://api/auth/refresh"))).toBe(true);
    expect(isSecureRequest(context("http://api/auth/refresh"))).toBe(false);
  });
});

describe("clearedRefreshCookie", () => {
  test("matches the setter's path and domain, or the original survives", () => {
    process.env.AUTH_COOKIE_DOMAIN = "wincs.dev";
    const set = attributes(refreshCookie(context("http://api/auth/refresh"), "t"));
    const cleared = attributes(clearedRefreshCookie(context("http://api/auth/refresh")));

    expect(cleared.Path).toBe(set.Path);
    expect(cleared.Domain).toBe(set.Domain);
    expect(cleared["Max-Age"]).toBe("0");
    expect(cleared.Expires).toContain("1970");

    delete process.env.AUTH_COOKIE_DOMAIN;
  });
});

describe("readRefreshCookie", () => {
  test("finds the value among other cookies", () => {
    const c = context("http://api/auth/refresh", {
      cookie: "a=1; wp_refresh=signed.token.value; b=2",
    });
    expect(readRefreshCookie(c)).toBe("signed.token.value");
  });

  test("empty when absent or blank", () => {
    expect(readRefreshCookie(context("http://api/auth/refresh"))).toBe("");
    expect(
      readRefreshCookie(context("http://api/auth/refresh", { cookie: "wp_refresh=; x=y" })),
    ).toBe("");
  });

  test("a cookie whose name merely ends with the same text is not a match", () => {
    const c = context("http://api/auth/refresh", { cookie: "not_wp_refresh=other" });
    expect(readRefreshCookie(c)).toBe("");
  });
});
