import { Hono } from "hono";
import { PROVIDER_SPECS } from "@waypoint/adapters";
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
  const usage = (await getProviderUsage([...new Set(accounts.map((a) => a.provider))])).filter(
    // `unknown` is not a provider: it is what `recordRequest` writes when nothing
    // resolved one (an aborted request). A card for it claims the gateway serves it.
    (row) => row.provider && row.provider !== "unknown",
  );
  return c.json({
    success: true,
    data: {
      accounts,
      usage,
      /**
       * The providers whose meter this gateway can read, derived from the specs.
       *
       * Sent rather than hardcoded in the page: the empty state names them, and a
       * hardcoded list goes stale the moment a provider gains or loses a meter,
       * leaving the page telling the operator to add an account of a kind it no
       * longer reads.
       */
      meteredProviders: PROVIDER_SPECS.filter((spec) => spec.quota !== null).map((spec) => spec.id),
    },
  });
});
