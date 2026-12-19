/**
 * The stale window mirrors the server's 10 s caches for these read-only screens:
 * a remount inside the window renders the cached data without an extra request;
 * a later focus/remount refreshes in the background while keeping the old rows.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

const hooks = readFileSync("apps/web/src/hooks/useApi.ts", "utf8");

function queryOptions(name: string): string {
  const start = hooks.indexOf(`export function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const next = hooks.indexOf("\nexport function ", start + 1);
  return hooks.slice(start, next === -1 ? undefined : next);
}

describe("browser stale-while-revalidate", () => {
  for (const name of ["useAnalytics", "useRequests", "useModelCatalog"]) {
    test(`${name} keeps data fresh for 10 s before refetching`, () => {
      expect(queryOptions(name)).toContain("staleTime: 10_000");
    });
  }
});
