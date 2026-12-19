/**
 * Model aliases: a stable name a client can send instead of a provider's model id.
 *
 * The problem this solves is not convenience. A coding agent, a dashboard or a
 * prompt library pins a model id in its own configuration, and every one of those
 * copies has to be edited when the id changes - or when the operator wants traffic to
 * move to a different model or provider. An alias makes that one server-side edit.
 *
 * ## Resolution happens in the provider service, once
 *
 * Every protocol surface funnels through `providerService.chat/chatStream`, so
 * resolving there means OpenAI, Anthropic, Gemini, Ollama and Responses all get
 * aliases with no per-route code. The alternative - resolving in each route -
 * is the same "a new surface forgets it" shape as the decorative controls.
 *
 * ## What is stored, and what is deliberately not
 *
 * An alias resolves to a **target model id** and, optionally, a **provider pin**. The
 * pin is the part that makes this worth having for routing: `fast` can mean "this
 * model, on this provider", so the client neither knows nor chooses the provider.
 *
 * Resolution is NOT recursive. An alias whose target is another alias is rejected on
 * write rather than followed, because a cycle would be a routing deadlock and a
 * silent one at that.
 *
 * ## Stored in `system_settings`
 *
 * A JSON array under one key, like the routing settings and the instance cap: the
 * list is small, read on the request path and written rarely, and one atomic
 * replacement avoids a half-applied rename. It is cached with a short TTL and
 * invalidated by the writer.
 */
import { prisma } from "./prisma.js";

export interface ModelAlias {
  alias: string;
  /** The real model id this resolves to. */
  target: string;
  /** Optional: send to this provider only. */
  provider?: string | null;
  description?: string | null;
  enabled: boolean;
}

const SETTING_KEY = "model.aliases";
const MAX_ALIASES = 200;

/**
 * Validation shared by the route and the reader.
 *
 * A malformed stored value is ignored rather than fatal: refusing every request
 * because one alias row is wrong would turn a configuration typo into an outage,
 * and the alias page shows what was actually stored.
 */
export function parseAliases(stored: unknown): ModelAlias[] {
  let value: unknown = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];

  const out: ModelAlias[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const alias = typeof row.alias === "string" ? row.alias.trim() : "";
    const target = typeof row.target === "string" ? row.target.trim() : "";
    if (!alias || !target) continue;
    const lower = alias.toLowerCase();
    // First wins, so a duplicate cannot silently shadow the earlier entry.
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push({
      alias,
      target,
      provider: typeof row.provider === "string" && row.provider.trim() !== "" ? row.provider.trim() : null,
      description: typeof row.description === "string" ? row.description : null,
      // Absent means enabled: an alias that exists should resolve, and requiring a
      // second flag to make it work would be a trap.
      enabled: row.enabled !== false,
    });
    if (out.length >= MAX_ALIASES) break;
  }
  return out;
}

const TTL_MS = Number(process.env.MODEL_ALIAS_TTL_MS ?? 10_000);
let cached: { aliases: Map<string, ModelAlias>; at: number } | null = null;
let revision = 0;

/** Bumped on every alias write so derived response caches can key on it. */
export function modelAliasRevision(): number {
  return revision;
}

function index(aliases: ModelAlias[]): Map<string, ModelAlias> {
  return new Map(aliases.map((a) => [a.alias.toLowerCase(), a]));
}

export function invalidateModelAliases(): void {
  revision++;
  cached = null;
}

/** The alias table, keyed case-insensitively. */
export async function aliasIndex(): Promise<Map<string, ModelAlias>> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.aliases;
  const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
  const aliases = index(parseAliases(row?.value ?? null));
  cached = { aliases, at: Date.now() };
  return aliases;
}

export async function getAliases(): Promise<ModelAlias[]> {
  const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
  return parseAliases(row?.value ?? null);
}

export async function setAliases(stored: unknown): Promise<ModelAlias[]> {
  const aliases = parseAliases(stored);
  await prisma.systemSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value: aliases as unknown as object },
    update: { value: aliases as unknown as object },
  });
  invalidateModelAliases();
  return aliases;
}

/**
 * What a client's model string actually means.
 *
 * Returns `null` when the string is not an alias, which is the common case - so the
 * caller pays one in-memory map lookup and no database work.
 */
export function resolveAliasFrom(index: Map<string, ModelAlias>, model: string): ModelAlias | null {
  const found = index.get(model.toLowerCase());
  return found && found.enabled ? found : null;
}

/**
 * Validate a proposed list, returning a human-readable error or null.
 *
 * Two rules worth stating, because both are silent failures otherwise:
 *
 *  - **No self-reference and no chain.** `{alias: "fast", target: "fast"}` would
 *    resolve to itself and route nowhere; pointing at another alias would require
 *    following it, and a cycle between two aliases would deadlock without an error.
 *  - **The alias must not collide with a real model id.** If it does, which one wins
 *    depends on the order of a lookup the operator cannot see; the id is the more
 *    specific thing, so the alias is refused instead.
 */
export function validateAliases(aliases: ModelAlias[], knownModels: string[]): string | null {
  const names = new Set(aliases.map((a) => a.alias.toLowerCase()));
  const models = new Set(knownModels.map((m) => m.toLowerCase()));
  for (const alias of aliases) {
    if (names.has(alias.target.toLowerCase())) {
      return `"${alias.alias}" points at "${alias.target}", which is another alias. An alias must resolve to a real model id: chains and cycles are not followed.`;
    }
    if (models.has(alias.alias.toLowerCase())) {
      return `"${alias.alias}" is also a real model id. Rename the alias, so it is unambiguous which one a request means.`;
    }
  }
  return null;
}
