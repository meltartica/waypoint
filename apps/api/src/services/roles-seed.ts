import { ROLE_TEMPLATES } from "@waypoint/types";
import { prisma } from "./prisma.js";

/**
 * Ensures the built-in roles exist.
 *
 * Runs at boot because a fresh database has the `roles` table but no rows, and
 * registration connects the first user to `admin` — without this, first-run
 * setup would fail with a foreign-key error and there would be no way in.
 *
 * Seeding is **idempotent and non-destructive**: an existing role is left alone,
 * so edits an operator made to Operator or Viewer survive a restart. New
 * templates added later are created; existing ones are never rewritten.
 */
export async function ensureSystemRoles(): Promise<void> {
  for (const template of ROLE_TEMPLATES) {
    const existing = await prisma.role.findUnique({ where: { name: template.id } });
    if (existing) {
      // Mark it as a system role if it somehow is not, so the delete guard holds.
      if (!existing.system) {
        await prisma.role.update({ where: { id: existing.id }, data: { system: true } });
      }
      continue;
    }
    await prisma.role.create({
      data: {
        name: template.id,
        label: template.label,
        description: template.description,
        permissions: template.permissions,
        system: true,
      },
    });
    console.info(`[roles] seeded built-in role "${template.id}"`);
  }
}
