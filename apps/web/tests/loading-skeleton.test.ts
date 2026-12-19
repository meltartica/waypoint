/**
 * Route gate loading skeletons.
 *
 * The login/setup routes render an auth-card skeleton while their lazy chunk or
 * session check resolves; everything else renders the authenticated shell
 * skeleton, so neither path shows the old bare "Loading..." text.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const boot = readFileSync("apps/web/src/boot.tsx", "utf8");

describe("route loading skeleton", () => {
  test("RouteLoading branches between auth skeleton and app shell skeleton", () => {
    expect(boot).toContain('import { Skeleton } from "@/components/ui/skeleton"');
    expect(boot).toContain("function AuthLoadingSkeleton()");
    expect(boot).toContain("function AppLoadingSkeleton()");
    expect(boot).toContain('const authRoute = path === "/login" || path === "/setup"');
    expect(boot).toContain("return authRoute ? <AuthLoadingSkeleton /> : <AppLoadingSkeleton />");
    expect(boot).not.toContain("Loading...");
  });

  test("session and console checks show the skeleton instead of blank", () => {
    expect(boot).toContain('if (verdict === "checking") return <RouteLoading />;');
    const console = readFileSync("apps/web/src/console-app.tsx", "utf8");
    expect(console).toContain("if (isLoading) return <RouteLoading />;");
  });
});
