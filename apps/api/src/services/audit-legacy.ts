/**
 * One-time normalization of legacy coarse audit rows.
 *
 * Older middleware stored `POST /path` as targetLabel with an HTTP-method action.
 * This rewrites those rows to the same target type, id, label and action new
 * entries store, so action/target filters and facets agree with what is shown.
 */
import { prisma } from "./prisma.js";
import { legacyCoarseDescription } from "./audit-description.js";

const BATCH_SIZE = 500;
let running: Promise<void> | null = null;

/** Run at most once per process; concurrent callers share the same promise. */
export function normalizeLegacyAuditRows(): Promise<void> {
  if (!running) {
    running = run().catch((error) => {
      running = null;
      throw error;
    });
  }
  return running;
}

async function run(): Promise<void> {
  let cursorId: string | undefined;
  for (;;) {
    const rows = await prisma.auditLog.findMany({
      select: { id: true, targetType: true, targetId: true, targetLabel: true, action: true },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    for (const row of rows) {
      const described = legacyCoarseDescription(row.targetLabel);
      if (!described) continue;
      if (
        row.action === described.action &&
        row.targetType === described.targetType &&
        (row.targetId ?? null) === described.targetId &&
        row.targetLabel === described.targetLabel
      ) {
        continue;
      }
      await prisma.auditLog.update({
        where: { id: row.id },
        data: {
          action: described.action,
          targetType: described.targetType,
          targetId: row.targetId ?? described.targetId,
          targetLabel: described.targetLabel,
        },
      });
    }
    if (rows.length < BATCH_SIZE) break;
    cursorId = rows[rows.length - 1].id;
  }
}
