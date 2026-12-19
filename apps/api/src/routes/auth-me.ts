/** Current signed-in user profile; split out to keep auth.ts under budget. */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { userAvatar } from "../services/user-avatar.js";

export const authMeRoutes = new Hono();

authMeRoutes.get("/me", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      avatar: true,
      name: true,
      email: true,
      role: { select: { id: true, name: true, label: true, permissions: true } },
    },
  });

  if (!user) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "User not found" } },
      404,
    );
  }

  return c.json({
    success: true,
    data: {
      id: user.id,
      username: user.username,
      avatar: userAvatar(user),
      name: user.name,
      email: user.email,
      role: user.role?.name ?? "viewer",
      roleLabel: user.role?.label ?? "Viewer",
      permissions: user.role?.permissions ?? [],
    },
  });
});
