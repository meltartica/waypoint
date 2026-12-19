import { LEGACY_ROLE_LABELS, ROLE_TEMPLATES } from "@waypoint/types";
import { prisma } from "./prisma.js";

/**
 * Fields the seed changes on an existing built-in role: mark it as a system
 * role if it somehow is not, and advance a label still carrying the shipped
 * legacy value. Any other label is an operator edit and stays untouched.
 */
export function roleSeedPatch(
  template: { id: string; label: string },
  existing: { system: boolean; label: string },
): { system?: true; label?: string } | null {
  const legacyLabel = LEGACY_ROLE_LABELS[template.id];
  const patch: { system?: true; label?: string } = {};
  if (!existing.system) patch.system = true;
  if (legacyLabel !== undefined && existing.label === legacyLabel && existing.label !== template.label) {
    patch.label = template.label;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Ensures the built-in roles exist.
 *
 * Runs at boot because a fresh database has the `roles` table but no rows, and
 * registration connects the first user to `admin` — without this, first-run
 * setup would fail with a foreign-key error and there would be no way in.
 *
 * Seeding is **idempotent and non-destructive**: an existing role is left alone,
 * so edits an operator made to Operator or Viewer survive a restart. New
 * templates added later are created; the sole exception is a label that still
 * matches the legacy shipped value, which advances to the current template.
 */
export async function ensureSystemRoles(): Promise<void> {
  for (const template of ROLE_TEMPLATES) {
    const existing = await prisma.role.findUnique({ where: { name: template.id } });
    if (existing) {
      const patch = roleSeedPatch(template, existing);
      if (patch) await prisma.role.update({ where: { id: existing.id }, data: patch });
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
