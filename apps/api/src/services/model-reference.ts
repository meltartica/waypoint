/**
 * Model names a client sends: an alias, or a provider-qualified model id.
 *
 * Gateways that front several providers publish ids as `<provider>/<model>` so a
 * client can tell collisions apart and match the public models.dev catalog by
 * prefix. OpenCode's gateway discovery sends the id it listed back verbatim, and
 * resolves the display name and limits from the catalog the prefix names. A bare
 * id stays valid too, and an existing Groq id such as `openai/gpt-oss-20b` stays
 * bare unless a provider-qualified reading names a configured account.
 */
import type { ChatRequest } from "@waypoint/types";
import { PROVIDER_SPECS } from "@waypoint/adapters";
import { prisma } from "./prisma.js";
import { aliasIndex, resolveAliasFrom, type ModelAlias } from "./model-aliases.js";
import { PROVIDER_MAP } from "./pricing.js";

type Scope = { tenantId?: string | null };

const PREFIX_PROVIDERS = new Map<string, string[]>();
for (const spec of PROVIDER_SPECS) {
  for (const prefix of new Set([spec.id, spec.modelsDevId].filter((value): value is string => Boolean(value)))) {
    const key = prefix.toLowerCase();
    const list = PREFIX_PROVIDERS.get(key) ?? [];
    if (!list.includes(spec.id)) list.push(spec.id);
    PREFIX_PROVIDERS.set(key, list);
  }
}

/** The id `/v1/models` publishes: a models.dev catalog prefix plus the upstream model id. */
export function providerQualifiedId(provider: string, model: string): string {
  return `${PROVIDER_MAP[provider] ?? provider}/${model}`;
}

export interface QualifiedReference {
  prefix: string;
  raw: string;
  providers: string[];
}

/** Split `<provider>/<model>` when the prefix names a configured provider catalog. */
export function parseQualifiedModel(model: string): QualifiedReference | null {
  const slash = model.indexOf("/");
  if (slash <= 0 || model.startsWith("@")) return null;
  const prefix = model.slice(0, slash).toLowerCase();
  const providers = PREFIX_PROVIDERS.get(prefix);
  if (!providers || providers.length === 0) return null;
  const raw = model.slice(slash + 1);
  return raw ? { prefix, raw, providers } : null;
}

export interface ResolvedModelReference<T extends ChatRequest> {
  request: T;
  alias: ModelAlias | null;
  pinnedProviders: string[];
}

/**
 * What a client's model string actually means.
 *
 * An alias wins and keeps its provider pin. Otherwise a qualified id is stripped
 * only when one of the candidate providers has an active account listing that raw
 * model, so a bare id that happens to contain a slash (`openai/gpt-oss-20b` on
 * Groq) is never misread as one.
 */
export async function resolveModelReference<T extends ChatRequest>(
  request: T,
  scope: Scope = {},
): Promise<ResolvedModelReference<T>> {
  const index = await aliasIndex();
  const found = resolveAliasFrom(index, request.model);
  if (found) {
    return {
      request: { ...request, model: found.target },
      alias: found,
      pinnedProviders: found.provider ? [found.provider] : [],
    };
  }
  const qualified = parseQualifiedModel(request.model);
  if (!qualified) return { request, alias: null, pinnedProviders: [] };
  const rows = await prisma.account.findMany({
    where: {
      active: true,
      provider: { in: qualified.providers },
      ...(scope.tenantId ? { OR: [{ tenantId: scope.tenantId }, { tenantId: null }] } : {}),
    },
    select: { provider: true, models: true },
  });
  const pinnedProviders = [
    ...new Set(
      rows
        .filter((row) => Array.isArray(row.models) && (row.models as unknown[]).includes(qualified.raw))
        .map((row) => row.provider),
    ),
  ];
  if (pinnedProviders.length === 0) return { request, alias: null, pinnedProviders: [] };
  return {
    request: { ...request, model: qualified.raw },
    alias: null,
    pinnedProviders,
  };
}
