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
    // Authoritative role lookup rather than a JWT claim: a claim would keep a
    // demoted admin privileged for the token's remaining lifetime.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    c.set("userId", userId);
    c.set("role", user?.role ?? "user");
    await next();
  } catch {
    return c.json(
      { success: false, error: { code: "INVALID_TOKEN", message: "Token is invalid or expired" } },
      401,
    );
  }
}
