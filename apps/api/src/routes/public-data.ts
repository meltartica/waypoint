/**
 * Public data routes (proxied as /api/data, /api/data/:company and
 * /api/data/:company/:model): aggregate gateway analytics and company/model
 * pages with no authentication and no user-identifying fields.
 */
import { Hono } from "hono";
import { getCompanyData, getGatewayData, getModelData } from "../services/public-data.js";

export const publicDataRoutes = new Hono();

publicDataRoutes.get("/data", async (c) => c.json(await getGatewayData()));

publicDataRoutes.get("/data/:company", async (c) => {
  const data = await getCompanyData(c.req.param("company"));
  if (!data) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Company not found" } }, 404);
  }
  return c.json(data);
});

publicDataRoutes.get("/data/:company/:model", async (c) => {
  const data = await getModelData(c.req.param("company"), c.req.param("model"));
  if (!data) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Model not found" } }, 404);
  }
  return c.json(data);
});
