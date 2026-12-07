/**
 * A sleek cross-document move: cover the old shell, then fade the new one in. Honors reduced motion.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const boot = readFileSync("apps/web/src/boot.tsx", "utf8");
const css = readFileSync("apps/web/src/index.css", "utf8");
const layout = readFileSync("apps/web/src/components/Layout.tsx", "utf8");

describe("page transitions", () => {
  test("marks the leaving and entering documents", () => {
    expect(boot).toContain('dataset.leaving = "true"');
    expect(boot).toContain('dataset.entering = "true"');
  });

  test("animates both sides and respects reduced motion", () => {
    expect(css).toContain("@keyframes page-leave");
    expect(css).toContain("@keyframes page-enter");
    expect(css).toContain("prefers-reduced-motion: reduce");
  });

  test("fades a same-shell route change", () => {
    expect(layout).toContain('key={pathname}');
    expect(layout).toContain("animate-in fade-in-0");
  });
});
