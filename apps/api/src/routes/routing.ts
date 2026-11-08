import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { auditFrom, diff } from "../services/audit.js";
import {
  ROUTING_STRATEGIES,
  getRoutingSettings,
  setRoutingSettings,
  type RoutingStrategy,
} from "../services/routing.js";

/**
 * Instance routing settings.
 *
 * Read is open to anyone who can see usage, so the page can EXPLAIN where requests
 * are being sent to a person who cannot change it. Writing needs
 * `settings.manage`: the strategy decides which provider every caller's traffic
 * lands on, and which provider pays for it.
 *
 * Mounted at `/system` alongside the instance budget, because both are
 * deployment-wide decisions rather than anyone's personal preference.
 */
export const routingRoutes = new Hono();

routingRoutes.use("*", authMiddleware);

routingRoutes.get("/routing", requirePermission("usage.view"), async (c) => {
  const settings = await getRoutingSettings();
  return c.json({
    success: true,
    data: {
      ...settings,
      strategies: ROUTING_STRATEGIES,
      /**
       * Per-account priorities, so the page can show what `priority` will actually
       * do without a second request to the accounts list. `Account.priority` is the
       * only input the priority strategy has.
       */
      accounts: await prisma.account.findMany({
        where: { active: true },
        select: { id: true, provider: true, nickname: true, priority: true },
        orderBy: [{ priority: "asc" }, { provider: "asc" }],
      }),
    },
  });
});

routingRoutes.put("/routing", requirePermission("settings.manage"), async (c) => {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: { code: "INVALID_ROUTING", message: parsed.error.issues[0]?.message ?? "Invalid routing settings" },
      },
      400,
    );
  }
  const before = await getRoutingSettings();
  const after = await setRoutingSettings(parsed.data);
  /*
   * Diffed against the settings as they were, not against the request body: the
   * body may omit a field the parser then defaults, and the trail should say what
   * the gateway's behaviour changed FROM.
   */
  await auditFrom(c, {
    targetType: "routing",
    targetLabel: "Instance routing",
    action: "update",
    changes: diff(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>),
  });
  return c.json({ success: true, data: after });
});

const schema = z.object({
  strategy: z.enum(["round_robin", "priority", "cost_optimized", "latency_optimized"] as const),
  /*
   * Bounded, and 0 is allowed and meaningful: it means "one attempt per account,
   * no retrying that account", which is the right setting when a provider is
   * failing fast and the pool has somewhere else to go. What it does NOT do is
   * limit how many providers are tried - that is the pool.
   */
  maxRetries: z.number().int().min(0).max(5),
});

/** Re-exported for the type in `routing.ts` to stay the single source of truth. */
export type { RoutingStrategy };
