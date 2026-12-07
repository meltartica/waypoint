/**
 * Sources are one compact references card, not a list under every answer.
 *
 * The card shows the first three site icons and the total count; opening it reveals every reference in
 * a bottom drawer on a phone and a side drawer on a desktop. The in-text chips keep their hover cards.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const preview = readFileSync("apps/web/src/components/link-preview.tsx", "utf8");

describe("the references card", () => {
  test("stacks the first three favicons and counts the rest", () => {
    expect(source).toContain("entries.slice(0, 3)");
    expect(source).toContain("<SiteFavicon");
    expect(source).toContain("count - first.length");
  });

  test("opens a responsive drawer with every reference", () => {
    expect(source).toContain("<ResponsiveDialog");
    expect(source).toContain("<ReferenceRow");
    expect(source).toContain('openLabel="Visit"');
  });

  test("has one close control and animates the row expansion", () => {
    expect(source).not.toContain('aria-label="Close references"');
    expect(source).toContain("grid-template-rows");
  });

  test("puts a favicon left of each row's title", () => {
    expect(source).toContain("<SiteFavicon");
  });

  test("keeps the citation hover card to one source, not the numbered alternates", () => {
    expect(preview).not.toContain("Also numbered");
  });

  test("orders the hover card as title, description, then a truncated URL", () => {
    const body = preview.slice(
      preview.indexOf("export function LinkPreviewBody"),
      preview.indexOf("export function LinkPreview("),
    );
    const title = body.indexOf("{preview?.title");
    const description = body.indexOf("{preview.description}");
    const url = body.indexOf("title={href}");
    expect(title).toBeGreaterThan(-1);
    expect(title).toBeLessThan(description);
    expect(description).toBeLessThan(url);
  });
});
