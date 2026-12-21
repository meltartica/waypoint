//! Provider pages reuse the shared skeletons, edit-loading rows, and put the View
//! filter check mark on the right like the request date filter.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const providers = readFileSync("apps/web/src/pages/Providers.tsx", "utf8");
const detail = readFileSync("apps/web/src/pages/ProviderDetail.tsx", "utf8");
const skeletons = readFileSync("apps/web/src/components/page-skeletons.tsx", "utf8");

describe("provider page loading and filters", () => {
  test("Providers uses the shared list skeleton and right-side checkbox items", () => {
    expect(providers).toContain('import { ProvidersListSkeleton } from "@/components/page-skeletons"');
    expect(providers).toContain("<ProvidersListSkeleton />");
    expect(providers).toContain("<DropdownMenuCheckboxItem");
    expect(providers).not.toContain('import { Check,');
    expect(skeletons).toContain("export function ProvidersListSkeleton()");
    expect(skeletons).toContain("export function ProvidersSkeleton()");
  });

  test("ProviderDetail uses the detail skeleton and models loading rows", () => {
    expect(detail).toContain('import { ProviderDetailSkeleton } from "@/components/page-skeletons"');
    expect(detail).toContain("if (isLoading) return <ProviderDetailSkeleton />");
    expect(detail).toContain("loading ? (");
    expect(detail).toContain("Skeleton className=\"size-6 shrink-0 rounded-md\"");
    expect(skeletons).toContain("export function ProviderDetailSkeleton()");
  });
});
