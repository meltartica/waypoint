/**
 * The thinking levels a model advertises, reduced to the ones this gateway forwards.
 *
 * models.dev's `reasoning_options` is a list of MECHANISMS, not a list of levels:
 *
 *   { "type": "effort", "values": ["low", "medium", "high"] }
 *   { "type": "toggle" }                       // thinking on/off, no levels
 *   { "type": "budget_tokens", "min": 1024 }   // a token budget, not a level
 *
 * Only `effort` has levels, and only some of those survive the gateway: the chat route
 * accepts `low | medium | high | max`. models.dev also lists `none`, `xhigh` and
 * `default`, which this gateway drops before the request reaches the provider - so
 * showing them would be advertising a knob that does nothing.
 *
 * Lives outside `routes/models-admin.ts` so it can be tested without a database or a
 * Hono context; a filtering rule this easy to get wrong should have a test.
 */

/** Mirrors the `reasoning_effort` enum on `POST /v1/chat/completions`. */
export const FORWARDED_EFFORT = ["low", "medium", "high", "max"] as const;

/** The order levels are displayed in: weakest first, whatever order the catalog used. */
const ORDER = new Map<string, number>(FORWARDED_EFFORT.map((level, index) => [level, index]));

function isEffortOption(value: unknown): value is { type: string; values: unknown[] } {
  if (!value || typeof value !== "object") return false;
  const option = value as { type?: unknown; values?: unknown };
  return option.type === "effort" && Array.isArray(option.values);
}

/**
 * The usable levels, deduped and ordered weakest-first.
 *
 * An empty array is the honest answer for a model that reasons without levels (a
 * toggle), for one that only takes a token budget, and for one whose every advertised
 * level is filtered out. The caller keeps the `reasoning` flag to tell those apart.
 */
export function thinkingLevels(config: unknown): string[] {
  const options = (config as { reasoning_options?: unknown } | null)?.reasoning_options;
  if (!Array.isArray(options)) return [];

  const levels = options
    .filter(isEffortOption)
    .flatMap((option) => option.values.filter((v): v is string => typeof v === "string"))
    .filter((level) => ORDER.has(level));

  return [...new Set(levels)].sort((a, b) => (ORDER.get(a) ?? 0) - (ORDER.get(b) ?? 0));
}
