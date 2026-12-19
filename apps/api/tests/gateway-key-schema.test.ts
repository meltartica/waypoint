/**
 * The gateway-key create schema, as a pure function of the request body.
 *
 * The regression it pins: the dashboard sends `null` for every switched-off section, and
 * a schema that accepted only `undefined` answered 400 to "create a key with no spend cap"
 * - the most ordinary way to create one. `null` and `undefined` must stay equivalent, and
 * a real cap must still be validated.
 *
 * No database, no Hono context: the schema is the whole subject.
 */
import { describe, expect, test } from "bun:test";
import { createGatewayKeySchema, describeIssues } from "../src/routes/gateway-key-schema.js";

/** What the dashboard posts when every optional section is switched off. */
const dashboardPayload = {
  name: "ci agent",
  active: true,
  allowedModels: "all",
  maxSessions: 0,
  rateLimits: null,
  schedule: null,
  noLog: false,
  autoResolve: false,
  configManage: false,
  allowedConnections: "all",
  budget: null,
  expiresAt: null,
};

describe("the gateway key create schema", () => {
  test("the dashboard's 'no cap, no expiry' payload is accepted", () => {
    const parsed = createGatewayKeySchema.safeParse(dashboardPayload);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.budget).toBeNull();
      expect(parsed.data.allowedModels).toBe("all");
    }
  });

  test("an omitted cap is the same as a null one", () => {
    const { budget: _budget, ...withoutBudget } = dashboardPayload;
    const parsed = createGatewayKeySchema.safeParse(withoutBudget);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.budget).toBeUndefined();
  });

  test("a real cap is still validated", () => {
    expect(
      createGatewayKeySchema.safeParse({
        ...dashboardPayload,
        budget: { limitUsd: 5, period: "month", action: "block" },
      }).success,
    ).toBe(true);
    // A limit of 0 has two meanings ("spend nothing" and "unlimited"), so it is refused
    // rather than read one way.
    expect(
      createGatewayKeySchema.safeParse({ ...dashboardPayload, budget: { limitUsd: 0 } }).success,
    ).toBe(false);
  });

  test("a missing name is refused and the message names the field", () => {
    const parsed = createGatewayKeySchema.safeParse({ ...dashboardPayload, name: "" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(describeIssues(parsed.error)).toContain("name");
  });

  test("model access accepts legacy lists and the deny object, normalising blanks", () => {
    const legacy = createGatewayKeySchema.safeParse({ ...dashboardPayload, allowedModels: [" a ", "a", "b"] });
    expect(legacy.success).toBe(true);
    if (legacy.success) expect(legacy.data.allowedModels).toEqual(["a", "b"]);

    const deny = createGatewayKeySchema.safeParse({
      ...dashboardPayload,
      allowedModels: { mode: "deny", models: [" gpt-4 ", "gpt-4"] },
    });
    expect(deny.success).toBe(true);
    if (deny.success) expect(deny.data.allowedModels).toEqual({ mode: "deny", models: ["gpt-4"] });

    const emptyDeny = createGatewayKeySchema.safeParse({
      ...dashboardPayload,
      allowedModels: { mode: "deny", models: [] },
    });
    expect(emptyDeny.success).toBe(true);
    if (emptyDeny.success) expect(emptyDeny.data.allowedModels).toBe("all");

    expect(
      createGatewayKeySchema.safeParse({
        ...dashboardPayload,
        allowedModels: { mode: "deny", models: [""] },
      }).success,
    ).toBe(false);
    expect(
      createGatewayKeySchema.safeParse({ ...dashboardPayload, allowedModels: { models: ["gpt-4"] } }).success,
    ).toBe(false);
  });
});
