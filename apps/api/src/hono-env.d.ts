/**
 * Hono context variables set by middleware.
 *
 * Without this augmentation `c.get("userId")` fails to typecheck with
 * "Argument of type '"userId"' is not assignable to parameter of type 'never'",
 * because Hono's `ContextVariableMap` is empty by default. Declaring the keys
 * once here fixes every route rather than casting at each call site.
 *
 * The `import type` is required: it makes this file a module, so
 * `declare module "hono"` AUGMENTS the package instead of replacing its types
 * (without it, every `import ... from "hono"` breaks).
 */
import type { Hono } from "hono";

declare module "hono" {
  interface ContextVariableMap {
    /** Set by authMiddleware / requireCaller — the authenticated user. */
    userId: string;
    /** Set by authMiddleware — the role's `name` ("admin", "operator", …). For display only. */
    role: string;
    /**
     * Set by `authMiddleware` — the session row this request's token belongs to, or
     * null when the token carries no `sessionId` claim (minted before session
     * records existed, or the record could not be written).
     *
     * Read by `GET /account/sessions` to decide which row is "this device". Null
     * must render as "none is current" rather than falling back to the newest row:
     * a guess is wrong exactly when two sign-ins are close together, which is when
     * the label matters.
     */
    sessionId?: string | null;
    /**
     * Set by authMiddleware — the permission keys the user's role grants, or
     * `["*"]` for the wildcard. **Authorisation reads this, never `role`.**
     */
    permissions: string[];
    /**
     * Set by `requireCaller` when the request was authenticated with a
     * `GatewayKey` that has `mcpDefault` on.
     *
     * Lets a stock OpenAI-compatible client use MCP tools without sending the
     * `mcp: true` extension it does not know about. Absent for dashboard JWTs
     * and for keys without the flag, which is why it is optional rather than
     * defaulted — "not requested" and "requested off" are different states.
     */
    mcpDefault?: boolean;
    /**
     * Set by `requireCaller` for attribution on the `requests` row: which gateway
     * key made the call. Null for a dashboard JWT, which has no key behind it.
     *
     * These are read through `callerOf(c)` rather than at each call site, so a
     * route cannot forget one and write a silently NULL column.
     */
    gatewayKeyId?: string | null;
    gatewayKeyPrefix?: string | null;
    /**
     * Set by `requireCaller` — the caller's address, for the request log only.
     *
     * Behind the compose stack this is nginx's `X-Real-IP`, so it is the real
     * client. A caller that reaches the API port directly can set that header
     * itself, so this is **evidence, not an authorisation input**.
     */
    clientIp?: string | null;
    /** Set by `requireCaller` — the caller's `User-Agent`, for the request log. */
    userAgent?: string | null;
    /**
     * Set by `requireCaller` from `GatewayKey.noLog`. `providerService` writes **no
     * `requests` row at all** when this is true — the switch says "no log", not
     * "a row with the interesting fields blanked".
     */
    noLog?: boolean;
    /**
     * Set by `requireCaller` from `GatewayKey.allowedConnections` - the providers
     * this key may route to, or `"all"`. Enforced on the routing pool.
     */
    allowedConnections?: unknown;
    /**
     * Set by `requireCaller` from `GatewayKey.autoResolve` - prefer the provider a
     * model id is native to when several can serve it.
     */
    autoResolve?: boolean;
    /**
     * Set by `requireCaller` from `GatewayKey.configManage` - this key may reach
     * the configuration API surfaces, in addition to the owner's permission.
     */
    configManage?: boolean;
    /**
     * Set by equireCaller from the caller's USER row - the tenant whose account pool
     * they may route through (T3-4b). Absent or null means every account.
     */
    tenantId?: string | null;
    /**
     * Set by `auditFrom` when a handler has described its own change, so
     * `auditMutations` does not add a coarse duplicate for the same request.
     */
    audited?: boolean;
  }
}

export type { Hono };
