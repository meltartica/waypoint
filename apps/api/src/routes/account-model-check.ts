/**
 * `POST /accounts/:id/check-models`: ask the provider which models this account can really serve.
 *
 * Its own router so `accounts.ts` (allowlisted at 487 lines) does not grow for one endpoint, and so the
 * description lives beside the service that owns the behaviour rather than in the CRUD file.
 *
 * Bounded per call because every probe is a real upstream request (`limit`, max 24), and resumable by
 * calling again: the client reports how many models are left. A model the account refuses stops being
 * routed to it - that is the point, since the catalogue keeps listing it.
 */
import { Hono } from "hono";
import { requirePermission } from "../middleware/roles.js";
import { checkAccountModels } from "../services/account-model-check.js";

export const accountModelCheckRoutes = new Hono();

accountModelCheckRoutes.post("/:id/check-models", requirePermission("accounts.manage"), async (c) => {
  const body = await c.req.json().catch(() => ({}) as { limit?: number });
  try {
    const result = await checkAccountModels(c.req.param("id") as string, Number(body?.limit) || undefined);
    return c.json({ success: true, data: result });
  } catch (err: any) {
    if (/not found/i.test(String(err?.message ?? ""))) {
      return c.json({ success: false, error: { code: "NOT_FOUND", message: "Account not found" } }, 404);
    }
    return c.json({ success: false, error: { code: "CHECK_FAILED", message: String(err?.message ?? err) } }, 500);
  }
});
