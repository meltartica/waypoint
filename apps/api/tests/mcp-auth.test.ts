/**
 * Remote-server credentials: header building, redaction and the injection guard.
 *
 * The two properties worth a test rather than a comment:
 *
 *  - `describeAuth` must never carry the secret. It feeds the list and the edit
 *    form, so a leak here is a token readable by anyone with `mcp.view`.
 *  - `mcpRequestHeaders` must apply the credential headers FIRST, so a custom header
 *    map cannot override `Content-Type` / `Accept` / `MCP-Protocol-Version`. An
 *    override breaks streamable HTTP in a way that looks like a broken server.
 */
import { describe, expect, test } from "bun:test";
import {
  asAuth,
  authHeaderProblem,
  buildAuthHeaders,
  describeAuth,
  isSafeHeader,
  mcpRequestHeaders,
} from "../src/services/mcp-auth.js";

describe("credential headers", () => {
  test("each mode writes the header its server expects", () => {
    expect(buildAuthHeaders({ mode: "bearer", token: "abc" })).toEqual({
      Authorization: "Bearer abc",
    });
    expect(buildAuthHeaders({ mode: "prefix", prefix: "Token", token: "abc" })).toEqual({
      Authorization: "Token abc",
    });
    expect(buildAuthHeaders({ mode: "raw", value: "Bearer 123" })).toEqual({
      Authorization: "Bearer 123",
    });
    expect(buildAuthHeaders({ mode: "headers", headers: { "X-API-Key": "k" } })).toEqual({
      "X-API-Key": "k",
    });
  });

  test("basic auth is base64 of user:pass, and survives non-latin1", () => {
    const header = buildAuthHeaders({ mode: "basic", username: "u", password: "p" }).Authorization;
    expect(header).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);
    // btoa would throw here; the password must round-trip as UTF-8.
    const utf8 = buildAuthHeaders({ mode: "basic", username: "u", password: "pässwörd" }).Authorization;
    expect(utf8).toBe(`Basic ${Buffer.from("u:pässwörd", "utf8").toString("base64")}`);
  });

  test("no credentials, and garbage in the column, both mean no header", () => {
    expect(buildAuthHeaders(null)).toEqual({});
    expect(buildAuthHeaders({ mode: "nonsense" })).toEqual({});
    expect(buildAuthHeaders("a string")).toEqual({});
    expect(buildAuthHeaders({ mode: "bearer" })).toEqual({});
    expect(asAuth({ mode: "basic", username: "u" })).toBeNull();
  });

  test("protocol headers win over a custom header map", () => {
    const headers = mcpRequestHeaders({
      protocolVersion: "2025-11-25",
      sessionId: "s1",
      auth: {
        mode: "headers",
        headers: { "Content-Type": "text/plain", Accept: "*/*", "Mcp-Session-Id": "spoof" },
      },
    });
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers.Accept).toBe("application/json, text/event-stream");
    expect(headers["Mcp-Session-Id"]).toBe("s1");
    expect(headers["MCP-Protocol-Version"]).toBe("2025-11-25");
  });

  test("a session id is only sent when there is one", () => {
    expect(mcpRequestHeaders({ protocolVersion: "v" })["Mcp-Session-Id"]).toBeUndefined();
  });
});

describe("what the dashboard is allowed to see", () => {
  test("no summary ever contains the secret", () => {
    const summaries = [
      describeAuth({ mode: "bearer", token: "SECRET_TOKEN" }),
      describeAuth({ mode: "basic", username: "u", password: "SECRET_PASSWORD" }),
      describeAuth({ mode: "prefix", prefix: "Token", token: "SECRET_TOKEN" }),
      describeAuth({ mode: "raw", value: "SECRET_VALUE" }),
      describeAuth({ mode: "headers", headers: { "X-API-Key": "SECRET_HEADER" } }),
    ];
    for (const summary of summaries) {
      const json = JSON.stringify(summary);
      expect(json).not.toContain("SECRET");
    }
  });

  test("the non-secret hint is kept so an edit form can be populated", () => {
    expect(describeAuth({ mode: "basic", username: "alice", password: "p" })).toEqual({
      mode: "basic",
      hint: "alice",
      headerNames: [],
    });
    expect(describeAuth({ mode: "prefix", prefix: "ApiKey", token: "t" })?.hint).toBe("ApiKey");
    expect(describeAuth({ mode: "headers", headers: { "X-A": "1", "X-B": "2" } })).toEqual({
      mode: "headers",
      hint: null,
      headerNames: ["X-A", "X-B"],
    });
    expect(describeAuth(null)).toBeNull();
  });
});

describe("header injection", () => {
  test("a value with CR or LF is refused, not escaped", () => {
    expect(isSafeHeader("X-Key", "value")).toBe(true);
    expect(isSafeHeader("X-Key", "value\r\nX-Evil: 1")).toBe(false);
    expect(isSafeHeader("X-Key", "value\nX-Evil: 1")).toBe(false);
    expect(isSafeHeader("Bad Header", "v")).toBe(false);
    expect(isSafeHeader("", "v")).toBe(false);
  });

  test("the guard reports the offending name on write", () => {
    const problem = authHeaderProblem({
      mode: "headers",
      headers: { "X-Ok": "1", "X-Bad": "a\nb" },
    });
    expect(problem).toContain("X-Bad");
    expect(authHeaderProblem({ mode: "headers", headers: { "X-Ok": "1" } })).toBeNull();
    // Non-header modes build their own single safe header.
    expect(authHeaderProblem({ mode: "bearer", token: "a\nb" })).toBeNull();
  });
});
