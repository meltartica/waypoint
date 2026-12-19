/**
 * ProviderDetail's Models card: tighter header/list spacing, a taller bounded list,
 * and one per-model control (with a menu of API/Chat switches) instead of two switches.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { surfaceState } from "../src/components/surface-menu";

const read = (path: string) => readFileSync(path, "utf8");

describe("Provider models card controls", () => {
  test("combined surface state covers all, half and none", () => {
    expect(surfaceState(true, true)).toBe("all");
    expect(surfaceState(true, false)).toBe("half");
    expect(surfaceState(false, true)).toBe("half");
    expect(surfaceState(false, false)).toBe("none");
  });

  test("models card drops the extra header gap and uses a taller bounded viewport", () => {
    const source = read("apps/web/src/pages/ProviderDetail.tsx");
    const modelsCard = source.slice(source.indexOf("function ModelsCard("));
    expect(modelsCard).not.toContain('<CardHeader className="pb-3">');
    expect(modelsCard).toContain("<CardHeader>");
    expect(modelsCard).toContain('viewportClassName="max-h-[min(40rem,65dvh)]"');
    expect(modelsCard).not.toContain("max-h-[28rem]");
    expect(modelsCard).toContain('rounded-md border px-3 py-2');
  });

  test("model rows render one SurfaceMenu and no inline Switch controls", () => {
    const source = read("apps/web/src/pages/ProviderDetail.tsx");
    const modelCard = source.slice(source.indexOf("function ModelCard("));
    expect(modelCard).toContain("<SurfaceMenu");
    expect(modelCard).toContain("onToggle={(next, surface) => onToggle(model, next, surface)}");
    expect(modelCard).not.toContain("<Switch");
    expect(modelCard).not.toContain('onToggle(model, next, "api")');
    expect(modelCard).not.toContain('onToggle(model, next, "chat")');
  });

  test("SurfaceMenu reflects combined state and exposes API/Chat switches in a dropdown", () => {
    const source = read("apps/web/src/components/surface-menu.tsx");
    expect(source).toContain("DropdownMenu");
    expect(source).toContain("surfaceState(api, chat)");
    expect(source).toContain("aria-label={label}");
    expect(source).toContain("Model access for ${name}");
    expect(source).toContain('onToggle(next, "api")');
    expect(source).toContain('onToggle(next, "chat")');
    expect(source.match(/<Switch/g)?.length).toBe(2);
    expect(source).toContain(">API<");
    expect(source).toContain(">Chat<");
  });
});
