/**
 * Edit an account's basic details or replace its password.
 *
 * Kept separate from users-admin.ts so the existing route file does not grow.
 * The stored hash never leaves the database: the response and the audit trail
 * carry only the changed name/email, and a password change is recorded redacted.
 * Resetting someone else's password ends their active sessions so a stolen
 * session cannot outlive it; changing your own behaves like the Account page
 * and leaves your current sign-in alone.
 */
import { Hono } from "hono";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { forgetSession } from "../services/sessions.js";
import { USERNAME_MESSAGE, normalizeUsername } from "../services/user-profile.js";
import { auditFrom, diff } from "../services/audit.js";

export const userEditRoutes = new Hono();
userEditRoutes.use("*", authMiddleware);

const updateUserSchema = z.object({
  /** An omitted field is left alone; an empty name clears it. */
  name: z.string().trim().max(100).optional(),
  username: z.string().trim().max(32).optional(),
  email: z.string().trim().toLowerCase().email().max(200).optional(),
  /** A replacement password. The current one is never read back or returned. */
  password: z.string().min(8, "Use at least 8 characters.").max(200).optional(),
});

userEditRoutes.patch("/:id", requirePermission("users.manage"), async (c) => {
  const actorId = c.get("userId") as string;
  const id = c.req.param("id");
  const parsed = updateUserSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: parsed.error.issues[0]?.message ?? "Invalid user details",
        },
      },
      400,
    );
  }
  const { name, email, password } = parsed.data;
  let username: string | null | undefined = parsed.data.username;
  if (username !== undefined) {
    username = normalizeUsername(username);
    if (!username) {
      return c.json(
        { success: false, error: { code: "USERNAME_INVALID", message: USERNAME_MESSAGE } },
        400,
      );
    }
  }
  if (name === undefined && email === undefined && password === undefined && username === undefined) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Nothing to update" } },
      400,
    );
  }

  const before = await prisma.user.findUnique({
    where: { id },
    select: { name: true, username: true, email: true },
  });
  if (!before) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "User not found" } }, 404);
  }
  if (email !== undefined && email !== before.email) {
    const taken = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (taken && taken.id !== id) {
      return c.json(
        {
          success: false,
          error: { code: "EMAIL_TAKEN", message: `"${email}" already has an account` },
        },
        409,
      );
    }
  }
  if (username !== undefined && username !== before.username) {
    const taken = await prisma.user.findUnique({ where: { username }, select: { id: true } });
    if (taken && taken.id !== id) {
      return c.json(
        {
          success: false,
          error: { code: "USERNAME_TAKEN", message: `"${username}" is already taken` },
        },
        409,
      );
    }
  }

  const data: { name?: string | null; username?: string; email?: string; passwordHash?: string } = {};
  if (name !== undefined) data.name = name || null;
  if (username !== undefined) data.username = username;
  if (email !== undefined) data.email = email;
  if (password !== undefined) data.passwordHash = await bcrypt.hash(password, 12);

  const after = await prisma.user.update({
    where: { id },
    data,
    select: { name: true, username: true, email: true },
  });

  if (password !== undefined && id !== actorId) {
    const active = await prisma.session.findMany({
      where: { userId: id, revokedAt: null },
      select: { id: true },
    });
    if (active.length > 0) {
      await prisma.session.updateMany({
        where: { id: { in: active.map((row) => row.id) } },
        data: { revokedAt: new Date() },
      });
      for (const row of active) forgetSession(row.id);
    }
  }

  const changes = (diff(before, after) ?? {}) as Record<string, unknown>;
  if (password !== undefined) changes.password = { from: "[redacted]", to: "[redacted]" };
  await auditFrom(c, {
    targetType: "user",
    targetId: id,
    targetLabel: after.username ?? after.email,
    action: "update",
    changes: Object.keys(changes).length > 0 ? changes : null,
  });

  return c.json({
    success: true,
    data: { id, name: after.name, username: after.username, email: after.email },
  });
});
