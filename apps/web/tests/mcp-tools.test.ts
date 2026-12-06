/**
 * The tool-parameter summariser behind the MCP tools sheet.
 *
 * The sheet shows `name: type` chips under each tool. Those come from a JSON Schema
 * written by someone else's server, so the cases that matter are the ugly ones: no
 * schema at all, an array whose item type is elsewhere, an enum, and a schema that
 * nests deeply enough to be worth refusing to follow.
 */
import { describe, expect, test } from "bun:test";
import { toolParams } from "../src/lib/mcp";

describe("tool parameters", () => {
  test("reads properties and required, in declaration order", () => {
    const params = toolParams({
      type: "object",
      properties: {
        path: { type: "string" },
        limit: { type: "number" },
      },
      required: ["path"],
    });
    expect(params).toEqual([
      { name: "path", type: "string", required: true },
      { name: "limit", type: "number", required: false },
    ]);
  });

  test("an array names its item type", () => {
    expect(toolParams({ properties: { paths: { type: "array", items: { type: "string" } } } })).toEqual([
      { name: "paths", type: "string[]", required: false },
    ]);
  });

  test("an enum is a quoted union, not the word object", () => {
    expect(toolParams({ properties: { mode: { enum: ["read", "write"] } } })[0].type).toBe(
      '"read" | "write"',
    );
  });

  test("no schema, an empty schema, and garbage all mean no parameters", () => {
    expect(toolParams(null)).toEqual([]);
    expect(toolParams(undefined)).toEqual([]);
    expect(toolParams({})).toEqual([]);
    expect(toolParams("a string")).toEqual([]);
    expect(toolParams({ properties: [] })).toEqual([]);
  });

  test("a deep items chain stops instead of recursing forever", () => {
    let node: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 40; i++) node = { type: "array", items: node };
    const [param] = toolParams({ properties: { deep: node } });
    expect(param.type.endsWith("[]")).toBe(true);
    expect(param.type.length).toBeLessThan(40);
  });

  test("a required list that is not a list is ignored rather than trusted", () => {
    const [param] = toolParams({ properties: { x: { type: "string" } }, required: "x" });
    expect(param.required).toBe(false);
  });
});
