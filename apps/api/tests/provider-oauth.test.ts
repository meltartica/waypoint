/**
 * "Sign in with your account": the device grant, its polling, and what a token response may say.
 *
 * These exist because every failure here is silent in a browser. A wrong `grant_type` answers
 * `unsupported_grant_type` (which reads like a wrong endpoint); polling faster than the interval
 * earns `slow_down` (which reads like a stalled sign-in); a missing `interval` defaults to five
 * seconds (RFC 8628), and treating it as zero hammers the provider; and an ID-token flow that sends
 * the access token as the bearer authenticates as nobody, so the first request 401s with a token
 * that looks fine.
 *
 * Pure: no network, no database.
 */
import { describe, expect, test } from "bun:test";

const {
  bearerFor,
  deviceRequestBody,
  flowFor,
  parseDeviceResponse,
  parseTokenResponse,
  parseWorkspaces,
  pollRequestBody,
  providerOAuthFlows,
} = await import("../src/services/provider-oauth.js");

describe("the flows this deployment offers", () => {
  test("Mistral is always available, with its published values", () => {
    const flow = flowFor("mistral");
    expect(flow?.deviceEndpoint).toBe("https://auth.mistral.ai/oauth2/device/auth");
    expect(flow?.tokenEndpoint).toBe("https://auth.mistral.ai/oauth2/token");
    expect(flow?.audience).toBe("https://api.mistral.ai");
    expect(flow?.scope).toContain("offline_access");
    expect(flow?.bearer).toBe("id_token");
  });

  test("OpenCode is offered only when the deployment configures it", () => {
    // No public authorization server exists for it, so there is nothing to hardcode - the same
    // rule as SSO: unconfigured is a missing button, never a locked door.
    expect(flowFor("opencode")).toBeNull();

    process.env.OPENCODE_OAUTH_DEVICE_URL = "https://example.test/device";
    process.env.OPENCODE_OAUTH_TOKEN_URL = "https://example.test/token";
    process.env.OPENCODE_OAUTH_CLIENT_ID = "opencode-cli";
    expect(flowFor("opencode")?.bearer).toBe("access_token");
    expect(providerOAuthFlows().map((f) => f.provider)).toEqual(["mistral", "opencode"]);

    delete process.env.OPENCODE_OAUTH_DEVICE_URL;
    delete process.env.OPENCODE_OAUTH_TOKEN_URL;
    delete process.env.OPENCODE_OAUTH_CLIENT_ID;
    expect(flowFor("opencode")).toBeNull();
  });

  test("an unknown provider has no flow", () => {
    expect(flowFor("openai")).toBeNull();
  });
});

describe("the two request bodies", () => {
  const flow = flowFor("mistral")!;

  test("the device request carries the client id, scope and audience", () => {
    const body = new URLSearchParams(deviceRequestBody(flow));
    expect(body.get("client_id")).toBe(flow.clientId);
    expect(body.get("scope")).toBe("openid offline_access email profile");
    expect(body.get("audience")).toBe("https://api.mistral.ai");
  });

  test("the poll uses the device_code GRANT TYPE, not authorization_code", () => {
    const body = new URLSearchParams(pollRequestBody(flow, "dev-123"));
    expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(body.get("device_code")).toBe("dev-123");
    expect(body.get("client_id")).toBe(flow.clientId);
  });

  test("a flow without an audience sends no empty parameter", () => {
    const body = new URLSearchParams(pollRequestBody({ ...flow, audience: undefined }, "d"));
    expect(body.has("audience")).toBe(false);
  });
});

describe("parsing the answers", () => {
  test("a device grant needs all three fields, and defaults the interval", () => {
    expect(parseDeviceResponse({ device_code: "d", user_code: "u" })).toBeNull();
    const grant = parseDeviceResponse({
      device_code: "d",
      user_code: "ABCD-1234",
      verification_uri: "https://auth.example/activate",
      verification_uri_complete: "https://auth.example/activate?code=ABCD-1234",
      expires_in: 600,
    });
    expect(grant?.userCode).toBe("ABCD-1234");
    // RFC 8628: an omitted interval means five seconds. Treating it as zero is a slow_down loop.
    expect(grant?.intervalSeconds).toBe(5);
  });

  test("tokens: an expiry is a timestamp, and `expires_in` is optional", () => {
    const now = 1_700_000_000_000;
    const tokens = parseTokenResponse({ id_token: "id", expires_in: 3600 }, now);
    expect(tokens.idToken).toBe("id");
    expect(tokens.expiresAt).toBe(Math.floor(now / 1000) + 3600);
    expect(parseTokenResponse({ access_token: "a" }, now).expiresAt).toBeNull();
  });

  test("pending is an error FIELD with no tokens, not a failed parse", () => {
    const pending = parseTokenResponse({ error: "authorization_pending" });
    expect(pending.error).toBe("authorization_pending");
    expect(pending.accessToken).toBeNull();
  });

  test("workspaces: the first entry with an organization wins, and none is not a failure", () => {
    expect(
      parseWorkspaces({
        workspaces: [
          { id: "", organization_id: "" },
          { id: "wrk_1", organization_id: "org_1" },
          { id: "wrk_2", organization_id: "org_2" },
        ],
      }),
    ).toEqual({ organizationId: "org_1", workspaceId: "wrk_1" });

    // A personal account has none; the sign-in still succeeds, without the header.
    expect(parseWorkspaces({ workspaces: [] })).toEqual({ organizationId: null, workspaceId: null });
    expect(parseWorkspaces(null)).toEqual({ organizationId: null, workspaceId: null });
  });

  test("the bearer follows the flow's declaration, with the other token as fallback", () => {
    const mistral = flowFor("mistral")!;
    expect(bearerFor(mistral, parseTokenResponse({ id_token: "id", access_token: "acc" }))).toBe("id");
    // A provider that omits the ID token must still yield a usable credential.
    expect(bearerFor(mistral, parseTokenResponse({ access_token: "acc" }))).toBe("acc");
  });
});
