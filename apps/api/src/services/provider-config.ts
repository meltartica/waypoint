/**
 * Per-caller provider overrides: `ProviderConfig` in the schema.
 *
 * What it is for: pointing a provider at a different endpoint (a proxy, a
 * self-hosted compatible gateway, a regional host) and adding headers that
 * upstream needs (a tenant id, a routing hint). Both fields already existed in
 * the schema and the type, and **nothing read them**, so the model was dead.
 *
 * **Which user's override applies, and why that is not obvious.** Accounts are
 * instance-wide infrastructure shared by every user (`Account` says so), but
 * `ProviderConfig` is keyed by `userId`. Applying an override instance-wide would
 * let one user silently redirect everyone's traffic through their endpoint, so
 * the override is resolved for the **requesting caller** and applied as a
 * per-request overlay on the account the router picked.
 *
 * Cached because this sits on the chat path and changes only when someone edits
 * it. The cache is keyed by user, invalidated explicitly on write (so the
 * dashboard shows its own change immediately) and bounded by a TTL as a backstop
 * for the multi-replica case, where a write lands on a different process.
 */
import { prisma } from "./prisma.js";

/** A resolved overlay, ready to merge onto an adapter account. */
export interface ProviderOverride {
  endpoint: string | null;
  customHeaders: Record<string, string> | null;
}

const TTL_MS = Number(process.env.PROVIDER_CONFIG_TTL_MS ?? 30_000);
const MAX_USERS = 500;

let cache = new Map<string, { byProvider: Map<string, ProviderOverride>; at: number }>();

/** Drop the cached overrides for one user, or for everyone. */
export function invalidateProviderConfig(userId?: string): void {
  if (userId) cache.delete(userId);
  else cache = new Map();
}

/**
 * Every override this user has, keyed by provider.
 *
 * Read once per request rather than once per candidate account: a routing attempt
 * walks several accounts, and a lookup per account would turn one cache miss into
 * five.
 */
export async function providerOverridesFor(userId: string): Promise<Map<string, ProviderOverride>> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.byProvider;

  const rows = await prisma.providerConfig.findMany({
    where: { userId, active: true },
    select: { provider: true, endpoint: true, customHeaders: true },
  });

  const byProvider = new Map<string, ProviderOverride>();
  for (const row of rows) {
    byProvider.set(row.provider, {
      endpoint: row.endpoint ?? null,
      customHeaders: normaliseHeaders(row.customHeaders),
    });
  }

  // Bounded: one entry per user, and the whole map is dropped rather than grown
  // without limit. A miss costs one small query.
  if (cache.size >= MAX_USERS) cache = new Map();
  cache.set(userId, { byProvider, at: Date.now() });
  return byProvider;
}

/**
 * Headers are stored as JSON, so anything at all can be in there.
 *
 * Only string values are kept: a number or a nested object would be serialised
 * into a header by the HTTP client in a way nobody intended, and a silently
 * mangled header is worse than a dropped one.
 */
export function normaliseHeaders(stored: unknown): Record<string, string> | null {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (typeof value === "string" && key.trim() !== "") out[key.trim()] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}
