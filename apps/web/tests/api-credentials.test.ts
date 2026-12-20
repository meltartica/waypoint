/*
 * Every dashboard call to `/api/...` must go through the shared axios instance.
 *
 * This was found on a `Benched accounts` card that has since been removed, but the class of
 * bug it exposed is not specific to it: that card read `HTTP 401` on every load because it
 * used a bare `fetch("/api/accounts/health")`, while the shared instance attaches the bearer
 * token from the Redux store and a bare `fetch` sends no credentials at all. The API was
 * correct the whole time, the live verification for the feature had driven the endpoint
 * directly with a token, and nothing in the build - typecheck, tests or bundle - could notice
 * a missing header. So this is a source check: the class of bug is "a call that bypasses the
 * interceptor", and that is visible in the text.
 *
 * It is not a style rule. A `fetch` that reaches a PUBLIC endpoint is fine and is why there
 * is an allowlist rather than a ban - `/health` is deliberately unauthenticated (it reports
 * process health and is defined outside the authed routers), so the page's own poll of it
 * belongs outside the instance. Anything added to this list needs the same justification.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Endpoints served WITHOUT authentication, so a bare fetch is legitimate for them. */
const PUBLIC_API_PATHS = new Set(["/api/health", "/api/healthz", "/api/data"]);

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, found);
    else if (/\.(ts|tsx)$/.test(path)) found.push(path);
  }
  return found;
}

describe("dashboard API calls carry credentials", () => {
  test("no component bypasses the axios instance for an authenticated endpoint", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles("apps/web/src")) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/fetch\(\s*["'`](\/api\/[^"'`]*)["'`]/g)) {
        const path = match[1];
        // Trailing segments and query strings still identify the endpoint.
        const endpoint = path.split("?")[0];
        if (!PUBLIC_API_PATHS.has(endpoint) && !endpoint.startsWith("/api/data/")) {
          offenders.push(`${file}: fetch("${path}")`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the interceptor is the single place the token is attached", () => {
    const source = readFileSync("apps/web/src/lib/api.ts", "utf8");
    expect(source).toContain("store.getState().auth.accessToken");
    expect(source).toContain("Authorization");
  });
});
