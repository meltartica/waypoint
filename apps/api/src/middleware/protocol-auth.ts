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
  return (await resolveCallerDetail(c, protocol))?.userId ?? null;
}

/**
 * Who is calling, and with which credential.
 *
 * The credential's *identity* is needed as well as its owner: the request log
 * attributes each row to the gateway key that made the call, which is impossible
 * once the key has been reduced to a bare `userId`. A dashboard JWT has no
 * `GatewayKey` behind it, so `gatewayKeyId`/`gatewayKeyPrefix` stay null there.
 */
export interface CallerIdentity {
  userId: string;
  gatewayKeyId: string | null;
  gatewayKeyPrefix: string | null;
  /**
   * The key opted out of logging. `providerService` writes **no `requests` row
   * at all** for such a call — not a row with blanked fields, which would still
   * leave a timestamp, a token count and a cost behind.
   */
  noLog: boolean;
  /**
   * The key carries `mcpDefault`, so requests through it use MCP tools without
   * sending the `mcp: true` extension a stock OpenAI client does not know about.
   */
  mcpDefault: boolean;
}

/** Resolve the caller and the credential they presented, or null when invalid. */
export async function resolveCallerDetail(
  c: Context,
  protocol: Protocol,
): Promise<CallerIdentity | null> {
  const credential = extractCredential(c, protocol);
  if (!credential) return null;

  // Gateway key: stored only as a SHA-256 digest. `noLog` rides along so the
  // caller can suppress the usage row entirely — see `providerService`.
  const hash = createHash("sha256").update(credential).digest("hex");
  const key = await prisma.gatewayKey.findFirst({
    where: { keyHash: hash, active: true },
    select: { id: true, userId: true, keyPrefix: true, expiresAt: true, noLog: true, mcpDefault: true },
  });
  if (key && (!key.expiresAt || key.expiresAt.getTime() >= Date.now())) {
    return {
      userId: key.userId,
      gatewayKeyId: key.id,
      gatewayKeyPrefix: key.keyPrefix,
      noLog: key.noLog,
      mcpDefault: key.mcpDefault,
    };
  }

  // Dashboard JWT, so the UI can exercise these routes.
  try {
    return {
      userId: await authService.verifyToken(credential),
      gatewayKeyId: null,
      gatewayKeyPrefix: null,
      noLog: false,
      // A JWT has no key behind it, so nothing implies MCP.
      mcpDefault: false,
    };
  } catch {
    return null;
  }
}

/** Middleware form: sets `userId` or short-circuits with the protocol's 401. */
export function requireCaller(protocol: Protocol) {
  return async (c: Context, next: Next) => {
    const identity = await resolveCallerDetail(c, protocol);
    if (!identity) {
      return protocolError(c, protocol, "Missing or invalid API key.");
    }
    c.set("userId", identity.userId);

    /*
     * Resolve the role's permissions, exactly as `authMiddleware` does.
     *
     * Without this, `may(c, …)` and `requirePermission(…)` read an EMPTY array
     * for every gateway-key request and therefore deny it. That silently broke
     * the MCP gate: a key authenticated fine, then every `mcp.invoke` check
     * failed, so `mcpDefault` could never take effect on any protocol surface.
     *
     * Resolved per request rather than carried on the key, so a role edit takes
     * effect immediately rather than when the key is next reissued.
     */
    const user = await prisma.user.findUnique({
      where: { id: identity.userId },
      select: { role: { select: { name: true, permissions: true } } },
    });
    c.set("role", user?.role?.name ?? "viewer");
    c.set("permissions", user?.role?.permissions ?? []);

    /*
     * Only set when TRUE. Leaving it undefined for a false value keeps "no key
     * implied MCP" distinguishable from an explicit false, and means a route can
     * treat `undefined` as "the request decides".
     */
    if (identity.mcpDefault) c.set("mcpDefault", true);
    await next();
  };
}
