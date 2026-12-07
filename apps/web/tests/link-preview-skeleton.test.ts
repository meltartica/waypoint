/**
 * A hover card opens with a skeleton, not an empty shell.
 *
 * The preview is fetched on open, so the first paint has no image, icon or title. Both the citation
 * card and the source-row card render the same placeholder blocks until that request answers.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const card = readFileSync("apps/web/src/components/link-preview.tsx", "utf8");
const chat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");

describe("the link preview card", () => {
  test("exposes the query's loading state", () => {
    expect(card).toContain("loading: isLoading");
  });

  test("shows the skeleton in both card variants", () => {
    expect(card).toContain("<LinkPreviewSkeleton actions />");
    expect(chat).toContain('<Skeleton className="aspect-[16/9] w-full rounded-md" />');
  });
});
