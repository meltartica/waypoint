import type { Context, Next } from "hono";
import { authService } from "../services/auth.js";
import { prisma } from "../services/prisma.js";
import { rememberAuditActor } from "../services/audit.js";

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
    const { userId, sessionId } = await authService.verifyToken(token);
    // The role and its permissions are resolved **per request** rather than
    // carried as JWT claims: a claim would keep a demoted user privileged until
    // their token expired, and editing a role's permissions must take effect at
    // once for everyone holding it.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: { select: { name: true, permissions: true } }, tenantId: true },
    });
    c.set("userId", userId);
    c.set("role", user?.role?.name ?? "viewer");
    c.set("permissions", user?.role?.permissions ?? []);
    c.set("tenantId", user?.tenantId ?? null);
    // Null for a token that names no session. The Account page reads this to mark
    // the current row, and a page that displayed nothing as current would be right
    // more often than one that guessed the newest row.
    c.set("sessionId", sessionId);
    // Handed to the audit layer, which runs on the parent context and cannot read
    // what this router set (see `rememberAuditActor`).
    rememberAuditActor(c.req.raw, {
      userId,
      keyPrefix: null,
      clientIp: c.req.header("x-real-ip") ?? null,
    });
    await next();
  } catch {
    return c.json(
      { success: false, error: { code: "INVALID_TOKEN", message: "Token is invalid or expired" } },
      401,
    );
  }
}
