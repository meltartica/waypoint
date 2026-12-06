/**
 * Thinking levels: what a model advertises, reduced to what this gateway forwards.
 *
 * The rule being tested is not cosmetic. `reasoning_options` in models.dev is a list of
 * mechanisms, and two of the three carry no levels at all, so a naive "read values" pass
 * either throws on `{type: "toggle"}` or invents a level from `budget_tokens`. And the
 * levels it does find must be filtered against the chat route's enum, or the dashboard
 * advertises `xhigh` to an API that answers 400.
 */
import { describe, expect, test } from "bun:test";
import { FORWARDED_EFFORT, thinkingLevels } from "../src/services/model-thinking.js";

describe("thinking levels", () => {
  test("effort values are filtered to what the gateway forwards", () => {
    expect(
      thinkingLevels({
        reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
      }),
    ).toEqual(["low", "medium", "high", "max"]);
  });

  test("the order is weakest first, whatever the catalog used", () => {
    expect(
      thinkingLevels({ reasoning_options: [{ type: "effort", values: ["high", "low"] }] }),
    ).toEqual(["low", "high"]);
  });

  test("duplicates across options collapse", () => {
    expect(
      thinkingLevels({
        reasoning_options: [
          { type: "effort", values: ["low", "medium"] },
          { type: "effort", values: ["medium", "high"] },
        ],
      }),
    ).toEqual(["low", "medium", "high"]);
  });

  test("a toggle, a budget, or no options at all mean no levels", () => {
    expect(thinkingLevels({ reasoning_options: [{ type: "toggle" }] })).toEqual([]);
    expect(thinkingLevels({ reasoning_options: [{ type: "budget_tokens", min: 1024 }] })).toEqual([]);
    expect(thinkingLevels({ reasoning_options: [] })).toEqual([]);
    expect(thinkingLevels({ reasoning: true })).toEqual([]);
    expect(thinkingLevels(null)).toEqual([]);
    expect(thinkingLevels("a string")).toEqual([]);
  });

  test("a real catalog entry keeps its levels and ignores its budget mechanism", () => {
    expect(
      thinkingLevels({
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["low", "medium", "high", "max"] },
          { type: "budget_tokens", min: 1024 },
        ],
      }),
    ).toEqual(["low", "medium", "high", "max"]);
  });

  test("a model that advertises only dropped levels reports none rather than a lie", () => {
    expect(
      thinkingLevels({ reasoning_options: [{ type: "effort", values: ["none", "default"] }] }),
    ).toEqual([]);
  });

  test("the forwarding list is the four the chat route accepts", () => {
    expect([...FORWARDED_EFFORT]).toEqual(["low", "medium", "high", "max"]);
  });
});
