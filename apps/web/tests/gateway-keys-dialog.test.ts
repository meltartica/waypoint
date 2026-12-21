/**
 * Gateway key dialog structure and model-policy form helpers.
 *
 * Source guard for the compact ResponsiveDialog: one ScrollArea body, fixed footer,
 * no composer-like manual model entry, and the filler copy that was removed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { describeModelPolicy, readModelPolicy, writeModelPolicy } from "../src/lib/gateway-key-models";

const source = () => readFileSync("apps/web/src/pages/GatewayKeys.tsx", "utf8");

describe("gateway key dialog source", () => {
  test("uses the compact responsive dialog with one scrollable body and fixed footer", () => {
    const page = source();
    expect(page).toContain('import { ScrollArea } from "@/components/ui/scroll-area"');
    expect(page).toContain('className="sm:max-w-lg"');
    expect(page).toContain("<ResponsiveDialog open={dialogOpen} onOpenChange={setDialogOpen}>");
    expect(page).not.toContain("snapPoints={[0.92]}");
    expect(page).toContain('className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)]');
    expect(page).toContain('className="-ms-1 -me-3 min-h-0 min-w-0 flex-1"');
    expect(page).toContain('viewportClassName="ps-1 pe-3"');
    expect(page).toContain('viewportStyle={{ overflowX: "hidden" }}');
    expect(page).toContain("<ResponsiveDialogFooter>");
    expect(page).toContain('form="gateway-key-form"');
    expect(page).not.toContain("showCloseButton={false}");
    expect(page).not.toContain("max-h-[85dvh] gap-0 p-0");
    expect(page).not.toContain("min-h-0 min-w-0 pr-3");
    expect(page).not.toContain("bg-muted/30 px-3 py-2.5");
    expect(page).not.toContain("FieldSeparator");
    expect(page).not.toContain("w-[calc(100%-2rem)]");
  });

  test("model restriction is a policy dropdown fed by the model catalog", () => {
    const page = source();
    expect(page).toContain("useRoutableModels()");
    expect(page).toContain("<DropdownMenuCheckboxItem");
    expect(page).toContain("<ProviderIcon");
    expect(page).toContain("{option.label}");
    expect(page).not.toContain("{id}</span>");
    expect(page).toContain("Whitelist");
    expect(page).toContain("Blacklist");
    expect(page).not.toContain("allowedModelsList");
    expect(page).not.toContain("gpt-4, claude-3-opus, gemini-pro");
  });

  test("filler copy is gone", () => {
    const page = source();
    expect(page).not.toContain("The key stops working after this moment");
    expect(page).not.toContain("Choose descriptive name");
    expect(page).not.toContain("This key can access all available models.");
    expect(page).not.toContain("This key can use any active connection.");
    expect(page).not.toContain("Comma-separated model ids");
    expect(page).not.toContain("Enable or disable this API key.");
  });
});

describe("gateway key model policy helpers", () => {
  test("reads legacy arrays and deny objects into a policy pair", () => {
    expect(readModelPolicy("all")).toEqual({ mode: "allow", models: [] });
    expect(readModelPolicy(["a", "b"])).toEqual({ mode: "allow", models: ["a", "b"] });
    expect(readModelPolicy({ mode: "deny", models: ["a"] })).toEqual({ mode: "deny", models: ["a"] });
  });

  test("writes empty selections back as all and keeps deny shape", () => {
    expect(writeModelPolicy("allow", [])).toBe("all");
    expect(writeModelPolicy("deny", [])).toBe("all");
    expect(writeModelPolicy("allow", ["a", "a"])).toEqual(["a"]);
    expect(writeModelPolicy("deny", ["a", "b"])).toEqual({ mode: "deny", models: ["a", "b"] });
  });

  test("describes all, whitelist and blacklist for the key card", () => {
    expect(describeModelPolicy("all")).toBe("All");
    expect(describeModelPolicy(["a", "b"])).toBe("2 allowed");
    expect(describeModelPolicy({ mode: "deny", models: ["a"] })).toBe("1 blocked");
  });
});
