import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { may, requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { resetRateLimit } from "../services/gateway-rate-limit.js";
import { auditFrom, diff } from "../services/audit.js";
import {
  budgetOverview,
  getInstanceBudget,
  invalidateBudgetCache,
  parseBudget,
  setInstanceBudget,
  type BudgetStatus,
} from "../services/budgets.js";

/**
 * Spend caps: reading your own, and setting the instance-wide one.
 *
 * Two routers from one file because they answer different questions and need
 * different permissions. The instance cap is a deployment decision (it bounds
 * everyone), so it needs `settings.manage`; your own caps are your own usage.
 */
export const budgetRoutes = new Hono();
export const systemRoutes = new Hono();

budgetRoutes.use("*", authMiddleware);
systemRoutes.use("*", authMiddleware);

/** Presets the UI offers, so the numbers are not invented per surface. */
const PERIODS = ["day", "month", "total"] as const;
const ACTIONS = ["warn", "block"] as const;

const budgetSchema = z
  .object({
    // `null` clears the cap. A limit of 0 is rejected on purpose: see parseBudget.
    limitUsd: z.number().positive().max(1_000_000),
    period: z.enum(PERIODS).default("month"),
    action: z.enum(ACTIONS).default("block"),
  })
  .nullable();

/** A per-user request limit, the same shape a key carries. */
const rateLimitsSchema = z
  .object({
    requests: z.number().int().min(1).max(100_000),
    window: z.string().min(1).max(20),
  })
  .nullable();

const selfLimitsSchema = z.object({
  budget: budgetSchema.optional(),
  rateLimits: rateLimitsSchema.optional(),
});

/**
 * Every cap that applies to the caller, with what has been spent against it.
 *
 * Returned for the dashboard so the numbers come from the same evaluation the
 * request path uses - a page that computed its own totals would eventually
 * disagree with the thing that actually refuses traffic.
 */
budgetRoutes.get("/", requirePermission("usage.view"), async (c) => {
  const userId = c.get("userId");
  const statuses = await budgetOverview({ userId });

  /*
   * Key caps are listed for the caller's OWN keys only. A budget on someone
   * else's key is not their business, and the aggregate above already covers
   * this user.
   *
   * The rows are filtered in JS rather than with a JSON null predicate: on a
   * nullable Json column Prisma needs `DbNull` (not `null`) to mean SQL NULL, and
   * getting that wrong silently returns every key.
   */
  const keys = await prisma.gatewayKey.findMany({
    where: { userId },
    select: { id: true, name: true, keyPrefix: true, budget: true },
    orderBy: { createdAt: "asc" },
  });

  const keyStatuses: BudgetStatus[] = [];
  for (const key of keys) {
    if (!parseBudget(key.budget)) continue;
    const evaluated = await budgetOverview({ userId, gatewayKeyId: key.id });
    keyStatuses.push(...evaluated.filter((s) => s.scope === "key"));
  }

  return c.json({
    success: true,
    data: {
      statuses,
      keys: keyStatuses,
      // Reported so the UI can say what it costs to evaluate rather than
      // implying the number is live to the cent.
      cacheTtlMs: Number(process.env.BUDGET_CACHE_TTL_MS ?? 10_000),
      periods: PERIODS,
      actions: ACTIONS,
    },
  });
});

/**
 * The caller's own limits, so a person can bound themselves without an operator.
 *
 * Both fields are OPTIONAL and "omitted" means "leave it alone", which is
 * different from `null` ("clear it"). A form that only edits one of them must not
 * silently wipe the other.
 */
budgetRoutes.put("/me", requirePermission("usage.view"), async (c) => {
  const parsed = selfLimitsSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);

  const userId = c.get("userId");
  const { budget, rateLimits } = parsed.data;

  // Read first, so the audit entry is a diff rather than a snapshot of what the
  // caller sent.
  const before = await prisma.user.findUnique({
    where: { id: userId },
    select: { budget: true, rateLimits: true },
  });

  if (budget !== undefined) {
    if (budget) {
      await prisma.user.update({ where: { id: userId }, data: { budget } });
    } else {
      // Raw SQL for the clear: on a nullable Json column, Prisma distinguishes
      // `DbNull` from `JsonNull` and neither is what a plain `null` means, so the
      // obvious call silently leaves the cap in force.
      await prisma.$executeRaw`UPDATE users SET budget = NULL WHERE id = ${userId}`;
    }
  }
  if (rateLimits !== undefined) {
    await prisma.$executeRaw`
      UPDATE users SET rate_limits = ${rateLimits ? JSON.stringify(rateLimits) : null}::jsonb WHERE id = ${userId}
    `;
    // The limiter keeps per-window counters in memory; dropping them makes a new
    // limit take effect now rather than after the previous window drains.
    resetRateLimit(`user:${userId}`);
  }

  invalidateBudgetCache();
  const after = await prisma.user.findUnique({
    where: { id: userId },
    select: { budget: true, rateLimits: true },
  });
  // A person bounding themselves is still a change to what the gateway will serve,
  // and the trail should not be only about operators.
  await auditFrom(c, {
    targetType: "budget",
    targetId: userId,
    targetLabel: "Own limits",
    action: "update",
    changes: diff(before, after as unknown as Record<string, unknown>),
  });
  return c.json({ success: true, data: after });
});

/** The instance-wide cap. Read is open to anyone who can see usage. */
systemRoutes.get("/budget", requirePermission("usage.view"), async (c) => {
  const budget = await getInstanceBudget();
  return c.json({ success: true, data: budget });
});

systemRoutes.put("/budget", requirePermission("settings.manage"), async (c) => {
  const parsed = budgetSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message);

  const before = await getInstanceBudget();
  const stored = await setInstanceBudget(parsed.data);
  /*
   * A refused parse is reported as a failure rather than a silent success: the
   * caller asked to cap spending and the promise is that either the cap is in
   * force or they are told it is not.
   */
  if (parsed.data !== null && stored === null) {
    return invalid(c, "Limit must be a positive number of US dollars.");
  }
  // The instance cap bounds every caller, so it is the change most worth recording.
  await auditFrom(c, {
    targetType: "budget",
    targetLabel: "Instance spend cap",
    action: stored ? "update" : "clear",
    changes: diff(
      before as unknown as Record<string, unknown> | null,
      stored as unknown as Record<string, unknown> | null,
    ),
  });
  return c.json({ success: true, data: stored });
});

function invalid(c: any, message?: string) {
  return c.json(
    {
      success: false,
      error: { code: "INVALID_BUDGET", message: message ?? "Invalid budget." },
    },
    400,
  );
}

/**
 * Whether this caller may edit the instance cap, so the UI does not render a
 * control that will fail on submit.
 */
systemRoutes.get("/capabilities", async (c) => {
  return c.json({
    success: true,
    data: {
      canManageSettings: may(c, "settings.manage"),
      canViewUsage: may(c, "usage.view"),
      canViewAllUsage: may(c, "usage.viewAll"),
    },
  });
});
