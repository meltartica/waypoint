/**
 * The stored `allowedModels` JSON: legacy whitelists, the newer blacklist object,
 * and enforcement on both the requested id and its alias target.
 */
import { describe, expect, test } from "bun:test";
import { modelAllowedByPolicy, parseModelPolicy } from "../src/services/model-policy.js";

describe("parseModelPolicy", () => {
  test("all, absent and malformed values mean unrestricted", () => {
    expect(parseModelPolicy("all")).toBeNull();
    expect(parseModelPolicy(null)).toBeNull();
    expect(parseModelPolicy(undefined)).toBeNull();
    expect(parseModelPolicy({ mode: "deny", models: "gpt-4" })).toBeNull();
    expect(parseModelPolicy({ mode: "allow", models: ["gpt-4"] })).toBeNull();
  });

  test("legacy arrays are whitelists and empty lists are unrestricted", () => {
    expect(parseModelPolicy(["a", " a ", "b"])).toEqual({ mode: "allow", models: ["a", "b"] });
    expect(parseModelPolicy([])).toBeNull();
    expect(parseModelPolicy(["", "  "])).toBeNull();
  });

  test("the deny object is a blacklist and an empty one is unrestricted", () => {
    expect(parseModelPolicy({ mode: "deny", models: ["a", "a", " b "] })).toEqual({
      mode: "deny",
      models: ["a", "b"],
    });
    expect(parseModelPolicy({ mode: "deny", models: [] })).toBeNull();
  });
});

describe("modelAllowedByPolicy", () => {
  test("no policy allows every model", () => {
    expect(modelAllowedByPolicy(null, "anything")).toBe(true);
  });

  test("whitelist allows only listed ids or listed alias targets", () => {
    const policy = parseModelPolicy(["gpt-4", "claude"]);
    expect(modelAllowedByPolicy(policy, "gpt-4")).toBe(true);
    expect(modelAllowedByPolicy(policy, "gpt-5")).toBe(false);
    expect(modelAllowedByPolicy(policy, "fast", "gpt-4")).toBe(true);
    expect(modelAllowedByPolicy(policy, "slow", "gpt-5")).toBe(false);
  });

  test("blacklist blocks listed ids and listed alias targets, including alias names", () => {
    const policy = parseModelPolicy({ mode: "deny", models: ["gpt-4", "fast"] });
    expect(modelAllowedByPolicy(policy, "gpt-4")).toBe(false);
    expect(modelAllowedByPolicy(policy, "gpt-5")).toBe(true);
    expect(modelAllowedByPolicy(policy, "fast", "gpt-5")).toBe(false);
    expect(modelAllowedByPolicy(policy, "call-me", "gpt-4")).toBe(false);
    expect(modelAllowedByPolicy(policy, "other", "gpt-5")).toBe(true);
  });
});
