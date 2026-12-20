/** User list with spend/request counts; split out to keep users-admin.ts under budget. */
import type { Context } from "hono";
import { WILDCARD } from "@waypoint/types";
import { prisma } from "../services/prisma.js";
import { userAvatar } from "../services/user-avatar.js";

export async function listUsers(c: Context) {
  const users = await prisma.user.findMany({
    select: {
      id: true,
      tenantId: true,
      username: true,
      avatar: true,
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
        tenantId: u.tenantId,
        username: u.username,
        avatar: userAvatar(u),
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
        quota: { budget: u.budget ?? null, rateLimits: u.rateLimits ?? null },
        monthUsage: { spentUsd: Number(usage?.spent ?? 0), requests: Number(usage?.requests ?? 0) },
      };
    }),
  });
}
