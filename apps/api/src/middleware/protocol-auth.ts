import type { Context, Next } from "hono";
import { createHash } from "node:crypto";
import { prisma } from "../services/prisma.js";
import { authService } from "../services/auth.js";

/**
 * Credential resolution for the coding-agent protocol surfaces.
 *
 * Each protocol carries its credential differently, so this accepts all of the
 * native styles and maps them to the same `userId` that `authMiddleware` sets —
 * which means every route can call `providerService.chat(userId, …)` unchanged.
 *
 *   Anthropic  x-api-key: sk_...        (+ anthropic-version)
 *   OpenAI     Authorization: Bearer ...
 *   Gemini     x-goog-api-key: ...   or   ?key=...
 *   Ollama     Authorization: Bearer ...
 *
 * A gateway key (`GatewayKey.keyHash`, SHA-256) OR a dashboard JWT is accepted,
 * so the dashboard can smoke-test every protocol.
 */

export type Protocol = "anthropic" | "openai" | "gemini" | "ollama";

function extractCredential(c: Context, protocol: Protocol): string | null {
  const bearer = c.req.header("Authorization");
  if (bearer?.startsWith("Bearer ")) return bearer.slice(7).trim();

  // Anthropic clients send x-api-key; accept it for any protocol.
  const apiKey = c.req.header("x-api-key");
  if (apiKey) return apiKey.trim();

  if (protocol === "gemini") {
    const goog = c.req.header("x-goog-api-key");
    if (goog) return goog.trim();
    const q = c.req.query("key");
    if (q) return q.trim();
  }

  return null;
}

/** Each protocol renders errors in its own envelope; Waypoint's shape would break clients. */
export function protocolError(c: Context, protocol: Protocol, message: string, status = 401) {
  switch (protocol) {
    case "anthropic":
      return c.json(
        { type: "error", error: { type: "authentication_error", message } },
        status as 401,
      );
    case "gemini":
      return c.json(
        { error: { code: status, message, status: status === 401 ? "UNAUTHENTICATED" : "INVALID_ARGUMENT" } },
        status as 401,
      );
    case "ollama":
      return c.json({ error: message }, status as 401);
    case "openai":
    default:
      return c.json(
        {
          error: {
            message,
            type: "invalid_request_error",
            param: null,
            code: "invalid_api_key",
          },
        },
        status as 401,
      );
  }
}

/** Resolve a usable `userId`, or null when the credential is absent/invalid. */
export async function resolveCaller(c: Context, protocol: Protocol): Promise<string | null> {
  const credential = extractCredential(c, protocol);
  if (!credential) return null;

  // Gateway key: stored only as a SHA-256 digest.
  const hash = createHash("sha256").update(credential).digest("hex");
  const key = await prisma.gatewayKey.findFirst({
    where: { keyHash: hash, active: true },
    select: { userId: true, expiresAt: true },
  });
  if (key && (!key.expiresAt || key.expiresAt.getTime() >= Date.now())) {
    return key.userId;
  }

  // Dashboard JWT, so the UI can exercise these routes.
  try {
    return await authService.verifyToken(credential);
  } catch {
    return null;
  }
}

/** Middleware form: sets `userId` or short-circuits with the protocol's 401. */
export function requireCaller(protocol: Protocol) {
  return async (c: Context, next: Next) => {
    const userId = await resolveCaller(c, protocol);
    if (!userId) {
      return protocolError(c, protocol, "Missing or invalid API key.");
    }
    c.set("userId", userId);
    await next();
  };
}
