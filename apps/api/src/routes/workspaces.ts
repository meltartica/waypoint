/**
 * Workspaces (T3-4b): named account pools.
 *
 * A workspace is a way to say "this team's requests go through these providers". The default
 * is the absence of one, which is why this surface is additive: an install with no workspaces
 * behaves exactly as it did before, and an account with no workspace belongs to everyone.
 *
 * The database table and columns stay `Tenant` / `tenantId`: they are the persisted names.
 *
 * ## What a workspace is NOT
 *
 * It is not a security boundary on its own. Two workspaces share the `requests` table, the
 * audit log and the instance-wide settings, and a user's permissions come from their role.
 * A workspace scopes which PROVIDER ACCOUNTS a caller may route through - the thing that
 * makes "our team's quota" expressible - and calling it more than that would be a promise
 * this code does not keep.
 */

import { Hono } from "hono";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { auditFrom, diff } from "../services/audit.js";
export const workspaceRoutes = new Hono();

workspaceRoutes.use("*", authMiddleware);

const slugify = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

const workspaceSchema = z.object({
  name: z.string().min(1).max(80),
  slug: z.string().min(1).max(48).optional(),
  active: z.boolean().optional(),
});

/** The workspaces, with the counts that make them meaningful. */
workspaceRoutes.get("/", requirePermission("usage.view"), async (c) => {
  const workspaces = await prisma.tenant.findMany({
    orderBy: { name: "asc" },
    include: { _count: { select: { users: true, accounts: true } } },
  });
  const shared = await prisma.account.count({ where: { tenantId: null } });
  const unassigned = await prisma.user.count({ where: { tenantId: null } });
  return c.json({
    success: true,
    data: {
      workspaces: workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        slug: w.slug,
        active: w.active,
        users: w._count.users,
        accounts: w._count.accounts,
        createdAt: w.createdAt,
      })),
      /*
       * Reported so the page can explain the two defaults rather than leaving them
       * implicit: an account with no workspace is reachable by everyone, and a user with no
       * workspace is an instance-level operator who may reach every account.
       */
      sharedAccounts: shared,
      instanceLevelUsers: unassigned,
    },
  });
});

workspaceRoutes.post("/", requirePermission("settings.manage"), async (c) => {
  const parsed = workspaceSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "INVALID_WORKSPACE", message: parsed.error.issues[0]?.message ?? "Invalid workspace" } }, 400);
  }
  const name = parsed.data.name.trim();
  const slug = parsed.data.slug?.trim() || slugify(name);
  if (!slug) {
    return c.json({ success: false, error: { code: "INVALID_WORKSPACE", message: "A workspace needs a name that yields a URL-safe slug." } }, 400);
  }
  const clash = await prisma.tenant.findUnique({ where: { slug }, select: { id: true } });
  if (clash) {
    // 409 with a plain message rather than a silent suffix: two workspaces named "engineering"
    // are indistinguishable when assigning an account to one of them.
    return c.json({ success: false, error: { code: "SLUG_TAKEN", message: `A workspace with the slug "${slug}" already exists.` } }, 409);
  }

  const workspace = await prisma.tenant.create({ data: { name, slug } });
  await auditFrom(c, {
    targetType: "tenant",
    targetId: workspace.id,
    targetLabel: workspace.name,
    action: "create",
    changes: diff(null, { name: workspace.name, slug: workspace.slug }),
  });
  return c.json({ success: true, data: workspace });
});

workspaceRoutes.patch("/:id", requirePermission("settings.manage"), async (c) => {
  const id = c.req.param("id") ?? "";
  const parsed = workspaceSchema.partial().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "INVALID_WORKSPACE", message: parsed.error.issues[0]?.message ?? "Invalid workspace" } }, 400);
  }
  const before = await prisma.tenant.findUnique({ where: { id } });
  if (!before) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Workspace not found" } }, 404);

  const updated = await prisma.tenant.update({
    where: { id },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name.trim() } : {}),
      ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
    },
  });
  await auditFrom(c, {
    targetType: "tenant",
    targetId: id,
    targetLabel: updated.name,
    action: "update",
    changes: diff({ name: before.name, active: before.active }, { name: updated.name, active: updated.active }),
  });
  return c.json({ success: true, data: updated });
});

/**
 * Delete a workspace.
 *
 * Its users and accounts are NOT deleted: the FKs are `SetNull`, so they fall back to the
 * shared pool. Stated in the response, because "delete the workspace" could reasonably be
 * read as "delete everything in it", and doing that to a team's accounts from a settings
 * page would be a catastrophic misreading.
 */
workspaceRoutes.delete("/:id", requirePermission("settings.manage"), async (c) => {
  const id = c.req.param("id") ?? "";
  const existing = await prisma.tenant.findUnique({ where: { id }, include: { _count: { select: { users: true, accounts: true } } } });
  if (!existing) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Workspace not found" } }, 404);

  await prisma.tenant.delete({ where: { id } });
  await auditFrom(c, {
    targetType: "tenant",
    targetId: id,
    targetLabel: existing.name,
    action: "delete",
    changes: diff({ name: existing.name, slug: existing.slug }, null),
  });
  return c.json({
    success: true,
    data: {
      deleted: existing.name,
      usersMovedToShared: existing._count.users,
      accountsMovedToShared: existing._count.accounts,
    },
  });
});

/** Assign a user to a workspace, or clear it. */
workspaceRoutes.put("/:id/users/:userId", requirePermission("users.manage"), async (c) => {
  const workspaceId = c.req.param("id") ?? "";
  const userId = c.req.param("userId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as { workspaceId?: unknown; tenantId?: unknown };
  const requested = body.workspaceId !== undefined ? body.workspaceId : body.tenantId;
  const target = requested === null || requested === "" ? null : typeof requested === "string" ? requested : workspaceId;

  if (target) {
    const workspace = await prisma.tenant.findUnique({ where: { id: target }, select: { id: true, name: true } });
    if (!workspace) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Workspace not found" } }, 404);
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, tenantId: true } });
  if (!user) return c.json({ success: false, error: { code: "NOT_FOUND", message: "User not found" } }, 404);

  const updated = await prisma.user.update({ where: { id: userId }, data: { tenantId: target }, select: { id: true, email: true, tenantId: true } });
  await auditFrom(c, {
    targetType: "user",
    targetId: userId,
    targetLabel: updated.email,
    action: "set_tenant",
    changes: diff({ tenantId: user.tenantId }, { tenantId: updated.tenantId }),
  });
  return c.json({ success: true, data: updated });
});

/** Assign an account to a workspace, or return it to the shared pool. */
workspaceRoutes.put("/:id/accounts/:accountId", requirePermission("accounts.manage"), async (c) => {
  const accountId = c.req.param("accountId") ?? "";
  const body = (await c.req.json().catch(() => ({}))) as { clear?: unknown };
  const target = body.clear === true ? null : (c.req.param("id") ?? "");

  if (target) {
    const workspace = await prisma.tenant.findUnique({ where: { id: target }, select: { id: true } });
    if (!workspace) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Workspace not found" } }, 404);
  }
  const account = await prisma.account.findUnique({ where: { id: accountId }, select: { id: true, nickname: true, provider: true, tenantId: true } });
  if (!account) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Account not found" } }, 404);

  const updated = await prisma.account.update({ where: { id: accountId }, data: { tenantId: target }, select: { id: true, nickname: true, tenantId: true } });
  await auditFrom(c, {
    targetType: "account",
    targetId: accountId,
    targetLabel: updated.nickname ?? account.provider,
    action: "set_tenant",
    changes: diff({ tenantId: account.tenantId }, { tenantId: updated.tenantId }),
  });
  return c.json({ success: true, data: updated });
});

/** Copy one account's credentials into a workspace, leaving the source row in place. */
workspaceRoutes.post("/:id/accounts/:accountId/copy", requirePermission("accounts.manage"), async (c) => {
  const workspaceId = c.req.param("id") ?? "";
  const accountId = c.req.param("accountId") ?? "";
  const workspace = await prisma.tenant.findUnique({ where: { id: workspaceId }, select: { id: true } });
  if (!workspace) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Workspace not found" } }, 404);
  const source = await prisma.account.findUnique({ where: { id: accountId } });
  if (!source) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Account not found" } }, 404);

  const created = await prisma.account.create({
    data: {
      tenantId: workspaceId,
      createdByUserId: c.get("userId") as string,
      provider: source.provider,
      apiKey: source.apiKey,
      apiKeyHash: source.apiKeyHash,
      oauthCode: source.oauthCode,
      accessToken: source.accessToken,
      refreshToken: source.refreshToken,
      tokenExpiresAt: source.tokenExpiresAt,
      email: source.email,
      passwordEncrypted: source.passwordEncrypted,
      sessionCookie: source.sessionCookie,
      sessionToken: source.sessionToken,
      sessionExpiresAt: source.sessionExpiresAt,
      orgId: source.orgId,
      clientProfile: source.clientProfile,
      nickname: source.nickname ? `${source.nickname} (copy)` : `${source.provider} (copy)`,
      priority: source.priority,
      endpoint: source.endpoint,
      models: source.models === null ? undefined : (source.models as Prisma.InputJsonValue),
      modelChecks: source.modelChecks === null ? undefined : (source.modelChecks as Prisma.InputJsonValue),
      active: source.active,
    },
    select: { id: true, nickname: true, provider: true, tenantId: true },
  });
  await auditFrom(c, {
    targetType: "account",
    targetId: created.id,
    targetLabel: created.nickname ?? created.provider,
    action: "create",
    changes: diff(null, { provider: created.provider, tenantId: created.tenantId, copiedFrom: source.id }),
  });
  return c.json({ success: true, data: created });
});
