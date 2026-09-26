import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { getProviderUsage, getQuotas } from "../services/quota.js";

export const quotaRoutes = new Hono();

quotaRoutes.use("*", authMiddleware);

/**
 * Per-account provider quota, plus per-provider usage.
 *
 * Always 200 with a per-account `status`, even when every upstream call failed:
 * the page's job is to explain what each subscription has left, and a provider
 * that cannot be read is a state to display, not an error to propagate.
 *
 * `accounts` and `usage` answer different questions and are deliberately
 * separate. `accounts` = what the *provider* says is left (only three providers
 * expose that). `usage` = what this gateway served, which is the only truthful
 * reading for a per-token provider and for OpenCode Zen, whose credit balance
 * has no API. They are keyed differently too — quota is per account, usage is
 * per provider — so merging them into one list would misrepresent both.
 */
quotaRoutes.get("/", requirePermission("quota.view"), async (c) => {
  const userId = c.get("userId") as string;
  const accounts = await getQuotas(userId);
  // Seeded with the configured providers so an account that has never been used
  // still appears, at zero, instead of silently vanishing from the table.
  const usage = await getProviderUsage([...new Set(accounts.map((a) => a.provider))]);
  return c.json({ success: true, data: { accounts, usage } });
});
