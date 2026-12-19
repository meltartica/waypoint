/**
 * UI polish regressions: desktop/mobile theme controls, provider/account layouts,
 * MCP scroll areas and spacing, bulk-add copy, webhook event names and role copy.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(path, "utf8");

describe("UI polish batch", () => {
  test("provider models card no longer collapses and bulk-add drops old copy", () => {
    const provider = read("apps/web/src/pages/ProviderDetail.tsx");
    const bulk = read("apps/web/src/components/bulk-add-accounts-dialog.tsx");
    expect(provider).not.toContain("useFillHeight({ fill: 0.12");
    expect(provider).toContain('viewportClassName="max-h-[min(40rem,65dvh)]"');
    expect(bulk).not.toContain("Leave empty to create accounts without keys");
    expect(bulk).not.toContain("One account per line.");
    expect(bulk).toContain("min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0");
  });

  test("MCP surfaces use shadcn ScrollArea with a gutter and dynamic Type column", () => {
    const sheet = read("apps/web/src/components/mcp-tools-sheet.tsx");
    const dialog = read("apps/web/src/components/mcp-server-dialog.tsx");
    for (const source of [sheet, dialog]) {
      expect(source).toContain('ScrollArea className="min-h-0 pr-3"');
      expect(source).toContain('grid-rows-[minmax(0,1fr)]');
      expect(source).not.toContain("overflow-y-auto px-4 pt-3");
    }
    expect(dialog).toContain("grid-cols-[auto_minmax(0,1fr)] gap-2");
  });

  test("webhook event labels are humanized and the list scrolls in a ScrollArea", () => {
    const webhooks = read("apps/web/src/pages/Webhooks.tsx");
    for (const label of [
      "Request refused",
      "Request failed",
      "Account quarantined",
      "Budget threshold",
      "Credential expiring",
    ]) {
      expect(webhooks).toContain(label);
    }
    expect(webhooks).toContain("eventLabel(event.type)");
    expect(webhooks).toContain("ScrollArea");
    expect(webhooks).not.toContain("overflow-y-auto");
  });

  test("sidebar puts analysis pages under Analysis, renames Audit, and badges profile role", () => {
    const sidebar = read("apps/web/src/components/app-sidebar.tsx");
    const layout = read("apps/web/src/components/console-layout.tsx");
    const nav = read("apps/web/src/components/nav-user.tsx");
    expect(sidebar).toContain('label: "Analysis"');
    const analysis = sidebar.slice(sidebar.indexOf('label: "Analysis"'), sidebar.indexOf('label: "Admin"'));
    for (const title of ['"Requests"', '"Errors"', '"Speed Test"', '"Audit"']) {
      expect(analysis).toContain(`title: ${title}`);
    }
    expect(sidebar).not.toContain('title: "Audit log"');
    expect(layout).toContain('"/audit": "Audit"');
    expect(layout).not.toContain('"/audit": "Audit log"');
    expect(nav).toContain('rounded-xl border border-border bg-card');
    expect(nav).toContain("me?.roleLabel");
    expect(nav).toContain("{roleBadge}");
    expect(nav).toContain('min-w-0 items-center gap-1.5');
  });

  test("role wildcard explanation and old settings copy/cards are gone", () => {
    const users = read("apps/web/src/pages/Users.tsx");
    const routing = read("apps/web/src/components/routing-card.tsx");
    expect(users).not.toContain("wildcard permission");
    expect(users).not.toContain("Every badge is active");
    expect(routing).not.toContain("A number is set on the account itself");
    expect(routing).not.toContain("priorityAccounts");
    expect(routing).toContain("Retries per account");
  });
});
