import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { syncPrices } from "../services/pricing.js";
import { invalidateModelCatalog } from "../services/model-catalog.js";

export const pricesRoutes = new Hono();

pricesRoutes.use("*", authMiddleware);

// POST /prices/sync — refresh the model_prices snapshot from models.dev.
// Operator and above: it rewrites shared pricing state that every user's cost
// depends on, but it is a routine operational action, not an access change.
pricesRoutes.post("/sync", requirePermission("prices.sync"), async (c) => {
  try {
    const report = await syncPrices();
    // Names, limits and pricing all come from the rows just rewritten, so the
    // cached listing is now stale by definition.
    invalidateModelCatalog();
    return c.json({ success: true, data: report });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "SYNC_FAILED", message: err.message } },
      502,
    );
  }
});

// GET /prices — coverage summary so it is obvious which providers are priced.
pricesRoutes.get("/", async (c) => {
  const [total, byProvider] = await Promise.all([
    prisma.modelPrice.count(),
    prisma.modelPrice.groupBy({ by: ["provider"], _count: { _all: true } }),
  ]);

  return c.json({ success: true, data: { total, byProvider } });
});
