import { Hono } from "hono";
import { z } from "zod";
import {
  ALL_PERMISSION_KEYS,
  PERMISSIONS,
  ROLE_TEMPLATES,
  SYSTEM_ROLE_IDS,
  WILDCARD,
} from "@waypoint/types";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { resetRateLimit } from "../services/gateway-rate-limit.js";
import { invalidateBudgetCache } from "../services/budgets.js";
import { auditFrom, diff } from "../services/audit.js";

export const userRoutes = new Hono();

userRoutes.use("*", authMiddleware);

/**
 * Users and roles — the surface that decides who can do what.
 *
 * Gated on `users.view` / `users.manage` / `roles.manage` rather than a role
 * name, so an operator can hand someone "can manage users but not roles" without
 * a code change.
 */

/** Serialises a role for the dashboard, including its resolved permission list. */
function roleView(role: {
  id: string;
  name: string;
  label: string;
  description: string | null;
  permissions: string[];
  system: boolean;
  _count?: { users: number };
}) {
  return {
    id: role.id,
    name: role.name,
    label: role.label,
    description: role.description,
    permissions: role.permissions,
    system: role.system,
    userCount: role._count?.users ?? 0,
    /** The wildcard, surfaced so the UI can render every badge as active. */
    isWildcard: role.permissions.includes(WILDCARD),
  };
}

// ─── Roles ───────────────────────────────────────────────────────────────────

/**
 * Roles plus the catalog the dashboard needs to render badges. Served together
 * so the UI can never show a permission the server would reject, or miss one it
 * supports.
 */
userRoutes.get("/roles", requirePermission("users.view"), async (c) => {
  const roles = await prisma.role.findMany({
    orderBy: [{ system: "desc" }, { label: "asc" }],
    include: { _count: { select: { users: true } } },
  });

  return c.json({
    success: true,
    data: {
      roles: roles.map(roleView),
      catalog: { permissions: PERMISSIONS, templates: ROLE_TEMPLATES },
    },
  });
});

/**
 * Permission keys must come from the catalog. Accepting an arbitrary string
 * would create a role whose badge grants nothing — the check it looks like it
 * should satisfy is written against a real key.
 */
function sanitisePermissions(input: string[]): { ok: true; value: string[] } | { ok: false; bad: string[] } {
  const bad = input.filter((p) => p !== WILDCARD && !ALL_PERMISSION_KEYS.includes(p));
  if (bad.length > 0) return { ok: false, bad };
  // Dedupe and keep catalog order for stable rendering.
  const unique = new Set(input);
  return { ok: true, value: ALL_PERMISSION_KEYS.filter((k) => unique.has(k)).concat(unique.has(WILDCARD) ? [WILDCARD] : []) };
}

const createRoleSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "Use lowercase letters, digits, dots, dashes or underscores"),
  label: z.string().min(1).max(80),
  description: z.string().max(280).optional(),
  permissions: z.array(z.string()).default([]),
});

userRoutes.post("/roles", requirePermission("roles.manage"), async (c) => {
  const parsed = createRoleSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const perms = sanitisePermissions(parsed.data.permissions);
  if (!perms.ok) {
    return c.json(
      {
        success: false,
        error: { code: "UNKNOWN_PERMISSION", message: `Not a permission: ${perms.bad.join(", ")}` },
      },
      400,
    );
  }

  const existing = await prisma.role.findUnique({ where: { name: parsed.data.name } });
  if (existing) {
    return c.json(
      { success: false, error: { code: "NAME_TAKEN", message: `A role named "${parsed.data.name}" already exists.` } },
      409,
    );
  }

  const role = await prisma.role.create({
    data: {
      name: parsed.data.name,
      label: parsed.data.label,
      description: parsed.data.description ?? null,
      permissions: perms.value,
      system: false,
    },
    include: { _count: { select: { users: true } } },
  });

  return c.json({ success: true, data: roleView(role) });
});

const updateRoleSchema = z.object({
  label: z.string().min(1).max(80).optional(),
  description: z.string().max(280).nullish(),
  permissions: z.array(z.string()).optional(),
});

userRoutes.patch("/roles/:id", requirePermission("roles.manage"), async (c) => {
  const id = c.req.param("id");
  const actorId = c.get("userId") as string;
  const parsed = updateRoleSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const role = await prisma.role.findUnique({ where: { id } });
  if (!role) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Role not found" } }, 404);
  }

  const data: { label?: string; description?: string | null; permissions?: string[] } = {};
  if (parsed.data.label !== undefined) data.label = parsed.data.label;
  if (parsed.data.description !== undefined) data.description = parsed.data.description ?? null;

  if (parsed.data.permissions !== undefined) {
    const perms = sanitisePermissions(parsed.data.permissions);
    if (!perms.ok) {
      return c.json(
        {
          success: false,
          error: {
            code: "UNKNOWN_PERMISSION",
            message: `Not a permission: ${perms.bad.join(", ")}`,
          },
        },
        400,
      );
    }

    /*
     * Refuse to strip the last route back into access control.
     *
     * If nobody can manage roles or users, the instance cannot be recovered from
     * the UI — there is no bootstrap path once the first admin's role is edited.
     * Checking across *every* role, not just this one, is what makes it a real
     * guarantee: the permission may live on another role and still be reachable.
     */
    const actor = await prisma.user.findUnique({
      where: { id: actorId },
      select: { roleId: true },
    });
    const losingRolesManage =
      role.permissions.includes(WILDCARD) && !perms.value.includes(WILDCARD);

    if (losingRolesManage) {
      // Only matters if this is the last role that can administer roles.
      const others = await prisma.role.findMany({
        where: { id: { not: id } },
        select: { permissions: true },
      });
      const someoneElseCan = others.some(
        (r) => r.permissions.includes(WILDCARD) || r.permissions.includes("roles.manage"),
      );
      if (!someoneElseCan) {
        return c.json(
          {
            success: false,
            error: {
              code: "LAST_ROLE_ADMIN",
              message:
                "This is the only role that can manage roles. Grant that permission to another role first, or you will lose the ability to change access.",
            },
          },
          409,
        );
      }
      if (actor?.roleId === role.id) {
        console.info(`[roles] ${actorId} removed roles.manage from their own role (${role.name})`);
      }
    }

    data.permissions = perms.value;
  }

  const updated = await prisma.role.update({
    where: { id },
    data,
    include: { _count: { select: { users: true } } },
  });

  return c.json({ success: true, data: roleView(updated) });
});

userRoutes.delete("/roles/:id", requirePermission("roles.manage"), async (c) => {
  const id = c.req.param("id");

  const role = await prisma.role.findUnique({
    where: { id },
    include: { _count: { select: { users: true } } },
  });
  if (!role) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Role not found" } }, 404);
  }

  if (role.system) {
    return c.json(
      {
        success: false,
        error: {
          code: "SYSTEM_ROLE",
          message: `"${role.label}" is a built-in role and cannot be deleted. Edit its permissions instead.`,
        },
      },
      409,
    );
  }

  // A role in use cannot vanish: its holders would be left with no permissions
  // and no way to tell why. Reassign them first.
  if (role._count.users > 0) {
    return c.json(
      {
        success: false,
        error: {
          code: "ROLE_IN_USE",
          message: `${role._count.users} user${role._count.users === 1 ? "" : "s"} still hold this role. Reassign them first.`,
        },
      },
      409,
    );
  }

  await prisma.role.delete({ where: { id } });
  return c.json({ success: true });
});

// ─── Users ───────────────────────────────────────────────────────────────────

userRoutes.get("/", requirePermission("users.view"), async (c) => {
  const users = await prisma.user.findMany({
    select: {
      id: true,
      name: true,
      email: true,
      createdAt: true,
      budget: true,
      rateLimits: true,
      role: { select: { id: true, name: true, label: true, permissions: true } },
      _count: { select: { requests: true, gatewayKeys: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  /*
   * Spend for the current calendar month, in one grouped query rather than one per
   * user. It is what makes a quota column mean something: a limit with no figure
   * beside it does not tell an operator whether it is doing anything.
   */
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const spendRows = await prisma.$queryRaw<{ user_id: string; spent: number; requests: number }[]>`
    SELECT user_id, coalesce(sum(cost), 0)::float8 AS spent, count(*)::int AS requests
    FROM requests WHERE timestamp >= ${monthStart}
    GROUP BY user_id
  `;
  const spend = new Map(spendRows.map((r) => [r.user_id, r]));

  return c.json({
    success: true,
    data: users.map((u) => {
      const usage = spend.get(u.id);
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        createdAt: u.createdAt,
        role: u.role
          ? {
              id: u.role.id,
              name: u.role.name,
              label: u.role.label,
              isWildcard: u.role.permissions.includes(WILDCARD),
            }
          : null,
        requestCount: u._count.requests,
        gatewayKeyCount: u._count.gatewayKeys,
        // Null when no quota is set, which is different from a zero quota.
        quota: { budget: u.budget ?? null, rateLimits: u.rateLimits ?? null },
        monthUsage: { spentUsd: Number(usage?.spent ?? 0), requests: Number(usage?.requests ?? 0) },
      };
    }),
  });
});

/**
 * An operator setting someone else's limits.
 *
 * Separate from `PUT /budgets/me` because it needs a different permission and a
 * different authority: this bounds another person, and the audit of who did it
 * matters more here than for a self-imposed cap.
 */
userRoutes.patch("/:id/quota", requirePermission("users.manage"), async (c) => {
  const actorId = c.get("userId") as string;
  const id = c.req.param("id");
  const parsed = quotaSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "INVALID_QUOTA", message: parsed.error.issues[0]?.message ?? "Invalid quota" } },
      400,
    );
  }

  const target = await prisma.user.findUnique({ where: { id }, select: { id: true } });
  if (!target) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "User not found" } }, 404);
  }

  const { budget, rateLimits } = parsed.data;
  const before = await prisma.user.findUnique({
    where: { id },
    select: { budget: true, rateLimits: true },
  });
  // Raw SQL for both: they are nullable Json columns, where Prisma's `DbNull` and
  // `JsonNull` are distinct and neither is a plain `null`.
  if (budget !== undefined) {
    await prisma.$executeRaw`
      UPDATE users SET budget = ${budget ? JSON.stringify(budget) : null}::jsonb WHERE id = ${id}
    `;
  }
  if (rateLimits !== undefined) {
    await prisma.$executeRaw`
      UPDATE users SET rate_limits = ${rateLimits ? JSON.stringify(rateLimits) : null}::jsonb WHERE id = ${id}
    `;
    resetRateLimit(`user:${id}`);
  }
  invalidateBudgetCache();

  const after = await prisma.user.findUnique({
    where: { id },
    select: { budget: true, rateLimits: true },
  });
  /*
   * One operator bounding another person is the change this log exists for: it is
   * someone else's capability, changed silently until now. The actor is recorded by
   * `auditFrom`; the note below keeps the previous console line's information.
   */
  await auditFrom(c, {
    targetType: "user",
    targetId: id,
    targetLabel: `Quota for ${id}`,
    action: "update",
    changes: diff(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>),
  });
  console.log(`Quota for user ${id} updated by ${actorId}`);
  return c.json({ success: true, data: after });
});

const quotaSchema = z.object({
  /** Omitted leaves it unchanged; `null` clears it. */
  budget: z
    .object({
      limitUsd: z.number().positive().max(1_000_000),
      period: z.enum(["day", "month", "total"]).default("month"),
      action: z.enum(["warn", "block"]).default("block"),
    })
    .nullable()
    .optional(),
  rateLimits: z
    .object({
      requests: z.number().int().min(1).max(100_000),
      window: z.string().min(1).max(20),
    })
    .nullable()
    .optional(),
});

const updateUserRoleSchema = z.object({ roleId: z.string().min(1) });

userRoutes.patch("/:id/role", requirePermission("users.manage"), async (c) => {
  const actorId = c.get("userId") as string;
  const id = c.req.param("id");
  const parsed = updateUserRoleSchema.safeParse(await c.req.json().catch(() => ({})));

  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "roleId is required" } },
      400,
    );
  }

  const [target, role] = await Promise.all([
    prisma.user.findUnique({ where: { id }, select: { roleId: true } }),
    prisma.role.findUnique({ where: { id: parsed.data.roleId } }),
  ]);

  if (!target) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "User not found" } }, 404);
  }
  if (!role) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Role not found" } }, 404);
  }

  /*
   * Refuse to remove the last way into access control.
   *
   * The check is on *capability*, not on the name "admin": if the role being
   * assigned cannot manage users or roles, and no other user can either, the
   * instance loses its ability to change access and there is no UI path back.
   */
  const roleCanAdminister =
    role.permissions.includes(WILDCARD) ||
    role.permissions.includes("users.manage") ||
    role.permissions.includes("roles.manage");

  if (!roleCanAdminister) {
    const others = await prisma.user.findMany({
      where: { id: { not: id } },
      select: { role: { select: { permissions: true } } },
    });
    const someoneElseCan = others.some(
      (u) =>
        u.role &&
        (u.role.permissions.includes(WILDCARD) ||
          u.role.permissions.includes("users.manage") ||
          u.role.permissions.includes("roles.manage")),
    );
    if (!someoneElseCan) {
      return c.json(
        {
          success: false,
          error: {
            code: "LAST_ADMIN",
            message:
              "That role cannot manage users or roles, and nobody else can either. Assign a role that can, or grant one of those permissions first, otherwise access control becomes unreachable.",
          },
        },
        409,
      );
    }
  }

  if (id === actorId && !roleCanAdminister) {
    console.info(`[users] ${actorId} moved themselves to role ${role.name}`);
  }

  const updated = await prisma.user.update({
    where: { id },
    data: { roleId: role.id },
    select: { id: true, email: true, role: { select: { id: true, name: true, label: true } } },
  });

  return c.json({ success: true, data: updated });
});

userRoutes.delete("/:id", requirePermission("users.manage"), async (c) => {
  const actorId = c.get("userId") as string;
  const id = c.req.param("id");

  if (id === actorId) {
    return c.json(
      { success: false, error: { code: "SELF_DELETE", message: "You cannot delete your own account." } },
      409,
    );
  }

  const target = await prisma.user.findUnique({
    where: { id },
    select: { role: { select: { permissions: true } } },
  });
  if (!target) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "User not found" } }, 404);
  }

  const targetCanAdminister =
    target.role?.permissions.includes(WILDCARD) ||
    target.role?.permissions.includes("users.manage") ||
    target.role?.permissions.includes("roles.manage");

  if (targetCanAdminister) {
    const others = await prisma.user.count({
      where: {
        id: { not: id },
        role: {
          OR: [
            { permissions: { has: WILDCARD } },
            { permissions: { has: "users.manage" } },
            { permissions: { has: "roles.manage" } },
          ],
        },
      },
    });
    if (others === 0) {
      return c.json(
        {
          success: false,
          error: {
            code: "LAST_ADMIN",
            message: "This is the last user who can manage access. Promote someone else first.",
          },
        },
        409,
      );
    }
  }

  // Cascades to this user's requests, gateway keys and MCP registrations. The
  // accounts they added are instance-wide and survive — only the provenance
  // link is nulled, which the schema does with ON DELETE SET NULL.
  await prisma.user.delete({ where: { id } });
  return c.json({ success: true });
});
