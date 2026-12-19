/**
 * Status monitoring rules: five-minute request outcomes, policy refusals excluded,
 * slow starts/stream failures counted, provider top-six paid models, incidents.
 */
import { describe, expect, test } from "bun:test";
import {
  buildIncidents,
  classifyOutcomeRows,
  isFreeModel,
  isOutcomeFailure,
  isPolicyRefusal,
  isSlowStart,
  toPublicState,
  topModelsByProvider,
  worstState,
} from "../src/services/status-monitor.js";

describe("request outcome health", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    status: "success",
    statusCode: 200,
    outcome: "success",
    error: null,
    streamRequested: true,
    ttftMs: 120,
    ...over,
  });

  test("counts genuine failures and slow starts, excludes policy refusals/aborts", () => {
    expect(isOutcomeFailure(row({ status: "failed", error: "provider 500" }))).toBe(true);
    expect(isOutcomeFailure(row({ status: "failed", error: "Exceeded budget" }))).toBe(false);
    expect(isOutcomeFailure(row({ status: "failed", outcome: "client_abort", statusCode: 499 }))).toBe(false);
    expect(isPolicyRefusal(row({ status: "failed", error: "Usage limit reached for this account" }))).toBe(true);
    expect(isSlowStart(row({ ttftMs: 20_000 }))).toBe(true);
    expect(isSlowStart(row({ ttftMs: 8_000 }))).toBe(false);
    expect(isSlowStart(row({ streamRequested: false, ttftMs: 20_000 }))).toBe(false);

    const summary = classifyOutcomeRows([
      row(),
      row(),
      row({ status: "failed", error: "stream dropped partway" }),
      row({ ttftMs: 19_000 }),
      row({ status: "failed", error: "Rate limit exceeded for this API key" }),
      row({ status: "failed", outcome: "client_abort", statusCode: 499 }),
    ]);
    expect(summary.total).toBe(4);
    expect(summary.failures).toBe(1);
    expect(summary.slowStarts).toBe(1);
    expect(summary.excluded).toBe(2);
    expect(summary.status).toBe("degraded");
  });

  test("majority failures become down and empty windows are unknown", () => {
    const failed = Array.from({ length: 4 }, () => row({ status: "failed", error: "500" }));
    expect(classifyOutcomeRows(failed).status).toBe("down");
    expect(classifyOutcomeRows([]).status).toBe("unknown");
    expect(classifyOutcomeRows([row(), row()]).status).toBe("ok");
    expect(toPublicState("unknown")).toBe("no_data");
    expect(toPublicState("down")).toBe("outage");
    expect(worstState(["ok", "unknown", "degraded"])).toBe("degraded");
  });
});

describe("provider plans and incidents", () => {
  test("keeps six most-used paid models per provider and drops free models", () => {
    expect(isFreeModel("deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeModel("DeepSeek V4.1 Flash 1214 Free")).toBe(true);
    expect(isFreeModel("gpt-4o")).toBe(false);
    const rows = Array.from({ length: 8 }, (_, index) => ({
      provider: "opencode_go",
      model: `paid-${index}`,
      requests: 100 - index,
    }));
    rows.push({ provider: "opencode_go", model: "free-1-free", requests: 999 });
    const plans = topModelsByProvider(rows);
    expect(plans).toHaveLength(1);
    expect(plans[0].models).toHaveLength(6);
    expect(plans[0].models.map((m) => m.model)).toEqual([
      "paid-0",
      "paid-1",
      "paid-2",
      "paid-3",
      "paid-4",
      "paid-5",
    ]);
  });

  test("groups degraded/down samples into incidents with active or resolved end", () => {
    const base = {
      consoleStatus: "ok",
      chatStatus: "ok",
      apiStatus: "ok",
      dbStatus: "ok",
      inferenceStatus: "ok",
      outcomeStatus: "ok",
    };
    const t = (min: number) => new Date(Date.UTC(2026, 0, 1, 0, min));
    const incidents = buildIncidents([
      { ...base, createdAt: t(0) },
      { ...base, createdAt: t(1), consoleStatus: "down", inferenceStatus: "degraded" },
      { ...base, createdAt: t(2), consoleStatus: "down" },
      { ...base, createdAt: t(20) },
      { ...base, createdAt: t(30), inferenceStatus: "degraded" },
    ]);
    expect(incidents).toHaveLength(2);
    expect(incidents[0]).toMatchObject({ status: "outage", affectedServices: ["console", "inference"] });
    expect(incidents[0].startedAt).toBe(t(1).toISOString());
    expect(incidents[0].resolvedAt).toBe(t(2).toISOString());
    expect(incidents[1].resolvedAt).toBeNull();
  });
});
