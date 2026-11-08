import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { may } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import {
  invalidateProviderConfig,
  normaliseHeaders,
} from "../services/provider-config.js";
import { auditFrom, diff } from "../services/audit.js";

/**
 * `ProviderConfig` CRUD - per-caller endpoint and header overrides per provider.
 *
 * The model, the type and the dashboard switch existed with nothing behind them.
 * What it is for: pointing one provider at a different host (a proxy, a regional
 * endpoint, a self-hosted OpenAI-compatible gateway) and adding headers the
 * upstream needs (a tenant id, a routing hint), **for this caller only**.
 *
 * ## Why this router is built twice
 *
 * The dashboard reaches it with a JWT through `authMiddleware`; a gateway key
 * reaches it through `requireConfigCaller`, which additionally demands the key's
 * `configManage` flag. One set of handlers is mounted under two guards rather than
 * written twice, so the two surfaces cannot drift apart - the failure mode that
 * produced a JWT-only `/v1/chat/completions` in the first place.
 *
 * Both guards set `permissions`, so the permission check below is the same on
 * either path: the flag decides *whether a key may ask*, the permission decides
 * *whether its owner may*.
 */
export function providerConfigRoutes(guard: MiddlewareHandler) {
  const routes = new Hono();

  routes.use("*", guard);

  /**
   * List every override this caller has.
   *
   * Returns the provider ids explicitly, so the UI can mark which providers are
   * overridden without a request per provider.
   */
  routes.get("/", async (c) => {
    if (!may(c, "providers.manage")) return forbidden(c);
    const rows = await prisma.providerConfig.findMany({
      where: { userId: c.get("userId") },
      orderBy: { provider: "asc" },
    });
    return c.json({
      success: true,
      data: rows.map((row) => ({
        provider: row.provider,
        endpoint: row.endpoint,
        customHeaders: normaliseHeaders(row.customHeaders),
        active: row.active,
        createdAt: row.createdAt.toISOString(),
      })),
    });
  });

  routes.get("/:provider", async (c) => {
    if (!may(c, "providers.manage")) return forbidden(c);
    const row = await prisma.providerConfig.findUnique({
      where: { userId_provider: { userId: c.get("userId"), provider: c.req.param("provider") } },
    });
    return c.json({
      success: true,
      data: row
        ? {
            provider: row.provider,
            endpoint: row.endpoint,
            customHeaders: normaliseHeaders(row.customHeaders),
            active: row.active,
          }
        : null,
    });
  });

  /**
   * Upsert. `endpoint: null` clears the override, which is a different thing from
   * omitting the field: an omitted field leaves the stored value alone, so a form
   * that only edits headers cannot silently wipe the endpoint.
   */
  routes.put("/:provider", async (c) => {
    if (!may(c, "providers.manage")) return forbidden(c);
    const provider = c.req.param("provider");
    const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { success: false, error: { code: "INVALID_BODY", message: parsed.error.issues[0]?.message ?? "Invalid body" } },
        400,
      );
    }
    const userId = c.get("userId");
    const { endpoint, customHeaders, active } = parsed.data;

    // `endpoint` must be an absolute http(s) URL: a typo here sends every request
    // for the provider somewhere unintended, and a relative value would be
    // resolved by the HTTP client against nothing useful.
    if (endpoint !== undefined && endpoint !== null) {
      let ok = false;
      try {
        const url = new URL(endpoint);
        ok = url.protocol === "http:" || url.protocol === "https:";
      } catch {
        ok = false;
      }
      if (!ok) {
        return c.json(
          { success: false, error: { code: "INVALID_ENDPOINT", message: "Endpoint must be an absolute http or https URL." } },
          400,
        );
      }
    }

    const data = {
      ...(endpoint !== undefined ? { endpoint: endpoint ?? null } : {}),
      ...(customHeaders !== undefined ? { customHeaders: customHeaders ?? undefined } : {}),
      ...(active !== undefined ? { active } : {}),
    };

    // Read first, so the entry can say what the endpoint was rather than only what
    // it became.
    const existing = await prisma.providerConfig.findUnique({
      where: { userId_provider: { userId, provider } },
    });

    const row = await prisma.providerConfig.upsert({
      where: { userId_provider: { userId, provider } },
      create: { userId, provider, endpoint: endpoint ?? null, customHeaders: customHeaders ?? undefined, active: active ?? true },
      update: data,
    });
    // Explicit, so the caller's next request uses the value it just saved rather
    // than waiting out the cache TTL.
    invalidateProviderConfig(userId);

    /*
     * Repointing a provider sends every request for it to a different host, which
     * is why the OLD endpoint is recorded as well: "where did it used to go" is the
     * first question after something starts failing.
     */
    const previous = existing?.endpoint ?? null;
    await auditFrom(c, {
      targetType: "provider_config",
      targetId: row.provider,
      targetLabel: `${row.provider} override`,
      action: existing ? "update" : "create",
      changes: diff(
        { endpoint: previous, customHeaders: existing ? normaliseHeaders(existing.customHeaders) : null, active: existing?.active ?? null },
        {
          endpoint: row.endpoint,
          customHeaders: normaliseHeaders(row.customHeaders),
          active: row.active,
        },
      ),
    });

    return c.json({
      success: true,
      data: {
        provider: row.provider,
        endpoint: row.endpoint,
        customHeaders: normaliseHeaders(row.customHeaders),
        active: row.active,
      },
    });
  });

  routes.delete("/:provider", async (c) => {
    if (!may(c, "providers.manage")) return forbidden(c);
    const userId = c.get("userId");
    const provider = c.req.param("provider");
    const existing = await prisma.providerConfig.findUnique({
      where: { userId_provider: { userId, provider } },
    });
    await prisma.providerConfig.deleteMany({ where: { userId, provider } });
    invalidateProviderConfig(userId);
    await auditFrom(c, {
      targetType: "provider_config",
      targetId: provider,
      targetLabel: `${provider} override`,
      action: "delete",
      changes: diff(
        {
          endpoint: existing?.endpoint ?? null,
          customHeaders: existing ? normaliseHeaders(existing.customHeaders) : null,
          active: existing?.active ?? null,
        },
        null,
      ),
    });
    return c.json({ success: true });
  });

  return routes;
}

function forbidden(c: any) {
  return c.json(
    { success: false, error: { code: "FORBIDDEN", message: "You do not have permission to manage provider configuration." } },
    403,
  );
}

const bodySchema = z.object({
  /** `null` clears it; omitting the key leaves the stored value untouched. */
  endpoint: z.string().max(2000).nullable().optional(),
  /** `null` clears it. Values must be strings - see `normaliseHeaders`. */
  customHeaders: z.record(z.string(), z.string()).nullable().optional(),
  active: z.boolean().optional(),
});
