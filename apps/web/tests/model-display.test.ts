/**
 * Model display helpers and Free badge placement across list, sheet and provider cards.
 * Also checks the bulk-add dialogue copy and form wiring stay intact.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { splitFreeName } from "../src/lib/model-display";

describe("splitFreeName", () => {
  test("strips a trailing Free word and flags it", () => {
    expect(splitFreeName("DeepSeek V4.1 Flash 1214 Free")).toEqual({
      name: "DeepSeek V4.1 Flash 1214",
      free: true,
    });
    expect(splitFreeName("SubQ Savant 1.4 FRee")).toEqual({
      name: "SubQ Savant 1.4",
      free: true,
    });
  });

  test("leaves other names and bare Free untouched", () => {
    expect(splitFreeName("GPT-5")).toEqual({ name: "GPT-5", free: false });
    expect(splitFreeName("Free")).toEqual({ name: "Free", free: false });
    expect(splitFreeName("Freedom")).toEqual({ name: "Freedom", free: false });
  });
});

describe("display regressions", () => {
  test("ProviderDetail models list has a usable bounded height", () => {
    const source = readFileSync("apps/web/src/pages/ProviderDetail.tsx", "utf8");
    expect(source).not.toContain("fill: 0.12");
    expect(source).not.toContain("useFillHeight");
    expect(source).toContain('viewportClassName="max-h-[min(40rem,65dvh)]"');
    expect(source).toContain("splitFreeName");
  });

  test("model detail sheet uses icon+label capabilities and capital Free", () => {
    const source = readFileSync("apps/web/src/components/model-detail-sheet.tsx", "utf8");
    expect(source).toContain("modelCapabilities");
    expect(source).toContain("Thinking:");
    expect(source).toContain('return "Free"');
    expect(source).toContain("splitFreeName");
    expect(source).not.toContain('return "free"');
  });

  test("Models list scrolls through the shadcn ScrollArea", () => {
    const source = readFileSync("apps/web/src/components/model-list.tsx", "utf8");
    expect(source).toContain('from "@/components/ui/scroll-area"');
    expect(source).toContain('<ScrollArea className="min-h-0 flex-1" viewportClassName="pe-2.5">');
    expect(source).not.toContain('<div className="min-h-0 flex-1 overflow-y-auto">');
  });

  test("request detail header cards are bounded inside a ScrollArea", () => {
    const panel = readFileSync("apps/web/src/components/request-detail-panel.tsx", "utf8");
    expect(panel).toContain('from "@/components/ui/scroll-area"');
    expect(panel).toContain('viewportStyle={{ maxHeight: "15rem" }}');
    expect(panel).toContain('<HeaderBlock title="Request headers"');
    expect(panel).toContain('<HeaderBlock title="Response headers"');
    expect(panel).not.toContain("overflow-y-auto");
  });

  test("bulk add dialog drops helper copy and pins submit in footer", () => {
    const source = readFileSync("apps/web/src/components/bulk-add-accounts-dialog.tsx", "utf8");
    expect(source).not.toContain(
      "Leave empty to create accounts without keys and fill them in later.",
    );
    expect(source).not.toContain("One account per line.");
    expect(source).toContain(
      "overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0",
    );
    expect(source).toContain("ResponsiveDialogFooter");
    expect(source).toContain('form="bulk-add-accounts-form"');
  });

  test("webhooks events use ScrollArea and humanized labels", () => {
    const source = readFileSync("apps/web/src/pages/Webhooks.tsx", "utf8");
    expect(source).toContain('from "@/components/ui/scroll-area"');
    expect(source).not.toContain("max-h-64 space-y-1 overflow-y-auto");
    expect(source).not.toContain("{event.type}</span>");
    for (const label of [
      "Request refused",
      "Request failed",
      "Account quarantined",
      "Budget threshold",
      "Credential expiring",
    ]) {
      expect(source).toContain(label);
    }
  });
});
