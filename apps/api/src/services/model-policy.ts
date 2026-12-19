/**
 * What a gateway key's `allowedModels` column means, in one place.
 *
 * The column is JSON and has three valid shapes:
 *   - `"all"` (or absent)   -> unrestricted
 *   - `string[]`            -> whitelist of routable ids (legacy shape, still written)
 *   - `{ mode: "deny", models: string[] }` -> blacklist of routable ids
 *
 * An empty list in either mode means "no restriction", because a key whose model
 * access is switched on and left empty is how the dashboard resets to all models.
 * A malformed stored value is also unrestricted: a typo in one row must not take
 * the whole gateway down. Callers use `parseModelPolicy` once per request and pass
 * the result to `modelAllowedByPolicy`.
 */

export type ModelAccessPolicy =
  | { mode: "allow"; models: string[] }
  | { mode: "deny"; models: string[] };

function cleanIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
}

export function parseModelPolicy(stored: unknown): ModelAccessPolicy | null {
  if (Array.isArray(stored)) {
    const models = cleanIds(stored);
    return models.length > 0 ? { mode: "allow", models } : null;
  }
  if (!stored || typeof stored !== "object") return null;
  const raw = stored as { mode?: unknown; models?: unknown };
  if (raw.mode !== "deny") return null;
  const models = cleanIds(raw.models);
  return models.length > 0 ? { mode: "deny", models } : null;
}

/**
 * Whether `requested` may route under `policy`. Both the requested id and the
 * resolved alias target are checked, so neither an alias named in the policy nor
 * an alias pointing at a listed model can slip past a blacklist or whitelist.
 */
export function modelAllowedByPolicy(
  policy: ModelAccessPolicy | null,
  requested: string,
  resolvedTarget: string | null = null,
): boolean {
  if (!policy) return true;
  const names = resolvedTarget && resolvedTarget !== requested ? [requested, resolvedTarget] : [requested];
  const listed = names.some((name) => policy.models.includes(name));
  return policy.mode === "deny" ? !listed : listed;
}
