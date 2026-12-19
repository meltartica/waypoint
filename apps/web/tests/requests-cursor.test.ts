/**
 * Request-log paging URLs and the screen's support for both API shapes.
 *
 * The Rust API speaks cursors; the shipped TypeScript API speaks page numbers. The screen
 * detects which payload arrived and keeps legacy page navigation when cursor fields are
 * absent, while Dashboard's page=1 call keeps its old shape.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { isCursorRequestPage, requestsPath } from "../src/hooks/useApi";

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

  test("legacy responses without cursor fields keep page navigation", () => {
    const legacy = { items: [], total: 60, page: 2, pageSize: 25 };
    expect(isCursorRequestPage(legacy)).toBe(false);
    expect(isCursorRequestPage(undefined)).toBe(false);
  });

  test("Rust responses with cursor fields use cursor history", () => {
    const first = {
      items: [],
      total: 60,
      totalCapped: false,
      page: 1,
      pageSize: 25,
      nextCursor: "v1.o.1.req-1",
      prevCursor: null,
    };
    expect(isCursorRequestPage(first)).toBe(true);
    expect(isCursorRequestPage({ items: [], total: 1, nextCursor: null })).toBe(true);
  });

  test("Requests detects both shapes and resets page and cursor on range change", () => {
    const page = source("src/pages/Requests.tsx");
    expect(page).toContain("isCursorRequestPage(data)");
    expect(page).toContain("nextCursor");
    expect(page).toContain("setCursors([])");
    expect(page).toContain("setPage(1)");
    expect(page).toContain("Math.ceil(total / PAGE_SIZE)");
    expect(page).toContain("Page ${activePage} of ${pages}");
    expect(page).toContain("!hasPrev || isFetching");
  });

  test("Dashboard still asks for the fixed first 200", () => {
    const dashboard = source("src/pages/Dashboard.tsx");
    expect(dashboard).toContain("useRequests(range, 1, 200)");
  });
});
