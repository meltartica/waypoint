/**
 * The bodies `/v1/gateway-keys` accepts, as pure functions of the request.
 *
 * Extracted from `routes/gateway-keys.ts` so the dashboard's payload can be tested without
 * a database: validation is the only failure mode of that route that is not a query.
 *
 * **Nullable is the point.** The dashboard sends `null` for every switched-off section
 * (`budget`, `rateLimits`, `schedule`, `expiresAt`). A schema that accepts only `undefined`
 * rejects the ordinary "create a key with no cap" request with a 400 naming no field the
 * operator can see, which is exactly what happened.
 */
import { z } from "zod";

/**
 * A spend cap as this surface accepts it.
 *
 * `period` and `action` have defaults so a caller that only knows the number gets
 * the conservative reading (block, per calendar month) rather than an unbounded
 * one. `limitUsd` is required and must be positive: a limit of 0 has two plausible
 * meanings and is therefore rejected by `parseBudget` on the way back out.
 */
export const budgetSchema = z.object({
  limitUsd: z.number().positive().max(1_000_000),
  period: z.enum(["day", "month", "total"]).default("month"),
  action: z.enum(["warn", "block"]).default("block"),
});

/** Model access for a key: `"all"`, a legacy whitelist array, or a deny object. */
export const allowedModelsSchema = z
  .union([
    z.literal("all"),
    z.array(z.string().trim().min(1)).max(500),
    z.object({
      mode: z.literal("deny"),
      models: z.array(z.string().trim().min(1)).max(500),
    }),
  ])
  .transform((value) => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const models = [...new Set(value)];
      return models.length > 0 ? models : "all";
    }
    const models = [...new Set(value.models)];
    return models.length > 0 ? { mode: "deny" as const, models } : "all";
  })
  .default("all");

/** `POST /v1/gateway-keys`. */
export const createGatewayKeySchema = z.object({
  name: z.string().min(1).max(100),
  active: z.boolean().default(true),
  allowedModels: allowedModelsSchema,
  maxSessions: z.number().int().min(0).default(0),
  rateLimits: z.object({
    requests: z.number().int().min(1),
    window: z.string(), // "1s", "1m", "1h", "1d"
  }).nullable().optional(),
  schedule: z.object({
    enabled: z.boolean(),
    hours: z.tuple([z.number().int().min(0).max(23), z.number().int().min(0).max(23)]),
    days: z.array(z.number().int().min(0).max(6)),
  }).nullable().optional(),
  noLog: z.boolean().default(false),
  /// Let requests through this key use MCP tools without sending `mcp: true`.
  mcpDefault: z.boolean().default(false),
  autoResolve: z.boolean().default(false),
  configManage: z.boolean().default(false),
  allowedConnections: z.union([z.literal("all"), z.array(z.string())]).default("all"),
  /**
   * Spend cap for calls made with this key. Absent or `null` means no cap at all:
   * the dashboard sends `null` when the cap is switched off, and rejecting that made
   * "create a key with no cap" a 400.
   */
  budget: budgetSchema.nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

/**
 * One line per rejected field, because `ZodError.message` is a multi-line JSON dump and
 * the dashboard shows this string in a toast.
 */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
    .join("; ");
}
