import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { auditFrom } from "../services/audit.js";
import { cacheOverview, purgeCache, sweepCache } from "../services/prompt-cache.js";

/**
 * The prompt cache, for the dashboard.
 *
 * Read is open to anyone who can see usage - what the gateway saved is usage
 * information. Purging is `settings.manage`: it discards an instance-wide optimisation,
 * and the next requests will pay full price until it refills.
 */
export const cacheRoutes = new Hono();

cacheRoutes.use("*", authMiddleware);

cacheRoutes.get("/", requirePermission("usage.view"), async (c) => {
  return c.json({ success: true, data: await cacheOverview() });
});

cacheRoutes.delete("/", requirePermission("settings.manage"), async (c) => {
  const removed = await purgeCache();
  /*
   * Recorded: clearing the cache is a deliberate cost decision, and "why did spend jump
   * on Tuesday" should have an answer in the trail.
   */
  await auditFrom(c, {
    targetType: "routing",
    targetLabel: "Prompt cache",
    action: "purge",
    changes: { entries: { from: removed, to: 0 } },
  });
  return c.json({ success: true, data: { removed } });
});

/** Drop only what has expired, which is what the scheduler does on a timer. */
cacheRoutes.post("/sweep", requirePermission("settings.manage"), async (c) => {
  const removed = await sweepCache();
  return c.json({ success: true, data: { removed } });
});
