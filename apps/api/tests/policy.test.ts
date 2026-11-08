/*
 * Policy invariants.
 *
 * Every case here is something that was WRONG at some point in this repository's life and
 * was found by driving it rather than by reading it. They are tests so the next person does
 * not have to rediscover them, and so a future refactor that quietly reintroduces one fails
 * here instead of in production.
 *
 * Nothing in this file touches the database or the network: the suite has to run in CI,
 * where there is no stack, and a test that needs one is a test that gets skipped.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";

const { protocolErrorEnvelope } = await import("../src/services/protocol-errors.js");
const { isGenerationPath } = await import("../src/services/gateway-limits.js");
const { parseBudget, periodWindow, isBlocking, budgetMessage } = await import("../src/services/budgets.js");
const { validateAliases, parseAliases } = await import("../src/services/model-aliases.js");
const { enforceRateLimit, resetRateLimit } = await import("../src/services/gateway-rate-limit.js");
const { tenantScope } = await import("../src/services/provider.js");

describe("each protocol gets its own error envelope", () => {
  test("OpenAI says `error` and carries no Waypoint wrapper", () => {
    const { body } = protocolErrorEnvelope("openai", "boom", 429);
    expect(body.error.message).toBe("boom");
    expect(body.error.type).toBe("rate_limit_error");
    // A Waypoint `{success:false}` body breaks every one of these clients.
    expect((body as any).success).toBeUndefined();
  });

  test("each protocol speaks its own vocabulary for the SAME failure", () => {
    // 401 and 403 must not share a spelling either: telling a client its key is invalid
    // when it is merely not permitted makes it discard a working credential.
    const unauthorized = protocolErrorEnvelope("openai", "nope", 401).body.error;
    const forbidden = protocolErrorEnvelope("openai", "nope", 403).body.error;
    expect(unauthorized.code).toBe("invalid_api_key");
    expect(forbidden.code).toBe("permission_denied");

    expect(protocolErrorEnvelope("anthropic", "boom", 429).body.type).toBe("error");
    expect(protocolErrorEnvelope("gemini", "boom", 429).body.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(typeof protocolErrorEnvelope("ollama", "boom", 429).body.error).toBe("string");
  });
});

describe("what counts as a generation request", () => {
  test("the paid surfaces are in, the listings are out", () => {
    for (const path of ["/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
      expect(isGenerationPath(path)).toBe(true);
    }
    for (const path of ["/v1/models", "/healthz"]) {
      expect(isGenerationPath(path)).toBe(false);
    }
  });
});

describe("spend caps", () => {
  test("a limit of zero is rejected rather than read as 'spend nothing'", () => {
    expect(parseBudget({ limitUsd: 0, period: "month", action: "block" })).toBeNull();
    expect(parseBudget({ limitUsd: -1, period: "month", action: "block" })).toBeNull();
  });

  test("a calendar month resets on the 1st, not 30 days after first use", () => {
    const day = periodWindow("day", new Date("2026-03-15T12:00:00Z"));
    expect(day.resetsAt!.getTime()).toBeGreaterThan(day.start.getTime());
    const month = periodWindow("month", new Date("2026-03-15T12:00:00Z"));
    expect(month.start.getDate()).toBe(1);
    // `total` has no reset at all, which is a different thing from a zero start.
    expect(periodWindow("total", new Date()).start.getTime()).toBe(0);
    expect(periodWindow("total", new Date()).resetsAt).toBeNull();
  });

  test("only `block` refuses; `warn` lets the request through", () => {
    const limit = 1;
    const status = { spentUsd: 2, limitUsd: limit, exceeded: true, period: "month" as const, action: "warn" as const, resetAt: null, scope: "key" as const };
    expect(isBlocking(status)).toBe(false);
    expect(isBlocking({ ...status, action: "block" })).toBe(true);
    // Not exceeding it is not blocking either, whatever the action says.
    expect(isBlocking({ ...status, exceeded: false, action: "block" })).toBe(false);
    // The message has to be readable at both extremes: a tiny cap and a large one.
    const small = budgetMessage({ ...status, spentUsd: 0.0002376, limitUsd: 0.0000001 });
    expect(small).toContain("$0.0002");
    expect(small).toContain("$0.00000010");
  });
});

describe("model aliases", () => {
  test("a chain is refused, because following it needs a rule nobody wrote", () => {
    const error = validateAliases([{ alias: "a", target: "b", enabled: true }, { alias: "b", target: "m", enabled: true }], ["m"]);
    expect(error).toContain("another alias");
  });

  test("shadowing a real model id is refused, because it is ambiguous", () => {
    expect(validateAliases([{ alias: "gpt-4o", target: "m", enabled: true }], ["gpt-4o"])).toContain("real model id");
  });

  test("an unknown target is allowed - the price catalog lags", () => {
    expect(validateAliases([{ alias: "fast", target: "not-in-catalog", enabled: true }], ["m"])).toBeNull();
  });

  test("a malformed stored list yields no aliases instead of throwing", () => {
    // A configuration typo must not take every request down with it.
    expect(parseAliases("not json")).toEqual([]);
    expect(parseAliases([{ alias: "", target: "x" }])).toEqual([]);
    // First wins, so a duplicate cannot silently shadow an earlier entry.
    expect(parseAliases([{ alias: "a", target: "one" }, { alias: "A", target: "two" }])).toHaveLength(1);
  });
});

describe("per-key rate limits", () => {
  test("the window rolls and a changed limit resets the count", () => {
    resetRateLimit("test-key");
    const limit = { requests: 2, window: "1m" as const };
    expect(enforceRateLimit("test-key", limit).allowed).toBe(true);
    expect(enforceRateLimit("test-key", limit).allowed).toBe(true);
    const refused = enforceRateLimit("test-key", limit);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    // Raising the limit must not inherit "already used up": an operator who widens a cap
    // expects it to take effect, not to wait out the old window.
    expect(enforceRateLimit("test-key", { requests: 5, window: "1m" }).allowed).toBe(true);
    resetRateLimit("test-key");
  });
});

describe("tenant scoping", () => {
  test("no tenant means NO filter, which is what keeps an existing install unchanged", () => {
    expect(tenantScope({ userId: "u1", tenantId: null })).toEqual({});
    expect(tenantScope({ userId: "u1" })).toEqual({});
  });

  test("a tenant sees its own pool plus the shared one, and nothing else", () => {
    expect(tenantScope({ userId: "u1", tenantId: "t1" })).toEqual({ OR: [{ tenantId: "t1" }, { tenantId: null }] });
  });
});
