/**
 * On phones Configured/Personal provider sections use the same compact rows
 * as the A–Z catalogue tail, so the first groups do not take more vertical
 * space than the rest of the provider list.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const providers = readFileSync("apps/web/src/pages/Providers.tsx", "utf8");

describe("mobile provider cards", () => {
  test("Configured/Personal collapse into the A–Z compact row on mobile", () => {
    expect(providers).toContain("function ProviderCompactRow");
    expect(providers).toContain("max-md:grid-cols-1!");
    expect(providers).toContain("md:hidden");
    expect(providers).toContain('className="hidden h-full md:block"');
    expect(providers).toContain("<ProviderCompactRow");
    expect(providers).toContain('return (\n    <div className="h-full">');
    expect(providers).toContain("{/*\n            Configured first:");
    expect(providers).not.toContain("\n          /*\n            Configured first:");
  });
});
