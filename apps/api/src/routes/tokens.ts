/**
 * Token usage routes: dashboard analytics, outcome stats, request log pages
 * and the daily usage trend for the Models and Provider detail pages. All are
 * gated by `usage.view`; cross-user breakdowns additionally require
 * `usage.viewAll`. The trend aggregates gateway-wide without user fields.
 */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { may } from "../middleware/roles.js";
import { getAnalytics, getRequestsPage, isRange, type Range } from "../services/analytics.js";
import { getOutcomeStats } from "../services/request-outcomes.js";
import { getUsageTrend } from "../services/usage-trend.js";

export const tokenRoutes = new Hono();

tokenRoutes.use("*", authMiddleware);

function parseRange(raw: string | undefined): Range {
  return isRange(raw) ? raw : "days";
}

// GET /tokens/analytics?range=hours|days|months|total[&include=users]
// Powers the dashboard cards, graphs and breakdown tables from one payload.
tokenRoutes.get("/analytics", requirePermission("usage.view"), async (c) => {
  const userId = c.get("userId") as string;
  const range = parseRange(c.req.query("range"));
  const wantsUsers = c.req.query("include") === "users";
  // Cross-user data is a *permission*, not a role name: a custom role can be
  // granted it without also gaining the ability to manage access.
  const canSeeAllUsers = may(c, "usage.viewAll");

  // Absent for everyone without it, and an explicit request is refused rather
  // than silently ignored, so a caller is never left thinking it got the data.
  if (wantsUsers && !canSeeAllUsers) {
    return c.json(
      { success: false, error: { code: "FORBIDDEN", message: "Missing permission: usage.viewAll" } },
      403,
    );
  }

  const data = await getAnalytics({
    userId,
    range,
    includeUsers: wantsUsers && canSeeAllUsers,
  });

  return c.json({ success: true, data });
});

// GET /tokens/outcomes?range=hours|days|months|total
// Request outcomes by HTTP status for the console Errors page.
tokenRoutes.get("/outcomes", requirePermission("usage.view"), async (c) => {
  const userId = may(c, "usage.viewAll") ? null : (c.get("userId") as string);
  const range = parseRange(c.req.query("range"));
  const data = await getOutcomeStats({ userId, range });
  return c.json({ success: true, data });
});

// GET /tokens/trend?provider=&model=
// Daily token usage for the Models and Provider detail pages.
tokenRoutes.get("/trend", requirePermission("usage.view"), async (c) => {
  const clean = (value: string | undefined) => {
    const text = value?.trim();
    return text && text.length <= 200 ? text : undefined;
  };
  const data = await getUsageTrend({
    provider: clean(c.req.query("provider")),
    model: clean(c.req.query("model")),
  });
  return c.json({ success: true, data });
});

// GET /tokens/requests?range=hours|days|months|total&page=1&pageSize=20
tokenRoutes.get("/requests", requirePermission("usage.view"), async (c) => {
  const userId = c.get("userId") as string;
  const range = parseRange(c.req.query("range"));
  const page = Math.max(1, Number(c.req.query("page")) || 1);
  const pageSize = Math.min(Math.max(1, Number(c.req.query("pageSize")) || 20), 200);

  const data = await getRequestsPage({ userId, range, page, pageSize });

  return c.json({ success: true, data });
});
