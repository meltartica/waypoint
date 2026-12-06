/**
 * The per-model breakdown, named from the price snapshot.
 *
 * Split from `analytics.ts` for the file budget, and the seam is real: that file owns the SQL and the
 * totals, this owns the join that turns a model id into something a person recognises. The name has
 * to come from `model_prices` because models.dev ids are not display names, and a card that shows
 * `deepseek-v4-flash` beside a logo reads as a raw value rather than a model.
 */
import { prisma } from "./prisma.js";
import { PROVIDER_MAP } from "./pricing.js";

/** A row that survived naming: the name is present, which is the whole point of the filter. */
export type NamedModelRow<T> = T & { name: string };

/**
 * `rows` must already be aggregated per model id with a representative provider (`mode()`).
 *
 * One query for every name, not one per row: the dashboard asks this on every range change and a
 * per-row lookup would be N round trips for N model names.
 *
 * **Unnamed rows are dropped, and `unknown` providers with them.** An id the price snapshot has never
 * heard of has no display name and no logo, so a card titled `openai/gpt-oss-120b` reads as a bug
 * rather than as a model. `unknown` is not a provider at all - it is what `recordRequest` writes for
 * an aborted request that never reached one, and `mode()` can pick it when those outnumber the real
 * calls. Both keep their rows in `requests`: this narrows a breakdown, it does not rewrite history,
 * and the next price sync (`?type=all`) is what turns an unnamed id into a named one.
 */
export async function modelRowsWithNames<T extends { model: string; provider: string }>(
  rows: T[],
): Promise<NamedModelRow<T>[]> {
  const keys = rows
    .map((row) => {
      const mapped = PROVIDER_MAP[row.provider];
      return mapped ? `${mapped}:${row.model}` : null;
    })
    .filter((key): key is string => key !== null);

  const named = keys.length
    ? await prisma.modelPrice.findMany({
        where: {
          OR: keys.map((key) => ({
            provider: key.split(":")[0],
            model: key.slice(key.indexOf(":") + 1),
          })),
        },
        select: { provider: true, model: true, name: true },
      })
    : [];
  const index = new Map(named.map((row) => [`${row.provider}:${row.model}`, row.name]));

  return rows
    .map((row) => {
      const mapped = PROVIDER_MAP[row.provider];
      return { ...row, name: (mapped ? index.get(`${mapped}:${row.model}`) : null) ?? "" };
    })
    // A named, real provider is the only kind a card can show; see the note above.
    .filter((row): row is NamedModelRow<T> => row.name !== "" && row.provider !== "unknown");
}
