/**
 * The Errors page mirrors an outcome-status view: request outcomes grouped by
 * HTTP status over time and as responsive status cards.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { outcomeCategory, statusLabel } from "../../api/src/services/request-outcomes.js";

const page = readFileSync("apps/web/src/pages/Errors.tsx", "utf8");
const service = readFileSync("apps/api/src/services/request-outcomes.ts", "utf8");
const skeleton = readFileSync("apps/web/src/components/page-skeletons.tsx", "utf8");
const hook = readFileSync("apps/web/src/hooks/useApi.ts", "utf8");
const app = readFileSync("apps/web/src/console-app.tsx", "utf8");
const api = readFileSync("apps/api/src/routes/tokens.ts", "utf8");

describe("Errors page", () => {
  test("classifies request outcomes and labels every status code", () => {
    expect(outcomeCategory(200, "streamed")).toBe("succeeded");
    expect(outcomeCategory(429, "failed")).toBe("rejected");
    expect(outcomeCategory(503, "failed")).toBe("failed");
    expect(outcomeCategory(499, "client_abort")).toBe("cancelled");
    expect(statusLabel(200)).toBe("OK");
    expect(statusLabel(201)).toBe("Created");
    expect(statusLabel(202)).toBe("Accepted");
    expect(statusLabel(204)).toBe("No content");
    expect(statusLabel(301)).toBe("Moved permanently");
    expect(statusLabel(302)).toBe("Found");
    expect(statusLabel(304)).toBe("Not modified");
    expect(statusLabel(429)).toBe("Rate limited");
    expect(statusLabel(503)).toBe("Unavailable");
    expect(statusLabel(418)).toBe("HTTP 418");
  });

  test("keeps one status row per effective code sorted ascending", () => {
    expect(service).not.toContain('category === "succeeded" ? "succeeded"');
    expect(service).toContain("const key = String(code);");
    expect(service).toContain("label: statusLabel(code)");
    expect(service).toContain("statuses.sort((a, b) => a.code - b.code");
    expect(hook).toContain("code: number;");
  });

  test("renders status cards with vertical tone bars instead of a circular table", () => {
    expect(page).toContain("grid grid-cols-2 gap-2 sm:grid-cols-2 sm:gap-3 lg:grid-cols-3");
    expect(page).toContain("text-lg font-semibold leading-none tabular-nums sm:text-2xl");
    expect(page).toContain("p-3 sm:gap-3 sm:p-4");
    expect(page).toContain("{status.code}");
    expect(page).toContain("{status.label}");
    expect(page).toContain("{status.category}");
    expect(page).toContain("w-0.5 shrink-0 rounded-full ${TONES[status.category]}");
    expect(page).toContain("<OutcomeRail series={data?.series ?? []} unit={unit} />");
    expect(page).not.toContain("recharts");
    expect(page).not.toContain("h-3 w-0.5 shrink-0 rounded-full ${TONES[category]}");
    expect(page).not.toContain("grid-cols-[1fr_auto_auto]");
    expect(page).not.toContain("<span>Status</span>");
    expect(page).not.toContain("size-2 shrink-0 rounded-full");
    expect(skeleton).not.toContain("grid-cols-[1fr_5rem_4rem]");
  });

  test("page is routed in the console and backed by /tokens/outcomes", () => {
    expect(app).toContain('path="errors"');
    expect(api).toContain('tokenRoutes.get("/outcomes"');
    expect(page).not.toContain("Request outcomes by HTTP status for up to 30 days.");
    expect(page).not.toContain("SectionHeader");
    expect(page).not.toContain("stackId=\"outcomes\"");
    expect(page).toContain("OutcomeRail");
    expect(page).not.toContain("placeholderData: keepPreviousData");
    expect(hook).toContain('queryKey: ["outcomes", range]');
  });
});
