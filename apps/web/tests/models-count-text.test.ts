/**
 * Models toolbar: the catalogue count text above the list is removed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const models = readFileSync("apps/web/src/pages/Models.tsx", "utf8");

describe("models toolbar", () => {
  test("does not render the filtered/of/disabled count text", () => {
    expect(models).not.toContain("disabledCount");
    expect(models).not.toContain("{filtered.length} of {rows.length}");
    expect(models).not.toContain("disabled`}");
  });
});
