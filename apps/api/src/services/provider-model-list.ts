/**
 * Every model one provider can serve, with its catalogue metadata and its per-surface state.
 *
 * Extracted from the route for the file budget, and it is the natural seam: the route owns the
 * permission and the envelope, this owns the join (synced ids x catalog x price names) and the
 * one invariable that makes the page usable - a model that is switched off still has to appear,
 * or its switch is unreachable and it can never be switched back on.
 */
import { PROVIDER_MAP } from "./pricing.js";
import { prisma } from "./prisma.js";
import { buildModelCatalog } from "./model-catalog.js";

export interface ProviderModelDetail {
  id: string;
  name: string;
  /** On for both surfaces. Kept because the dashboard card renders a single summary. */
  enabled: boolean;
  /** Per-surface switches: a model can be right for `/v1` and wrong for the chat sidebar. */
  api: boolean;
  chat: boolean;
  limit?: { context?: number; output?: number };
  context_length?: number;
  max_output_tokens?: number;
  pricing?: unknown;
  /** models.dev says the model can think. */
  reasoning?: boolean;
  /** Input/output modalities (text, image, audio, video, pdf). */
  modalities?: unknown;
  /**
   * models.dev's `reasoning_options`, passed through as-is: it is a list of
   * `{type:"toggle"}` / `{type:"effort", values:[...]}` entries, and the chat
   * composer turns the effort values into its thinking-level control.
   */
  reasoning_options?: unknown;
}

export async function listProviderModels(provider: string): Promise<{
  data: string[];
  details: ProviderModelDetail[];
  saved: boolean;
  error?: { code: string; message: string };
}> {
  const account = await prisma.account.findFirst({
    where: { provider, active: true },
  });

  // No credential means no list, and the caller reports that as the empty saved set rather than
  // as a 404: the page is a view of what an account can serve, not an endpoint of its own.
  if (!account) {
    return {
      data: [],
      details: [],
      saved: false,
      error: { code: "NO_ACCOUNT", message: "No active account for this provider" },
    };
  }

  // Return saved models if available.
  //
  // `data` stays a plain array of ids for existing consumers (the dashboard and
  // QuickChat both treat it as string[]). `details` carries the catalog metadata
  // per id — notably the display name and the context/output limits, which a bare
  // id cannot express. Built from the same shared catalog as /v1/models so the
  // two surfaces cannot disagree.
  //
  // Only ids the catalog knows **for this provider** are returned. A synced id
  // with no catalog entry is a placeholder — nothing can be shown or priced for
  // it — so it is filtered out of both arrays. `saved` still reports whether the
  // account has a synced list, so the UI can tell "not synced" from "synced but
  // nothing usable".
  if (account.models) {
    const ids = Array.isArray(account.models) ? (account.models as unknown[]) : [];
    const syncedIds = ids.filter((m): m is string => typeof m === "string" && m.length > 0);

    const [catalog, disabled, prices] = await Promise.all([
      // `any`: this page lists EVERY model the provider has, including the ones switched off -
      // it is where they get switched back on.
      buildModelCatalog({ surface: "any" }),
      prisma.disabledModel.findMany({ where: { provider }, select: { model: true, scope: true } }),
      prisma.modelPrice.findMany({
        where: { provider: PROVIDER_MAP[provider] ?? provider },
        select: { model: true, name: true },
      }),
    ]);
    /*
     * Two surfaces, because the card shows two switches: a model can be off for the chat picker
     * and on for `/v1`. A legacy "all" marker (or one written by the catalogue) counts as both.
     */
    const disabledApi = new Set(disabled.filter((d) => d.scope === "all" || d.scope === "api").map((d) => d.model));
    const disabledChat = new Set(disabled.filter((d) => d.scope === "all" || d.scope === "chat").map((d) => d.model));
    const disabledSet = new Set([...disabledApi, ...disabledChat]);
    const nameByModel = new Map(prices.map((p) => [p.model, p.name]));
    const byId = new Map(catalog.filter((e) => e.owned_by === provider).map((e) => [e.id, e]));

    // An explicit shape rather than the whole catalog entry: the page reads these
    // fields and nothing else, and a disabled model has no catalog entry to
    // spread (see below), so both sources have to produce the same object.
    /*
     * The union of what the account synced and what models.dev lists for this provider. The provider's
     * own `/models` does not include the ids it fronts for other vendors (Mistral serves DeepSeek and
     * Qwen ids that only models.dev knows about), and this page is where an operator looks for them.
     */
    const catalogIds = [...byId.keys()];
    const details: ProviderModelDetail[] = [...new Set([...syncedIds, ...catalogIds])]
      .map((id) => byId.get(id))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .map((entry) => {
        const config = (entry.config ?? null) as {
          reasoning?: unknown;
          reasoning_options?: unknown;
          modalities?: unknown;
        } | null;
        return {
          id: entry.id,
          name: entry.name,
          limit: entry.limit,
          context_length: entry.limit?.context,
          max_output_tokens: entry.limit?.output,
          pricing: entry.pricing,
          api: !disabledApi.has(entry.id),
          chat: !disabledChat.has(entry.id),
          enabled: !disabledApi.has(entry.id) || !disabledChat.has(entry.id),
          ...(config?.reasoning === true ? { reasoning: true } : {}),
          ...(Array.isArray(config?.reasoning_options)
            ? { reasoning_options: config.reasoning_options }
            : {}),
          ...(config?.modalities ? { modalities: config.modalities } : {}),
        };
      });

    // A disabled model is filtered out of the catalog, so it would silently
    // vanish from this page — leaving its switch unreachable and the model
    // impossible to turn back on from here. Add the stored ones back explicitly.
    const present = new Set(details.map((d) => d.id));
    for (const id of syncedIds) {
      if (!disabledSet.has(id) || present.has(id)) continue;
      details.push({
        id,
        name: nameByModel.get(id)?.trim() || id,
        api: !disabledApi.has(id),
        chat: !disabledChat.has(id),
        enabled: false,
      });
    }

    details.sort((a, b) => a.name.localeCompare(b.name));

    return { data: details.map((d) => d.id), details, saved: true };
  }

  return { data: [], details: [], saved: false };
}
