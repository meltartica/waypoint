/**
 * Setting values: how one is written, and whether one is acceptable.
 *
 * Split from the registry so the registry can stay a declaration. `instance-settings.ts` owns
 * `SETTINGS` and the snapshot; this file owns the rules, which are the part with tests.
 *
 * Bounds are enforced rather than clamped: silently turning a mistyped `100000` minutes into the
 * maximum would leave the operator believing they had set what they typed. That is the invariant
 * this file protects, and a stored value that no longer validates falls back to its declared
 * default rather than to a guess.
 *
 * The `SettingDefinition` import is type-only on purpose - this module must not participate in
 * the registry's import graph at runtime, because the registry imports ITS functions.
 */

import type { SettingDefinition } from "./instance-settings.js";

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;
const DURATION_UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * A duration as milliseconds.
 *
 * Also accepts a bare number, because JSON from a dashboard form arrives as a number and
 * "60000" and "60s" meaning different things depending on the caller would be a trap.
 */
export function durationToMs(value: string | number | boolean, fallback: number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "boolean") return fallback;
  const match = DURATION_PATTERN.exec(String(value).trim());
  if (!match) return fallback;
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  const ms = amount * (DURATION_UNIT_MS[unit] ?? 1);
  return Number.isFinite(ms) ? ms : fallback;
}

/** The duration units, longest first, so a millisecond count can be shown in the largest one that fits. */
const DURATION_UNITS: ReadonlyArray<readonly [string, number]> = [
  ["d", 86_400_000],
  ["h", 3_600_000],
  ["m", 60_000],
  ["s", 1_000],
  ["ms", 1],
];

/**
 * A millisecond count in the largest unit that divides it exactly.
 *
 * Bounds are stored in milliseconds, so without this a rejected value comes back as
 * "Must be at most 2592000000" - a number the reader has to divide by 86.4 million before it
 * means anything. As "30d" it says what it means.
 */
export function formatDuration(ms: number): string {
  for (const [unit, factor] of DURATION_UNITS) {
    if (ms >= factor && ms % factor === 0) return `${ms / factor}${unit}`;
  }
  return `${ms}ms`;
}

/** A setting's declared value. A function default is called, so an env-seeded default stays live. */
export function defaultValueOf(definition: SettingDefinition): string | number | boolean {
  return typeof definition.default === "function" ? definition.default() : definition.default;
}

export type CheckedSetting = { ok: true; value: string | number | boolean } | { ok: false; message: string };

/**
 * Whether a candidate is an acceptable value for a setting.
 *
 * A `choice` is validated against the values it declared, which is also what makes the stored
 * row trustworthy: the dashboard offers a list, and anything else is rejected here rather than
 * reaching a reader that would fall back to "off" and lose the operator's intent silently.
 */
export function validateSetting(definition: SettingDefinition, raw: unknown): CheckedSetting {
  if (definition.type === "boolean") {
    if (typeof raw !== "boolean") return { ok: false, message: "Expected true or false." };
    return { ok: true, value: raw };
  }
  if (definition.type === "choice") {
    const allowed = definition.options?.map((option) => option.value) ?? [];
    if (typeof raw !== "string" || !allowed.includes(raw)) {
      return { ok: false, message: `Expected one of: ${allowed.join(", ")}.` };
    }
    return { ok: true, value: raw };
  }
  if (definition.type === "string") {
    if (typeof raw !== "string") return { ok: false, message: "Expected text." };
    return { ok: true, value: raw };
  }

  // Both `duration` and `number` are numeric with bounds; they differ in how the value is
  // written and read back, not in what is valid.
  const numeric = definition.type === "duration" ? durationToMs(raw as string | number, NaN) : Number(raw);
  if (!Number.isFinite(numeric)) {
    return {
      ok: false,
      message: definition.type === "duration" ? "Expected a duration like 30s, 15m, 24h or 7d." : "Expected a number.",
    };
  }
  // A duration is reported back in the unit a person writes it in, not in milliseconds.
  const bound = (value: number) => (definition.type === "duration" ? formatDuration(value) : String(value));
  if (definition.min !== undefined && numeric < definition.min) {
    return { ok: false, message: `Must be at least ${bound(definition.min)}.` };
  }
  if (definition.max !== undefined && numeric > definition.max) {
    return { ok: false, message: `Must be at most ${bound(definition.max)}.` };
  }
  return { ok: true, value: numeric };
}
