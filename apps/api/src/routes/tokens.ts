import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { getAnalytics, getRequestsPage, isRange, type Range } from "../services/analytics.js";

export const tokenRoutes = new Hono();

tokenRoutes.use("*", authMiddleware);

function parseRange(raw: string | undefined): Range {
  return isRange(raw) ? raw : "days";
}

// GET /tokens/analytics?range=hours|days|months|total[&include=users]
// Powers the dashboard cards, graphs and breakdown tables from one payload.
tokenRoutes.get("/analytics", async (c) => {
  const userId = c.get("userId") as string;
  const role = c.get("role") as string | undefined;
  const range = parseRange(c.req.query("range"));
  const wantsUsers = c.req.query("include") === "users";
  const isAdmin = role === "admin";

  // The per-user breakdown is cross-user data: absence for non-admins, and an
  // explicit request for it is refused rather than silently ignored.
  if (wantsUsers && !isAdmin) {
    return c.json(
      { success: false, error: { code: "FORBIDDEN", message: "Admin role required" } },
      403,
    );
  }

  const data = await getAnalytics({
    userId,
    range,
    includeUsers: wantsUsers && isAdmin,
  });

  return c.json({ success: true, data });
});

// GET /tokens/requests?range=hours|days|months|total&page=1&pageSize=20
tokenRoutes.get("/requests", async (c) => {
  const userId = c.get("userId") as string;
  const range = parseRange(c.req.query("range"));
  const page = Math.max(1, Number(c.req.query("page")) || 1);
  const pageSize = Math.min(Math.max(1, Number(c.req.query("pageSize")) || 20), 200);

  const data = await getRequestsPage({ userId, range, page, pageSize });

  return c.json({ success: true, data });
});
