import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import {
  WEBHOOK_EVENTS,
  dispatchEvent,
  isWebhookEvent,
  webhookStats,
} from "../services/webhooks.js";

/**
 * Webhook destinations.
 *
 * Gated on `settings.manage`: a webhook receives error text, key prefixes and
 * account ids, which is operator-level information about the gateway rather than
 * a personal preference.
 */
export const webhookRoutes = new Hono();

webhookRoutes.use("*", authMiddleware);

/** The catalogue, so the UI's checkboxes cannot drift from what can be sent. */
webhookRoutes.get("/events", requirePermission("settings.manage"), (c) =>
  c.json({
    success: true,
    data: Object.entries(WEBHOOK_EVENTS).map(([type, description]) => ({ type, description })),
  }),
);

webhookRoutes.get("/", requirePermission("settings.manage"), async (c) => {
  const rows = await prisma.webhook.findMany({
    where: { userId: c.get("userId") },
    orderBy: { createdAt: "asc" },
  });
  return c.json({
    success: true,
    data: rows.map(({ secret, ...rest }) => ({
      ...rest,
      // Whether a secret is set is useful; the secret itself is not. A signing key
      // you can read back from a list endpoint is not a signing key.
      hasSecret: Boolean(secret),
    })),
    stats: webhookStats(),
  });
});

const webhookSchema = z.object({
  name: z.string().min(1).max(100),
  url: z.string().url().max(2000),
  secret: z.string().max(200).nullable().optional(),
  events: z.array(z.string()).optional(),
  active: z.boolean().optional(),
});

webhookRoutes.post("/", requirePermission("settings.manage"), async (c) => {
  const parsed = webhookSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message ?? "Invalid webhook");

  const urlError = validateUrl(parsed.data.url);
  if (urlError) return invalid(c, urlError);

  const events = (parsed.data.events ?? []).filter(isWebhookEvent);
  if ((parsed.data.events ?? []).length > 0 && events.length !== parsed.data.events!.length) {
    return invalid(c, "One or more event types are not recognised.");
  }

  const row = await prisma.webhook.create({
    data: {
      userId: c.get("userId"),
      name: parsed.data.name,
      url: parsed.data.url,
      secret: parsed.data.secret ?? null,
      events,
      active: parsed.data.active ?? true,
    },
  });
  const { secret, ...rest } = row;
  return c.json({ success: true, data: { ...rest, hasSecret: Boolean(secret) } });
});

webhookRoutes.patch("/:id", requirePermission("settings.manage"), async (c) => {
  const id = c.req.param("id");
  const userId = c.get("userId");
  // Scoped by owner: the id alone must not let one user edit another's endpoint.
  const existing = await prisma.webhook.findFirst({ where: { id, userId } });
  if (!existing) return notFound(c);

  const parsed = webhookSchema.partial().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message ?? "Invalid webhook");

  if (parsed.data.url) {
    const urlError = validateUrl(parsed.data.url);
    if (urlError) return invalid(c, urlError);
  }

  const events = parsed.data.events?.filter(isWebhookEvent);
  const row = await prisma.webhook.update({
    where: { id },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
      ...(parsed.data.secret !== undefined ? { secret: parsed.data.secret } : {}),
      ...(events !== undefined ? { events } : {}),
      ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
      // An endpoint that was just edited deserves a clean slate: leaving a stale
      // failure streak would show a fixed URL as broken.
      ...(parsed.data.url !== undefined ? { failureCount: 0, lastError: null } : {}),
    },
  });
  const { secret, ...rest } = row;
  return c.json({ success: true, data: { ...rest, hasSecret: Boolean(secret) } });
});

webhookRoutes.delete("/:id", requirePermission("settings.manage"), async (c) => {
  const id = c.req.param("id");
  const userId = c.get("userId");
  const existing = await prisma.webhook.findFirst({ where: { id, userId } });
  if (!existing) return notFound(c);
  await prisma.webhook.delete({ where: { id } });
  return c.json({ success: true });
});

/**
 * Send a test event.
 *
 * Deliberately goes through the REAL dispatch path, so a test that passes proves
 * the delivery machinery works rather than that a bespoke fetch in this route
 * works. It reports the outcome synchronously, because "did my endpoint receive
 * anything" is the entire question a test button answers.
 */
webhookRoutes.post("/:id/test", requirePermission("settings.manage"), async (c) => {
  const id = c.req.param("id");
  const userId = c.get("userId");
  const existing = await prisma.webhook.findFirst({ where: { id, userId } });
  if (!existing) return notFound(c);

  await dispatchEvent({
    type: "request.failed",
    userId,
    /*
     * A unique dedupe key per test: the throttle exists to collapse real storms,
     * and a person clicking Test twice must get two deliveries or the button
     * appears broken.
     */
    dedupeKey: `test:${id}:${Date.now()}`,
    payload: {
      test: true,
      message: "Test delivery from Waypoint. If you can read this, the endpoint works.",
      webhookId: id,
    },
  });

  const after = await prisma.webhook.findUnique({
    where: { id },
    select: { lastStatus: true, lastError: true, lastDeliveryAt: true, failureCount: true },
  });
  return c.json({ success: true, data: after });
});

function validateUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "URL must start with http:// or https://";
    }
    return null;
  } catch {
    return "URL must be a valid absolute URL";
  }
}

function invalid(c: any, message: string) {
  return c.json({ success: false, error: { code: "INVALID_WEBHOOK", message } }, 400);
}

function notFound(c: any) {
  return c.json({ success: false, error: { code: "NOT_FOUND", message: "Webhook not found" } }, 404);
}
