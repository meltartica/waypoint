import type { Context, Next } from "hono";
import { authService } from "../services/auth.js";
import { prisma } from "../services/prisma.js";

/**
 * JWT authentication middleware.
 * Extracts the Bearer token from Authorization header and verifies it.
 * Sets `userId` on the context variables.
 */
export async function authMiddleware(c: Context, next: Next) {
  const authHeader = c.req.header("Authorization");

  if (!authHeader?.startsWith("Bearer ")) {
    return c.json(
      { success: false, error: { code: "UNAUTHORIZED", message: "Missing or invalid Authorization header" } },
      401,
    );
  }

  const token = authHeader.slice(7);

  try {
    const userId = await authService.verifyToken(token);
    // The role and its permissions are resolved **per request** rather than
    // carried as JWT claims: a claim would keep a demoted user privileged until
    // their token expired, and editing a role's permissions must take effect at
    // once for everyone holding it.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: { select: { name: true, permissions: true } } },
    });
    c.set("userId", userId);
    c.set("role", user?.role?.name ?? "viewer");
    c.set("permissions", user?.role?.permissions ?? []);
    await next();
  } catch {
    return c.json(
      { success: false, error: { code: "INVALID_TOKEN", message: "Token is invalid or expired" } },
      401,
    );
  }
}
