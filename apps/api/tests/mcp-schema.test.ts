/**
 * The MCP server schema, as a pure function of the request body.
 *
 * One of these encodes a decision rather than mechanics: `invocable` must default
 * to FALSE. Letting a model choose to run a stdio server means a model's decision
 * spawns a process with the API's privileges, so opt-in is the only safe default,
 * while `enabled` (external clients may reach the endpoint) is true on
 * registration - the two switches answer different questions and must not drift
 * into one default.
 *
 * No database, no Hono context: the schema is the whole subject.
 */
import { describe, expect, test } from "bun:test";
import { serverSchema, slugSchema } from "../src/routes/mcp-schema.js";

const base = { name: "Filesystem", slug: "filesystem", transport: "stdio", command: "bunx" };

describe("the MCP server schema", () => {
  test("model access and reachability default in opposite directions", () => {
    const parsed = serverSchema.parse(base);
    // Registration must not silently hand a model the ability to spawn a process.
    expect(parsed.invocable).toBe(false);
    // But a server registered for an external client is reachable immediately.
    expect(parsed.enabled).toBe(true);
  });

  test("the slug rule admits url-safe names and nothing else", () => {
    expect(slugSchema.safeParse("filesystem-2").success).toBe(true);
    for (const bad of ["Filesystem", "-lead", "trail-", "a_b", "", "a".repeat(65)]) {
      expect(slugSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("a remote server may omit a command, and a local one may omit a url", () => {
    // The schema is shape-only; the required field per transport is enforced by
    // the route, which knows which transport it is looking at.
    expect(serverSchema.safeParse({ name: "x", slug: "x", transport: "http" }).success).toBe(true);
    expect(serverSchema.safeParse({ name: "x", slug: "x", transport: "stdio" }).success).toBe(true);
  });

  test("args and env are arrays and records, so the list UI round-trips them", () => {
    const parsed = serverSchema.parse({
      ...base,
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/app"],
      env: { API_KEY: "abc123" },
    });
    expect(parsed.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/app"]);
    expect(parsed.env).toEqual({ API_KEY: "abc123" });
  });
});
