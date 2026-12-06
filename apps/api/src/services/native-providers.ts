/**
 * Which providers a model id is NATIVE to.
 *
 * Also on the chat path, so it is cached here rather than rebuilt: `routing.autoResolve` asks it
 * per request, and the answer changes only when prices or accounts are synced.
 *
 * Every waypoint provider that bills through a models.dev id counts, not one: the mapping is
 * many-to-one (`openai` and `codex` both bill as `openai`), so a single-value reverse lookup
 * attributed an OpenAI model to `codex` alone and made a genuinely native OpenAI account look
 * non-native.
 *
 * Bounded: an unbounded map keyed by model id would be a leak with a nice name, and the entries
 * are tiny, so a plain size cap with a reset is enough.
 */
import { prisma } from "./prisma.js";
import { waypointProvidersFor } from "./pricing.js";

const NATIVE_TTL_MS = Number(process.env.MODEL_NATIVE_TTL_MS ?? 60_000);
const NATIVE_MAX_ENTRIES = 2_000;

let nativeCache = new Map<string, { providers: Set<string>; at: number }>();

/** Drop the native-provider cache. Called with the catalog invalidation. */
export function dropNativeProviderCache(): void {
  nativeCache = new Map();
}

export async function nativeProvidersForModel(model: string): Promise<Set<string>> {
  const hit = nativeCache.get(model);
  if (hit && Date.now() - hit.at < NATIVE_TTL_MS) return hit.providers;

  const rows = await prisma.modelPrice.findMany({
    where: { model, NOT: { source: { startsWith: "provider" } } },
    select: { provider: true },
  });

  const providers = new Set<string>();
  for (const row of rows) {
    /*
     * EVERY waypoint provider that bills through this models.dev id, not one: the
     * mapping is many-to-one (`openai` and `codex` both bill as `openai`), so a
     * single-value reverse lookup attributed an OpenAI model to `codex` alone and
     * made a genuinely native OpenAI account look non-native.
     */
    for (const waypoint of waypointProvidersFor(row.provider)) providers.add(waypoint);
  }

  if (nativeCache.size >= NATIVE_MAX_ENTRIES) nativeCache = new Map();
  nativeCache.set(model, { providers, at: Date.now() });
  return providers;
}
