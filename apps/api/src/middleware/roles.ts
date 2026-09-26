import type { Context, Next } from "hono";
import { hasPermission, WILDCARD } from "@waypoint/types";

/**
 * Permission enforcement.
 *
 * The server checks **permissions**, never role names. A role is just a named
 * bundle of these keys, so an operator can invent "Billing viewer" or "ML
 * engineer" and the routes need no change — which is what makes roles
 * customizable without the checks becoming arbitrary.
 *
 * The catalog lives in `@waypoint/types` so the API and the dashboard share one
 * definition.
 */

/** The permissions `authMiddleware` resolved for this request. */
function granted(c: Context): string[] {
  return (c.get("permissions") as string[] | undefined) ?? [];
}

/** Rejects the request unless it holds `required`. */
export function requirePermission(required: string) {
  return async (c: Context, next: Next) => {
    const permissions = granted(c);
    if (!hasPermission(permissions, required)) {
      return c.json(
        {
          success: false,
          error: {
            code: "FORBIDDEN",
            message: `Missing permission: ${required}`,
          },
        },
        403,
      );
    }
    await next();
  };
}

/** Rejects unless it holds **at least one** of `required`. */
export function requireAnyPermission(required: string[]) {
  return async (c: Context, next: Next) => {
    const permissions = granted(c);
    if (!(permissions.includes(WILDCARD) || required.some((r) => hasPermission(permissions, r)))) {
      return c.json(
        {
          success: false,
          error: {
            code: "FORBIDDEN",
            message: `Missing permission: one of ${required.join(", ")}`,
          },
        },
        403,
      );
    }
    await next();
  };
}

/**
 * Hides a field from a response based on a permission, rather than rejecting the
 * whole request.
 *
 * Some data is a *column* on an otherwise-allowed response — the cross-user
 * usage breakdown is the example: a viewer may read their own usage, and the
 * per-user split is simply omitted. Rejecting the request would make the page
 * unusable instead of degraded.
 */
export function may(c: Context, permission: string): boolean {
  return hasPermission(granted(c), permission);
}
