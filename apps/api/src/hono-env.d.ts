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
  }
}

export type { Hono };
