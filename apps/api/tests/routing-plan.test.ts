/*
 * THROWAWAY verification for T1-3 (routing configuration). Delete after use.
 *   bun test ./apps/api/tmp-verify/routing-plan.test.ts
 *
 * The ordering rules are pure, so they are exercised directly; the strategies that
 * need prices or measured latency are verified live (t1-3-live.ts).
 */
process.env.DATABASE_URL = "postgresql://waypoint:changeme@localhost:5432/waypoint_db";

import { expect, test } from "bun:test";

const { filterAllowedConnections } = await import("../src/services/provider.js");
const { levelsFromValues, assignPriorities, parseRoutingSettings, DEFAULT_ROUTING } = await import(
  "../src/services/routing.js"
);
const { isGatewayPolicyError } = await import("../src/services/policy-error.js");

const accounts = [
  { id: "a", provider: "opencode_go", priority: 0 },
  { id: "b", provider: "opencode_zen", priority: 0 },
  { id: "c", provider: "mistral", priority: 0 },
];

test("no allowlist: the pool passes through untouched", () => {
  expect(filterAllowedConnections(accounts, null)).toHaveLength(3);
  expect(filterAllowedConnections(accounts, [])).toHaveLength(3);
});

test("the allowlist filters without reordering", () => {
  // Order matters because the router rotates: keeping the input order means the
  // rotation still spreads load across the permitted accounts.
  const out = filterAllowedConnections(accounts, ["opencode_zen", "opencode_go"]);
  expect(out.map((a) => a.provider)).toEqual(["opencode_go", "opencode_zen"]);
});

test("a pool emptied by the allowlist is refused, never silently widened", () => {
  let thrown: unknown = null;
  try {
    filterAllowedConnections(accounts, ["openai"]);
  } catch (err) {
    thrown = err;
  }
  expect(isGatewayPolicyError(thrown)).toBe(true);
  expect((thrown as any).status).toBe(403);
  expect((thrown as any).code).toBe("connection_not_allowed");
});

test("equal values share a level, so the router still rotates between them", () => {
  expect(levelsFromValues([2, 2, 5], 1e-9)).toEqual([1, 1, 2]);
});

test("an unmeasured account sorts last, not first", () => {
  // null is "no data", which is not a claim of being cheap or fast.
  expect(levelsFromValues([10, null, 30], 1e-9)).toEqual([1, 3, 2]);
});

test("latency is bucketed, so a few milliseconds does not pin one account", () => {
  expect(levelsFromValues([1200, 1220, 1900], 250)).toEqual([1, 1, 2]);
});

test("the native preference outranks cost and latency levels", () => {
  const withNative = assignPriorities(accounts, [1, 2, 3], new Set(["mistral"]), true);
  const mistral = withNative.find((a) => a.provider === "mistral")!;
  const cheapestNonNative = withNative.find((a) => a.provider === "opencode_go")!;
  // mistral's cost level is the WORST (3) yet it must still be tried first.
  expect(mistral.priority).toBeLessThan(cheapestNonNative.priority);
  expect(mistral.priority).toBe(2000 + 3 - 1000);
});

test("without the native preference the levels are used as given", () => {
  const out = assignPriorities(accounts, [1, 1, 2], new Set(), false);
  expect(out.map((a) => a.priority)).toEqual([1, 1, 2]);
});

test("stored priorities pass through unmodified under the priority strategy", () => {
  const stored = [
    { id: "a", provider: "openai", priority: 5 },
    { id: "b", provider: "groq", priority: 1 },
  ];
  const out = assignPriorities(stored, stored.map((a) => a.priority), new Set(), false);
  expect(out.map((a) => a.priority)).toEqual([5, 1]);
});

test("routing settings parse per field, so one bad value does not reset the rest", () => {
  expect(parseRoutingSettings(null)).toEqual(DEFAULT_ROUTING);
  expect(parseRoutingSettings({ strategy: "cost_optimized", maxRetries: 0 })).toEqual({
    strategy: "cost_optimized",
    maxRetries: 0,
  });
  // An unknown strategy falls back; the valid retry count is kept.
  expect(parseRoutingSettings({ strategy: "nonsense", maxRetries: 4 })).toEqual({
    strategy: DEFAULT_ROUTING.strategy,
    maxRetries: 4,
  });
  // Out-of-range retries fall back; the valid strategy is kept.
  expect(parseRoutingSettings({ strategy: "round_robin", maxRetries: 99 })).toEqual({
    strategy: "round_robin",
    maxRetries: DEFAULT_ROUTING.maxRetries,
  });
});
