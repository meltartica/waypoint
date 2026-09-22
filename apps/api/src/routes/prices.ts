import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { syncPrices } from "../services/pricing.js";

export const pricesRoutes = new Hono();

pricesRoutes.use("*", authMiddleware);

// POST /prices/sync — refresh the model_prices snapshot from models.dev.
// Admin only: it rewrites shared pricing state that every user's cost depends on.
pricesRoutes.post("/sync", async (c) => {
  if (c.get("role") !== "admin") {
    return c.json(
      { success: false, error: { code: "FORBIDDEN", message: "Admin role required" } },
      403,
    );
  }

  try {
    const report = await syncPrices();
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
