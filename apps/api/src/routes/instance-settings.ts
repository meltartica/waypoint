import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { auditFrom, diff } from "../services/audit.js";
import { SETTINGS, listSettings, resetSetting, updateSettings } from "../services/instance-settings.js";

/**
 * Instance settings, as a dashboard surface.
 *
 * Read access is `usage.view` because every authenticated operator can already see the
 * effects of these values (a session lifetime, a quarantine window) and hiding them would
 * only make the gateway's behaviour harder to explain. Writing needs `settings.manage`.
 *
 * The registry is the contract: the response lists every setting with its bound, its
 * default and whether a database row is overriding it, so the UI has nothing to hardcode
 * and a newly declared setting appears without touching this file.
 */
export const instanceSettingsRoutes = new Hono();

instanceSettingsRoutes.use("*", authMiddleware);

instanceSettingsRoutes.get("/", requirePermission("usage.view"), async (c) => {
  return c.json({
    success: true,
    data: {
      settings: listSettings().map((entry) => ({
        key: entry.key,
        value: entry.value,
        source: entry.source,
        type: entry.definition.type,
        label: entry.definition.label,
        group: entry.definition.group,
        description: entry.definition.description,
        unit: entry.definition.unit ?? null,
        min: entry.definition.min ?? null,
        max: entry.definition.max ?? null,
        /* For a `choice`: the values the dashboard offers, so it renders no list of its own. */
        options: entry.definition.options ?? null,
        default:
          typeof entry.definition.default === "function" ? null : entry.definition.default,
      })),
    },
  });
});

instanceSettingsRoutes.patch("/", requirePermission("settings.manage"), async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Object.keys(body).length === 0) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Send an object of setting keys to values." } },
      400,
    );
  }

  const before = Object.fromEntries(listSettings().map((entry) => [entry.key, entry.value]));
  const result = await updateSettings(body);
  if (!result.ok) {
    /*
     * The per-field messages are returned rather than a single "invalid settings": the
     * point of a settings form is to say WHICH field is wrong and how.
     */
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Some settings were rejected.", fields: result.errors } },
      400,
    );
  }

  await auditFrom(c, {
    targetType: "settings",
    targetId: "instance",
    targetLabel: "Instance settings",
    action: "update",
    changes: diff(
      before,
      Object.fromEntries(listSettings().map((entry) => [entry.key, entry.value])),
    ),
  });

  return c.json({ success: true, data: { settings: listSettings().map((entry) => ({ key: entry.key, value: entry.value, source: entry.source })) } });
});

instanceSettingsRoutes.delete("/:key", requirePermission("settings.manage"), async (c) => {
  const key = c.req.param("key") ?? "";
  if (!SETTINGS[key]) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: `There is no setting called "${key}".` } }, 404);
  }

  const previous = listSettings().find((entry) => entry.key === key);
  await resetSetting(key);
  const now = listSettings().find((entry) => entry.key === key);

  await auditFrom(c, {
    targetType: "settings",
    targetId: "instance",
    targetLabel: "Instance settings",
    action: "reset",
    changes: diff({ [key]: previous?.value }, { [key]: now?.value }),
  });

  return c.json({ success: true, data: { key, value: now?.value, source: now?.source } });
});
