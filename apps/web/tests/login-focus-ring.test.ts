/**
 * The password field folds in and out with an overflow-hidden grid row; the
 * focus ring needs breathing room inside that clip box or its top/bottom edge
 * is cut off.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

describe("login password focus ring", () => {
  test("password field clip box pads the ring without changing layout", () => {
    const form = readFileSync("apps/web/src/components/login-form.tsx", "utf8");
    expect(form).toContain("min-h-0 overflow-hidden -m-1 p-1");
  });
});
