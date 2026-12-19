/**
 * The stored `allowedModels` JSON shapes, in one place for the dashboard.
 *
 *   - `"all"`                              unrestricted (also empty selection)
 *   - `string[]`                           whitelist of routable model ids
 *   - `{ mode: "deny", models: string[] }` blacklist of routable model ids
 *
 * The form edits a policy pair `(mode, models)` and writes back the compatible
 * shape: an empty selection becomes `"all"` instead of storing an empty list.
 */

export type AllowedModels = "all" | string[] | { mode: "deny"; models: string[] }
export type ModelPolicyMode = "allow" | "deny"

export interface ModelPolicy {
  mode: ModelPolicyMode
  models: string[]
}

function cleanIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))]
}

export function readModelPolicy(stored: unknown): ModelPolicy {
  if (Array.isArray(stored)) return { mode: "allow", models: cleanIds(stored) }
  if (stored && typeof stored === "object" && (stored as { mode?: unknown }).mode === "deny") {
    return { mode: "deny", models: cleanIds((stored as { models?: unknown }).models) }
  }
  return { mode: "allow", models: [] }
}

export function writeModelPolicy(mode: ModelPolicyMode, models: unknown): AllowedModels {
  const ids = cleanIds(models)
  if (ids.length === 0) return "all"
  return mode === "deny" ? { mode: "deny", models: ids } : ids
}

export function describeModelPolicy(stored: unknown): string {
  const policy = readModelPolicy(stored)
  if (policy.models.length === 0) return "All"
  return policy.mode === "deny" ? `${policy.models.length} blocked` : `${policy.models.length} allowed`
}
