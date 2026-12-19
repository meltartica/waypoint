import { Hono } from "hono";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { auditStats } from "../services/audit.js";
import {
  AUDIT_RANGES,
  auditRangeSince,
  presentAuditRow,
  type AuditRange,
} from "../services/audit-description.js";
import { csvRow } from "../services/billing.js";
import { normalizeLegacyAuditRows } from "../services/audit-legacy.js";
import { actorDisplayName } from "../services/user-profile.js";
import { userAvatar } from "../services/user-avatar.js";

/**
 * The audit trail, read-only.
 *
 * There is no write or delete route, and that is the design: a log an operator can
 * edit through the API is not evidence. The only way to remove a row is with
 * database access.
 */
export const auditRoutes = new Hono();

auditRoutes.use("*", authMiddleware);

const rangeSchema = z.enum(AUDIT_RANGES as [AuditRange, ...AuditRange[]]).default("all");

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: z.string().optional(),
  targetType: z.string().optional(),
  actorId: z.string().optional(),
  actorEmail: z.string().optional(),
  via: z.string().optional(),
  action: z.string().optional(),
  q: z.string().trim().max(200).optional(),
  range: rangeSchema,
});

type AuditQuery = z.infer<typeof querySchema>;

function auditWhere(query: AuditQuery): Prisma.AuditLogWhereInput {
  const since = auditRangeSince(query.range);
  const q = query.q?.trim();
  return {
    ...(since ? { at: { gte: since } } : {}),
    ...(query.targetType ? { targetType: query.targetType } : {}),
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.actorEmail ? { actorEmail: query.actorEmail } : {}),
    ...(query.via ? { via: query.via } : {}),
    ...(query.action ? { action: query.action } : {}),
    ...(q
      ? {
          OR: [
            { targetLabel: { contains: q, mode: "insensitive" } },
            { targetType: { contains: q, mode: "insensitive" } },
            { action: { contains: q, mode: "insensitive" } },
            { actorEmail: { contains: q, mode: "insensitive" } },
            { actorId: { contains: q, mode: "insensitive" } },
            { via: { contains: q, mode: "insensitive" } },
            { clientIp: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
  };
}

auditRoutes.get("/", requirePermission("settings.manage"), async (c) => {
  const parsed = querySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "INVALID_QUERY", message: "Invalid query" } }, 400);
  }
  const query = parsed.data;
  const { limit, cursor } = query;
  await normalizeLegacyAuditRows();

  const rows = await prisma.auditLog.findMany({
    where: auditWhere(query),
    // Keyset pagination on `at` rather than an offset: the log only ever grows at
    // the head, so an offset would shift under the reader between pages.
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take: limit + 1,
  });

  const actorIds = [
    ...new Set(rows.map((row) => row.actorId).filter((id): id is string => Boolean(id))),
  ];
  const actors = actorIds.length
    ? await prisma.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, name: true, username: true, email: true, avatar: true },
      })
    : [];
  const actorById = new Map(actors.map((actor) => [actor.id, actor]));
  const page = rows.slice(0, limit).map((row) => {
    const actor = row.actorId ? actorById.get(row.actorId) : undefined;
    return {
      ...presentAuditRow(row),
      actorName: actor ? actorDisplayName(actor) : null,
      actorAvatar: actor ? userAvatar(actor) : null,
    };
  });
  return c.json({
    success: true,
    data: page,
    nextCursor: rows.length > limit ? page[page.length - 1]?.id ?? null : null,
    stats: auditStats(),
  });
});

/** The distinct target types, actions, sources and actors present, so the UI's filters are real. */
auditRoutes.get("/facets", requirePermission("settings.manage"), async (c) => {
  const parsedRange = rangeSchema.safeParse(c.req.query("range"));
  const range = parsedRange.success ? parsedRange.data : "all";
  await normalizeLegacyAuditRows();
  const since = auditRangeSince(range);
  const where: Prisma.AuditLogWhereInput = since ? { at: { gte: since } } : {};
  const [targets, actions, sources, actors] = await Promise.all([
    prisma.auditLog.groupBy({ by: ["targetType"], _count: { _all: true }, where }),
    prisma.auditLog.groupBy({ by: ["action"], _count: { _all: true }, where }),
    prisma.auditLog.groupBy({ by: ["via"], _count: { _all: true }, where }),
    prisma.auditLog.groupBy({ by: ["actorEmail"], _count: { _all: true }, where }),
  ]);
  return c.json({
    success: true,
    data: {
      targetTypes: targets.map((t) => ({ value: t.targetType, count: t._count._all })),
      actions: actions.map((a) => ({ value: a.action, count: a._count._all })),
      sources: sources
        .filter((s) => s.via)
        .map((s) => ({ value: s.via as string, count: s._count._all })),
      actors: actors
        .filter((a) => a.actorEmail)
        .map((a) => ({ value: a.actorEmail as string, count: a._count._all })),
    },
  });
});

const CSV_COLUMNS = [
  "time",
  "actor",
  "action",
  "targetType",
  "targetLabel",
  "targetId",
  "source",
  "clientIp",
  "coarse",
  "changes",
];
const EXPORT_BATCH_SIZE = 1000;

function csvLine(stored: {
  at: Date;
  actorEmail: string | null;
  actorId: string | null;
  action: string;
  targetType: string;
  targetLabel: string | null;
  targetId: string | null;
  via: string | null;
  clientIp: string | null;
  coarse: boolean;
  changes: unknown;
}): string {
  const row = presentAuditRow(stored);
  const record: Record<string, unknown> = {
    time: row.at.toISOString(),
    actor: row.actorEmail ?? row.actorId ?? "",
    action: row.action,
    targetType: row.targetType,
    targetLabel: row.targetLabel ?? "",
    targetId: row.targetId ?? "",
    source: row.via ?? "",
    clientIp: row.clientIp ?? "",
    coarse: row.coarse,
    changes: row.changes ?? null,
  };
  return csvRow(record, CSV_COLUMNS);
}

/** CSV download of the whole filtered trail, streamed in bounded batches. */
auditRoutes.get("/export", requirePermission("settings.manage"), async (c) => {
  const parsed = querySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "INVALID_QUERY", message: "Invalid query" } }, 400);
  }
  await normalizeLegacyAuditRows();
  const where = auditWhere(parsed.data);
  const signal = c.req.raw.signal;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(`${CSV_COLUMNS.join(",")}\n`));
        let cursorId: string | undefined;
        for (;;) {
          if (signal.aborted) break;
          const rows = await prisma.auditLog.findMany({
            where,
            ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
            orderBy: [{ at: "desc" }, { id: "desc" }],
            take: EXPORT_BATCH_SIZE,
          });
          for (const stored of rows) {
            controller.enqueue(encoder.encode(`${csvLine(stored)}\n`));
          }
          if (rows.length < EXPORT_BATCH_SIZE) break;
          cursorId = rows[rows.length - 1].id;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="waypoint-audit.csv"',
      "Cache-Control": "no-store",
    },
  });
});
