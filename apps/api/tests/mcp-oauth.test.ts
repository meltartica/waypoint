/**
 * OAuth discovery: the decisions that can be checked without a provider.
 *
 * Four of them are spec requirements rather than style, so each gets an assertion:
 * a `resource` with no query or fragment (RFC 8707), the path-form well-known URI
 * before the root one (RFC 9728), `resource_metadata` read out of a
 * `WWW-Authenticate` header whose URL can contain a comma, and a refusal to
 * authorize against a server that does not advertise PKCE S256 (MCP 2025-11-25).
 *
 * The network half (fetch + registration) is not tested here on purpose: the test
 * suite must run with no network, and a mock would only prove the mock.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  authorizationServerCandidates,
  b64url,
  canonicalResource,
  parseWwwAuthenticate,
  pkcePair,
  protectedResourceCandidates,
  readAuthorizationServer,
  readResourceMetadata,
} from "../src/services/mcp-oauth-discovery.js";

describe("the resource parameter", () => {
  test("drops the query and the fragment, keeps the path and the port", () => {
    expect(canonicalResource("https://mcp.example.com/mcp?x=1#frag")).toBe(
      "https://mcp.example.com/mcp",
    );
    expect(canonicalResource("https://mcp.example.com:8443/public/mcp/")).toBe(
      "https://mcp.example.com:8443/public/mcp",
    );
    // A bare origin keeps its slash: "https://host" and "https://host/" are one URI.
    expect(canonicalResource("https://mcp.example.com")).toBe("https://mcp.example.com/");
  });
});

describe("where the metadata lives", () => {
  test("protected-resource metadata is tried under the PATH first, then the root", () => {
    expect(protectedResourceCandidates("https://example.com/public/mcp")).toEqual([
      "https://example.com/.well-known/oauth-protected-resource/public/mcp",
      "https://example.com/.well-known/oauth-protected-resource",
    ]);
    // A server at the root has one location, not the same one twice.
    expect(protectedResourceCandidates("https://example.com/")).toEqual([
      "https://example.com/.well-known/oauth-protected-resource",
    ]);
  });

  test("authorization server metadata is tried in both RFC 8414 and OIDC positions", () => {
    expect(authorizationServerCandidates("https://auth.example.com/tenant1")).toEqual([
      "https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
      "https://auth.example.com/.well-known/openid-configuration/tenant1",
      "https://auth.example.com/.well-known/oauth-authorization-server",
      "https://auth.example.com/.well-known/openid-configuration",
    ]);
  });
});

describe("the 401 challenge", () => {
  test("resource_metadata and scope survive a URL containing a comma", () => {
    const header =
      'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource?x=1,2", scope="files:read files:write"';
    expect(parseWwwAuthenticate(header)).toEqual({
      resourceMetadata: "https://mcp.example.com/.well-known/oauth-protected-resource?x=1,2",
      scope: "files:read files:write",
    });
  });

  test("a missing or empty header answers nulls rather than throwing", () => {
    expect(parseWwwAuthenticate(null)).toEqual({ resourceMetadata: null, scope: null });
    expect(parseWwwAuthenticate("Basic realm=x")).toEqual({ resourceMetadata: null, scope: null });
  });

  test("a resource document without an authorization server is unusable", () => {
    expect(readResourceMetadata({ resource: "https://x/mcp", authorization_servers: [1, "https://a"] })).toEqual({
      resource: "https://x/mcp",
      authorizationServers: ["https://a"],
      scopes: [],
    });
    expect(readResourceMetadata(null)).toEqual({
      resource: null,
      authorizationServers: [],
      scopes: [],
    });
  });
});

describe("the authorization server document", () => {
  const base = {
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token",
    registration_endpoint: "https://auth.example.com/register",
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["files:read"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
  };

  test("a provider without PKCE S256 is refused, not downgraded", () => {
    expect(() =>
      readAuthorizationServer({ ...base, code_challenge_methods_supported: ["plain"] }, "https://a"),
    ).toThrow(/PKCE S256/);
    expect(() =>
      readAuthorizationServer({ ...base, code_challenge_methods_supported: undefined }, "https://a"),
    ).toThrow(/PKCE S256/);
  });

  test("a provider missing an endpoint is refused", () => {
    expect(() =>
      readAuthorizationServer({ ...base, token_endpoint: undefined }, "https://a"),
    ).toThrow(/authorization_endpoint and token_endpoint/);
  });

  test("the document that passes is read into the shape the flow needs", () => {
    expect(readAuthorizationServer(base, "https://auth.example.com")).toEqual({
      issuer: "https://auth.example.com",
      authorizationEndpoint: base.authorization_endpoint,
      tokenEndpoint: base.token_endpoint,
      registrationEndpoint: base.registration_endpoint,
      scopes: ["files:read"],
      tokenAuthMethods: ["client_secret_post", "none"],
    });
  });

  test("no registration endpoint is reported as null, not as a failure", () => {
    expect(
      readAuthorizationServer({ ...base, registration_endpoint: undefined }, "https://a")
        .registrationEndpoint,
    ).toBeNull();
  });
});

describe("PKCE", () => {
  test("the challenge is base64url(sha256(verifier)) and the verifier is long enough", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).toBe(b64url(createHash("sha256").update(verifier).digest()));
    // Two calls must not share a verifier.
    expect(pkcePair().verifier).not.toBe(verifier);
  });
});
