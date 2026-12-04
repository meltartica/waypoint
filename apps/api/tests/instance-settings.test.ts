/*
 * Instance settings: the rules that keep a bad value from becoming a bad gateway.
 *
 * These are the checks that matter because the values come from a form and land in a table
 * that a request reads. Three properties, each of which was a real failure mode:
 *
 *   1. A duration means what it says. `24h` and `86400000` are the same setting written two
 *      ways, and reading one as the other is off by a factor of 3.6 million.
 *   2. Bounds REJECT rather than clamp. Silently capping a mistyped value leaves the
 *      operator believing they set something they did not.
 *   3. An unknown key is refused, so a typo cannot create a row that nothing will ever read
 *      while the operator waits for an effect.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";

const { SETTINGS, durationToMs, formatDuration, validateSetting } = await import("../src/services/instance-settings.js");

describe("durations", () => {
  test("each suffix means what it says", () => {
    expect(durationToMs("500ms", 0)).toBe(500);
    expect(durationToMs("30s", 0)).toBe(30_000);
    expect(durationToMs("15m", 0)).toBe(900_000);
    expect(durationToMs("24h", 0)).toBe(86_400_000);
    expect(durationToMs("7d", 0)).toBe(604_800_000);
  });

  test("a bare number is milliseconds, but a bare number in a JSON body is a number", () => {
    // A form can send either, and they must not disagree.
    expect(durationToMs("60000", 0)).toBe(60_000);
    expect(durationToMs(60_000, 0)).toBe(60_000);
  });

  test("nonsense falls back rather than becoming NaN or zero", () => {
    // NaN in a timeout means a timer that never fires the way anyone expects.
    expect(durationToMs("soon", 1_234)).toBe(1_234);
    expect(durationToMs("", 1_234)).toBe(1_234);
    expect(durationToMs("24x", 1_234)).toBe(1_234);
    expect(durationToMs(Number.NaN, 1_234)).toBe(1_234);
  });

  test("a millisecond bound is shown in the largest unit that divides it exactly", () => {
    expect(formatDuration(2_592_000_000)).toBe("30d");
    expect(formatDuration(604_800_000)).toBe("7d");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(900_000)).toBe("15m");
    expect(formatDuration(1_500)).toBe("1500ms");
    expect(formatDuration(0)).toBe("0ms");
  });
});

describe("validation", () => {
  const ttl = SETTINGS["auth.accessTokenTtl"];
  const retries = SETTINGS["webSearch.maxResults"];

  test("a value inside the bounds is accepted, in either notation", () => {
    expect(validateSetting(ttl, "12h")).toEqual({ ok: true, value: 43_200_000 });
    expect(validateSetting(ttl, "1d").ok).toBe(true);
  });

  test("a value outside the bounds is REJECTED, never clamped", () => {
    // Clamping would leave the operator believing the value they typed is in force.
    const tooBig = validateSetting(retries, 99);
    expect(tooBig.ok).toBe(false);
    const tooSmall = validateSetting(ttl, "0ms");
    expect(tooSmall.ok).toBe(false);
  });

  test("the rejection names the bound the way the setting is written, not in milliseconds", () => {
    // "Must be at most 2592000000" is technically true and useless to read.
    const overMax = validateSetting(ttl, "9999d");
    expect(overMax).toEqual({ ok: false, message: "Must be at most 30d." });
    const underMin = validateSetting(ttl, "0ms");
    expect(underMin).toEqual({ ok: false, message: "Must be at least 1h." });
    // A plain number setting keeps its number.
    const count = validateSetting(retries, 99);
    expect(count).toEqual({ ok: false, message: "Must be at most 50." });
  });

  test("a non-numeric value is refused with a message a form can show", () => {
    const result = validateSetting(retries, "lots");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("number");
  });

  test("a boolean setting takes only booleans", () => {
    const bool = { key: "x", type: "boolean" as const, label: "", group: "", description: "", default: false };
    expect(validateSetting(bool, true).ok).toBe(true);
    expect(validateSetting(bool, "true").ok).toBe(false);
  });
});

describe("the registry itself", () => {
  test("every definition is complete and its default passes its own validation", () => {
    /*
     * A default that fails its own rule is a setting that is broken out of the box, and
     * nothing else would catch it: the fallback path is only exercised when a row is
     * absent, which is the state every fresh install starts in.
     */
    for (const [key, definition] of Object.entries(SETTINGS)) {
      expect(definition.key).toBe(key);
      expect(definition.label.length).toBeGreaterThan(0);
      expect(definition.group.length).toBeGreaterThan(0);
      expect(definition.description.length).toBeGreaterThan(0);
      const value = typeof definition.default === "function" ? definition.default() : definition.default;
      const checked = validateSetting(definition, value);
      expect({ key, ok: checked.ok }).toEqual({ key, ok: true });
    }
  });

  test("bounds are ordered, so min can never exceed max", () => {
    for (const definition of Object.values(SETTINGS)) {
      if (definition.min !== undefined && definition.max !== undefined) {
        expect({ key: definition.key, ordered: definition.min <= definition.max }).toEqual({ key: definition.key, ordered: true });
      }
    }
  });
});

describe("choice settings", () => {
  const humanCheck = SETTINGS["auth.humanCheck"];

  test("the human check offers every mode the proxy can actually run", () => {
    // The list is the contract between the select, the validator and the verify path: a mode
    // here with no branch there is a control that renders and does nothing.
    expect(humanCheck.type).toBe("choice");
    expect(humanCheck.options?.map(option => option.value)).toEqual(["off", "cap-local", "cap-remote", "turnstile"]);
    for (const option of humanCheck.options ?? []) expect(option.label.length).toBeGreaterThan(0);
  });

  test("an unlisted mode is refused and the message names the alternatives", () => {
    // A free string would store "turnstle" happily and disable the check without a word.
    expect(validateSetting(humanCheck, "turnstle")).toEqual({
      ok: false,
      message: "Expected one of: off, cap-local, cap-remote, turnstile.",
    });
    expect(validateSetting(humanCheck, true).ok).toBe(false);
  });

  test("every listed mode passes its own validation", () => {
    for (const option of humanCheck.options ?? []) expect(validateSetting(humanCheck, option.value).ok).toBe(true);
  });
});
