/**
 * Request detail drawer: headers and client location are now captured, the
 * duplicate title/status block is gone, and the "Not recorded" copy is removed.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

const panel = readFileSync("apps/web/src/components/request-detail-panel.tsx", "utf8");
const row = readFileSync("apps/web/src/lib/request-row.ts", "utf8");

describe("request detail panel", () => {
  test("shows captured metadata instead of a Not recorded section", () => {
    expect(panel).not.toContain("Not recorded");
    expect(panel).toContain("Client location");
    expect(panel).toContain("Request headers");
    expect(panel).toContain("Response headers");
    expect(panel).toContain("No headers recorded.");
  });

  test("does not repeat the drawer title or HTTP status", () => {
    expect(panel).not.toContain('label="HTTP status"');
    expect(panel).not.toContain("modelLabel");
  });

  test("includes metadata in the JSON export and row type", () => {
    expect(panel).toContain("requestHeaders: req.requestHeaders ?? null");
    expect(panel).toContain("responseHeaders: req.responseHeaders ?? null");
    expect(panel).toContain("clientLocation: req.clientLocation ?? null");
    expect(row).toContain("requestHeaders?: Record<string, string> | null");
    expect(row).toContain("responseHeaders?: Record<string, string> | null");
    expect(row).toContain("clientLocation?: string | null");
  });

  test("requests drawer uses the shared ScrollArea with an offset right gutter", () => {
    const requests = readFileSync("apps/web/src/pages/Requests.tsx", "utf8");
    expect(requests).toContain('from "@/components/ui/scroll-area"');
    expect(requests).toContain('className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5" data-slot="request-detail"');
    expect(requests).not.toContain('className="min-h-0 pr-3"');
    expect(requests).toContain('className="max-h-[85dvh] gap-0 p-0 sm:max-w-xl"');
    expect(requests).not.toContain("overflow-y-auto");
    expect(panel).not.toContain('data-slot="request-detail"');
  });

  test("request and response header blocks use a shadcn ScrollArea instead of a native scrollbar", () => {
    expect(panel).toContain('from "@/components/ui/scroll-area"');
    expect(panel).toContain('viewportStyle={{ maxHeight: "15rem" }}');
    expect(panel).toContain('className="-ms-1 -me-2.5 min-w-0" viewportClassName="ps-1 pe-2.5"');
    expect(panel).not.toContain("overflow-y-auto");
    expect(panel).not.toContain("overflow-y-scroll");
    expect(panel).not.toContain("pr-2.5");
  });
});
