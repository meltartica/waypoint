/**
 * Where the MCP OAuth callback points, and where the browser goes back to.
 *
 * The failure these pin: `CONSOLE_ORIGIN` defaults to `http://localhost:3000` in
 * docker-compose, so a deployment on a real hostname that never overrode it registered
 * `http://localhost:3000/api/mcp/oauth/callback` with every authorization server it
 * talked to. The operator's phone then followed a redirect to its own loopback. The
 * request already knows the host, so that has to win over the placeholder.
 *
 * No database, no Hono context: these are pure string precedence rules.
 */
import { describe, expect, test } from "bun:test";
import { callbackUrl, consoleReturnUrl, originFromRequest } from "../src/services/mcp-oauth-urls.js";

describe("the registered callback URL", () => {
  test("an explicit redirect URI wins over everything", () => {
    const env = { MCP_OAUTH_REDIRECT_URI: "https://gw.example.com/cb", CONSOLE_ORIGIN: "http://x" };
    expect(callbackUrl(env, "https://console.example.com")).toBe("https://gw.example.com/cb");
  });

  test("the request's own origin beats the compose default", () => {
    // This is the bug: CONSOLE_ORIGIN is set (to the localhost placeholder) and the
    // deployment is not on localhost.
    const env = { CONSOLE_ORIGIN: "http://localhost:3000" };
    expect(callbackUrl(env, "https://console.example.com")).toBe(
      "https://console.example.com/api/mcp/oauth/callback",
    );
  });

  test("CONSOLE_ORIGIN is the fallback when the request says nothing", () => {
    expect(callbackUrl({ CONSOLE_ORIGIN: "https://console.example.com" }, null)).toBe(
      "https://console.example.com/api/mcp/oauth/callback",
    );
  });

  test("a trailing slash never doubles", () => {
    expect(callbackUrl({ CONSOLE_ORIGIN: "https://console.example.com/" }, null)).toBe(
      "https://console.example.com/api/mcp/oauth/callback",
    );
  });

  test("nothing configured and no host is still a recognisable URL", () => {
    expect(callbackUrl({}, null)).toBe("http://localhost:3000/api/mcp/oauth/callback");
  });
});

describe("the origin read off a request", () => {
  test("scheme comes from the forwarded header, because nginx terminates TLS", () => {
    expect(originFromRequest({ host: "console.example.com", proto: "https" })).toBe(
      "https://console.example.com",
    );
    expect(originFromRequest({ host: "localhost:3000", proto: null })).toBe("http://localhost:3000");
  });

  test("no host means no origin, not a guess", () => {
    expect(originFromRequest({})).toBeNull();
    expect(originFromRequest({ host: "   " })).toBeNull();
  });
});

describe("where the browser lands", () => {
  test("the console's MCP page is /mcp, on the origin that served the callback", () => {
    expect(consoleReturnUrl("oauth=connected", "https://console.example.com")).toBe(
      "https://console.example.com/mcp?oauth=connected",
    );
  });

  test("relative when nothing is known, so a dev run stays same-origin", () => {
    expect(consoleReturnUrl("oauth=denied", null)).toBe("/mcp?oauth=denied");
  });
});
