/**
 * The Errors page mirrors an outcome-status view: request outcomes grouped by
 * HTTP status over time and as a status/share table.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { outcomeCategory, statusLabel } from "../../api/src/services/request-outcomes.js";

const page = readFileSync("apps/web/src/pages/Errors.tsx", "utf8");
const hook = readFileSync("apps/web/src/hooks/useApi.ts", "utf8");
const app = readFileSync("apps/web/src/console-app.tsx", "utf8");
const api = readFileSync("apps/api/src/routes/tokens.ts", "utf8");

describe("Errors page", () => {
  test("classifies request outcomes for the status table", () => {
    expect(outcomeCategory(200, "streamed")).toBe("succeeded");
    expect(outcomeCategory(429, "failed")).toBe("rejected");
    expect(outcomeCategory(503, "failed")).toBe("failed");
    expect(outcomeCategory(499, "client_abort")).toBe("cancelled");
    expect(statusLabel(429)).toBe("Rate limited");
    expect(statusLabel(503)).toBe("Unavailable");
    expect(statusLabel(418)).toBe("Other errors");
  });

  test("page is routed in the console and backed by /tokens/outcomes", () => {
    expect(app).toContain('path="errors"');
    expect(api).toContain('tokenRoutes.get("/outcomes"');
    expect(page).toContain("Request outcomes by HTTP status for up to 30 days.");
    expect(page).toContain("stackId=\"outcomes\"");
    expect(page).not.toContain("placeholderData: keepPreviousData");
    expect(hook).toContain('queryKey: ["outcomes", range]');
  });
});
