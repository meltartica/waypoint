import type { Context, Next } from "hono";
import { createHash } from "node:crypto";
import { prisma } from "../services/prisma.js";

/**
 * Validates a client-facing gateway key (`Authorization: Bearer sk_...`).
 *
 * Distinct from `authMiddleware`, which validates a dashboard JWT. Gateway keys
 * are the credential an OpenAI-compatible client holds, so this surface returns
 * OpenAI's error envelope rather than Waypoint's `{ success: false }` shape.
 */
export async function gatewayKeyMiddleware(c: Context, next: Next) {
  const header = c.req.header("Authorization");

  if (!header?.startsWith("Bearer ")) {
    return c.json(
      {
        error: {
          message: "You didn't provide an API key.",
          type: "invalid_request_error",
          param: null,
          code: "invalid_api_key",
        },
      },
      401,
    );
  }

  // Keys are stored as a SHA-256 digest; the raw key is never persisted.
  const hash = createHash("sha256").update(header.slice(7)).digest("hex");

  const key = await prisma.gatewayKey.findFirst({
    where: { keyHash: hash, active: true },
    select: { id: true, userId: true, allowedModels: true, expiresAt: true },
  });

  if (!key || (key.expiresAt && key.expiresAt.getTime() < Date.now())) {
    return c.json(
      {
        error: {
          message: "Incorrect API key provided.",
          type: "invalid_request_error",
          param: null,
          code: "invalid_api_key",
        },
      },
      401,
    );
  }

  c.set("gatewayKey", key);
  await next();
}
