/**
 * Create an account for someone else.
 *
 * Its own router because `users-admin.ts` is at its line budget and this is a distinct
 * action from everything there: those routes change a person who already exists, this one
 * brings a person into being. Mounted at `/users` BEFORE the admin router, so `POST /users`
 * reaches this handler rather than falling through a list of id-shaped routes.
 *
 * Why it has to exist at all: `POST /auth/register` refuses once any user exists, so before
 * this an operator could not add a second person to their own deployment.
 */
import { Hono } from "hono";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { auditFrom } from "../services/audit.js";
import { USERNAME_MESSAGE, normalizeUsername } from "../services/user-profile.js";
import { userAvatar } from "../services/user-avatar.js";

export const userCreateRoutes = new Hono();

userCreateRoutes.use("*", authMiddleware);

const createUserSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  username: z.string().trim().min(3).max(32),
  name: z.string().trim().max(100).optional(),
  /** A temporary secret the admin hands over; the person can change it from Account. */
  password: z.string().min(8).max(200),
  roleId: z.string().min(1),
});

/**
 * Create an account for someone else.
 *
 * Registration is first-run only (`POST /auth/register` refuses once any user exists), which
 * left a real gap: the operator of a deployment had no way to add a second person. This is
 * that way, and it is why the role is required - an account created without a deliberate
 * role would land on whatever the schema default is.
 *
 * The password is hashed exactly as sign-in expects (`bcrypt`, cost 12) and is never
 * returned. The email is lowercased on the way in so "Foo@x" and "foo@x" cannot become two
 * accounts that confuse the login form's lookup.
 */
userCreateRoutes.post("/", requirePermission("users.manage"), async (c) => {
  const parsed = createUserSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const email = parsed.data.email;
  const username = normalizeUsername(parsed.data.username);
  if (!username) {
    return c.json(
      { success: false, error: { code: "USERNAME_INVALID", message: USERNAME_MESSAGE } },
      400,
    );
  }
  const [existing, takenHandle, role] = await Promise.all([
    prisma.user.findUnique({ where: { email }, select: { id: true } }),
    prisma.user.findUnique({ where: { username }, select: { id: true } }),
    prisma.role.findUnique({ where: { id: parsed.data.roleId } }),
  ]);
  if (existing) {
    return c.json(
      { success: false, error: { code: "EMAIL_TAKEN", message: `"${email}" already has an account` } },
      409,
    );
  }
  if (takenHandle) {
    return c.json(
      { success: false, error: { code: "USERNAME_TAKEN", message: `"${username}" is already taken` } },
      409,
    );
  }
  if (!role) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Role not found" } }, 404);
  }

  const user = await prisma.user.create({
    data: {
      email,
      username,
      name: parsed.data.name?.trim() || null,
      passwordHash: await bcrypt.hash(parsed.data.password, 12),
      roleId: role.id,
    },
    select: { id: true, username: true, avatar: true, email: true, name: true, createdAt: true, role: { select: { id: true, name: true, label: true } } },
  });

  /*
   * Recorded explicitly rather than left to the coarse fallback: creating a person is the
   * one change in this file where the audit row matters most, and `diff()` has no "before".
   */
  await auditFrom(c, {
    targetType: "user",
    targetId: user.id,
    targetLabel: username,
    action: "create",
    changes: { role: role.name, username },
  });
  console.log(`User ${username} created with role ${role.name}`);

  return c.json({ success: true, data: { ...user, avatar: userAvatar(user) } }, 201);
});
