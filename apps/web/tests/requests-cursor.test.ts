/**
 * Request-log paging URLs and the screen's cursor-based infinite loading.
 *
 * The Rust API speaks cursors; the list endpoint returns keyset pages keyed by
 * `nextCursor`, and the Requests screen loads further pages through `useInfiniteQuery`.
 * The legacy TypeScript API has been retired.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { nextRequestPageParam, requestsPath } from "../src/hooks/useApi";

const source = (file: string) => readFileSync(`apps/web/${file}`, "utf8");

describe("request log paging", () => {
  test("first page keeps the legacy page parameter", () => {
    const path = requestsPath("days", 1, 25);
    expect(path).toContain("range=days");
    expect(path).toContain("pageSize=25");
    expect(path).toContain("page=1");
    expect(path).not.toContain("cursor=");
  });

  test("a cursor page sends the opaque cursor and no legacy page", () => {
    const path = requestsPath("hours", 1, 25, "v1.o.123.req-1");
    expect(path).toContain("cursor=v1.o.123.req-1");
    expect(path).not.toContain("page=");
  });

  test("legacy page responses advance until total", () => {
    expect(
      nextRequestPageParam({ total: 62, page: 1, pageSize: 25 }, { page: 1 }, 25),
    ).toEqual({ page: 2 });
    expect(
      nextRequestPageParam({ total: 62, page: 3, pageSize: 25 }, { page: 3 }, 25),
    ).toBeUndefined();
  });

  test("cursor responses advance by nextCursor and stop at null", () => {
    expect(
      nextRequestPageParam({ nextCursor: "v1.o.1.req-1" }, { page: 1 }, 25),
    ).toEqual({ page: 2, cursor: "v1.o.1.req-1" });
    expect(nextRequestPageParam({ nextCursor: null }, { page: 2 }, 25)).toBeUndefined();
  });

  test("Requests uses cursor infinite loading with a Show more button", () => {
    const page = source("src/pages/Requests.tsx");
    expect(page).toContain("useInfiniteQuery");
    expect(page).toContain("fetchNextPage");
    expect(page).toContain("hasNextPage");
    expect(page).toContain("isFetchingNextPage");
    expect(page).toContain("nextRequestPageParam");
    expect(page).toContain("nextCursor");
    expect(page).toContain("Show more");
    expect(page).toContain("<ArrowRight");
    expect(page).toContain("<RequestsSkeleton");
    expect(page).not.toContain("Previous");
    expect(page).not.toContain("Next</Button>");
    expect(page).not.toContain("Page ${");
    expect(page).not.toContain("models.dev price");
    expect(page).not.toContain("cursorMode");
    expect(page).not.toContain("setCursors");
    expect(page).not.toContain("setPage");
  });

  test("Dashboard still asks for the fixed first 200", () => {
    const dashboard = source("src/pages/Dashboard.tsx");
    expect(dashboard).toContain("useRequests(range, 1, 200)");
  });
});
