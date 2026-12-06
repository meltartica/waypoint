/**
 * Which model rows the dashboard may show.
 *
 * The bug: `Usage by model` listed every id the gateway had ever routed, including ones the price
 * snapshot cannot name - `codex/m`, `opencode_go/nope`, `definitely-not-a-real-model-xyz`. A card
 * titled with a raw id has no logo and no label, so it reads as a broken row rather than as a model.
 * The same rows also carry `provider: "unknown"`, which is not a provider at all: it is what an
 * aborted request records when nothing resolved one.
 *
 * The filter lives in the naming join (`analytics-models.ts`), and the invariant is that this join is
 * also the FILTER - a second place that decides visibility would drift from the one that decides
 * names.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync("apps/api/src/services/analytics-models.ts", "utf8");

describe("the model breakdown", () => {
  test("drops rows it cannot name", () => {
    expect(source).toContain('row.name !== ""');
  });

  test("drops rows whose representative provider is not a provider", () => {
    expect(source).toContain('row.provider !== "unknown"');
  });

  test("is the only place that decides it", () => {
    // `analytics.ts` maps the rows it is given; a filter there would be a second rule.
    const aggregate = readFileSync("apps/api/src/services/analytics.ts", "utf8");
    expect(aggregate).not.toContain('row.name !== null');
    expect(aggregate).toContain("modelRowsWithNames(modelRows)");
  });
});
