/**
 * The callback URL of an SSO flow, per browser origin.
 *
 * The console (:3000) and the chat shell (:3100) are separate origins, so a sign-in that
 * starts on one of them has to come back to that one - otherwise it signs you in on the
 * shell you were not looking at. The two ends of a flow compute this value in different
 * requests from different headers (`Origin` on the XHR that starts it, `Host` on the
 * navigation the provider redirects to), so the invariant worth testing is that they
 * agree, and that an origin nobody configured does not get a callback URL minted for it.
 *
 * No network, no database: `redirectUriFor` is pure, and `oidcConfig` only reads env.
 */
import { describe, expect, test } from "bun:test";
import { OIDC_CALLBACK_PATH, type OidcConfig, oidcConfig, redirectUriFor } from "../src/services/oidc.js";

const CONSOLE = "http://localhost:3000";
const CHAT = "http://localhost:3100";

function config(redirectUris: string[]): OidcConfig {
  return {
    issuer: "https://idp.example.com",
    clientId: "waypoint",
    clientSecret: null,
    redirectUri: redirectUris[0]!,
    redirectUris,
    scopes: "openid email profile",
    buttonLabel: "Sign in with SSO",
    roleClaim: "groups",
    roleMap: {},
    defaultRole: "viewer",
    autoCreate: true,
    allowedDomains: [],
    allowedGroups: [],
  };
}

const BOTH = config([`${CONSOLE}${OIDC_CALLBACK_PATH}`, `${CHAT}${OIDC_CALLBACK_PATH}`]);

describe("redirectUriFor", () => {
  test("each configured origin gets its own callback URL", () => {
    expect(redirectUriFor(BOTH, CONSOLE)).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
    expect(redirectUriFor(BOTH, CHAT)).toBe(`${CHAT}${OIDC_CALLBACK_PATH}`);
  });

  test("the start and the callback resolve to the same URL from different headers", () => {
    // The start sends `Origin`; the callback is a navigation, so the proxy's `Host` and
    // `X-Forwarded-Proto` are what the route rebuilds the origin from. Both arrive here
    // as an origin string, and a trailing slash must not change the answer.
    expect(redirectUriFor(BOTH, CHAT)).toBe(redirectUriFor(BOTH, `${CHAT}/`));
  });

  test("an origin that is not configured falls back to the primary URL", () => {
    expect(redirectUriFor(BOTH, "http://evil.example.com")).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
    expect(redirectUriFor(BOTH, "http://localhost:9999")).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
  });

  test("no origin at all falls back to the primary URL", () => {
    expect(redirectUriFor(BOTH, null)).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
  });

  test("a value that is not a URL falls back rather than being pasted into the query", () => {
    expect(redirectUriFor(BOTH, "localhost:3100")).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
    expect(redirectUriFor(BOTH, "")).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
  });

  test("one configured URL means one origin, as before the split", () => {
    const single = config([`${CONSOLE}${OIDC_CALLBACK_PATH}`]);
    expect(redirectUriFor(single, CHAT)).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
  });

  test("a trailing slash on the configured value still matches", () => {
    const sloppy = config([`${CONSOLE}${OIDC_CALLBACK_PATH}/`, `${CHAT}${OIDC_CALLBACK_PATH}/`]);
    expect(redirectUriFor(sloppy, CHAT)).toBe(`${CHAT}${OIDC_CALLBACK_PATH}`);
  });
});

describe("oidcConfig redirect URIs", () => {
  test("OIDC_REDIRECT_URI is a comma-separated list, first value primary", () => {
    const previous = process.env.OIDC_REDIRECT_URI;
    process.env.OIDC_ISSUER = "https://idp.example.com";
    process.env.OIDC_CLIENT_ID = "waypoint";
    process.env.OIDC_REDIRECT_URI = ` ${CONSOLE}${OIDC_CALLBACK_PATH} , ${CHAT}${OIDC_CALLBACK_PATH} `;
    try {
      const parsed = oidcConfig()!;
      expect(parsed.redirectUri).toBe(`${CONSOLE}${OIDC_CALLBACK_PATH}`);
      expect(parsed.redirectUris).toEqual([`${CONSOLE}${OIDC_CALLBACK_PATH}`, `${CHAT}${OIDC_CALLBACK_PATH}`]);
    } finally {
      process.env.OIDC_REDIRECT_URI = previous;
    }
  });

  test("an unset variable leaves one default URL, not an empty list", () => {
    const previous = process.env.OIDC_REDIRECT_URI;
    process.env.OIDC_ISSUER = "https://idp.example.com";
    process.env.OIDC_CLIENT_ID = "waypoint";
    delete process.env.OIDC_REDIRECT_URI;
    try {
      const parsed = oidcConfig()!;
      expect(parsed.redirectUris).toHaveLength(1);
      expect(parsed.redirectUri).toBe(parsed.redirectUris[0]);
    } finally {
      process.env.OIDC_REDIRECT_URI = previous;
    }
  });
});
