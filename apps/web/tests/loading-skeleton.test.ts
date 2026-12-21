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
    expect(boot).toContain('import { AppLoadingSkeleton } from "@/components/app-loading-skeleton"');
    expect(boot).toContain("function AuthLoadingSkeleton()");
    expect(boot).toContain('const authRoute = path === "/login" || path === "/setup"');
    expect(boot).toContain(
      "return authRoute ? <AuthLoadingSkeleton /> : <AppLoadingSkeleton path={path} chat={chat} />;",
    );
    expect(boot).not.toContain("Loading...");
  });

  test("app shell loading skeleton is page-specific, including console routes", () => {
    const shell = readFileSync("apps/web/src/components/app-loading-skeleton.tsx", "utf8");
    expect(shell).toContain("function ConsoleBodySkeleton({ path }");
    for (const page of ["RequestsSkeleton", "AuditSkeleton", "ModelsSkeleton", "MemberRowsSkeleton", "ErrorsSkeleton", "WebhooksSkeleton", "McpCardsSkeleton", "QuotaCardsSkeleton", "SettingsSkeleton", "ProvidersSkeleton", "ProviderDetailSkeleton", "GatewayKeyCardsSkeleton", "ChatLoadingSkeleton"]) {
      expect(shell).toContain(page)
    }
  });

  test("session and console checks show the skeleton instead of blank", () => {
    expect(boot).toContain('if (verdict === "checking") return <RouteLoading />;');
    const console = readFileSync("apps/web/src/console-app.tsx", "utf8");
    expect(console).toContain('if (verdict === "checking" || (verdict === "in" && isLoading)) return <RouteLoading />;');
    expect(console).toContain("const consolePage = (element: React.ReactNode)");
    expect(console).toContain("<Suspense fallback={<ConsolePageFallback />}>{element}</Suspense>");
    expect(console).toContain("import ConsoleLayout from \"./components/console-layout\"");
  });

  test("chat history, page, and shell share dedicated chat skeletons", () => {
    const skeletons = readFileSync("apps/web/src/components/chat-skeletons.tsx", "utf8");
    const history = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");
    const page = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
    const shell = readFileSync("apps/web/src/components/app-loading-skeleton.tsx", "utf8");
    expect(skeletons).toContain("export function ChatHistorySkeleton()");
    expect(skeletons).toContain("export function ChatPageSkeleton()");
    expect(skeletons).toContain("export function ChatShellSkeleton()");
    expect(history).toContain("<ChatHistorySkeleton />");
    expect(page).toContain("return <ChatPageSkeleton />");
    expect(shell).toContain("return <ChatShellSkeleton />");
    expect(skeletons).not.toContain("Array.from({ length: 8 })");
  });
});
