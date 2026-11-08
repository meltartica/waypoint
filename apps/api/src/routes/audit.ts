import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { auditStats } from "../services/audit.js";

/**
 * The audit trail, read-only.
 *
 * There is no write or delete route, and that is the design: a log an operator can
 * edit through the API is not evidence. The only way to remove a row is with
 * database access.
 */
export const auditRoutes = new Hono();

auditRoutes.use("*", authMiddleware);

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: z.string().optional(),
  targetType: z.string().optional(),
  actorId: z.string().optional(),
  action: z.string().optional(),
});

auditRoutes.get("/", requirePermission("settings.manage"), async (c) => {
  const parsed = querySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "INVALID_QUERY", message: "Invalid query" } }, 400);
  }
  const { limit, cursor, targetType, actorId, action } = parsed.data;

  const rows = await prisma.auditLog.findMany({
    where: {
      ...(targetType ? { targetType } : {}),
      ...(actorId ? { actorId } : {}),
      ...(action ? { action } : {}),
    },
    // Keyset pagination on `at` rather than an offset: the log only ever grows at
    // the head, so an offset would shift under the reader between pages.
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take: limit + 1,
  });

  const page = rows.slice(0, limit);
  return c.json({
    success: true,
    data: page,
    nextCursor: rows.length > limit ? page[page.length - 1]?.id ?? null : null,
    stats: auditStats(),
  });
});

/** The distinct target types and actions present, so the UI's filters are real. */
auditRoutes.get("/facets", requirePermission("settings.manage"), async (c) => {
  const [targets, actors] = await Promise.all([
    prisma.auditLog.groupBy({ by: ["targetType"], _count: { _all: true } }),
    prisma.auditLog.groupBy({ by: ["actorEmail"], _count: { _all: true } }),
  ]);
  return c.json({
    success: true,
    data: {
      targetTypes: targets.map((t) => ({ value: t.targetType, count: t._count._all })),
      actors: actors
        .filter((a) => a.actorEmail)
        .map((a) => ({ value: a.actorEmail as string, count: a._count._all })),
    },
  });
});
