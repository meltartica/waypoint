/**
 * The chat page's model picker.
 *
 * The picker used to read two management endpoints - `GET /accounts` (`accounts.view`) and
 * `GET /providers/:provider/models` (`models.view`) - so a signed-in person holding only the
 * seeded **Chat only** role got a 403 for both and an empty picker: no provider, no model, no
 * way to send anything. Chat is the shell whose whole audience is people without console
 * permissions, and it was the one shell they could not use.
 *
 * So the picker gets its own read, behind authentication and nothing else. It is not a
 * second catalog: it is `buildModelCatalog()` - the same builder `/v1/models` and the Models
 * page read - grouped by provider, with the provider list taken from the accounts that
 * actually exist. The consequence is the point: **the per-model switch on the Models page is
 * what decides which models anybody can use here**, because `buildModelCatalog` drops the
 * disabled markers. A second "visible in chat" switch would have been a control with no
 * reader and a way to disagree with the one next to it.
 *
 * Nothing credential-shaped crosses this route: ids, display names, context limits, thinking
 * options and input modalities. No endpoint, no key, no account row.
 */
import { Hono } from "hono";
import { PROVIDER_SPECS } from "@waypoint/adapters";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { buildModelCatalog } from "../services/model-catalog.js";
import { aliasIndex } from "../services/model-aliases.js";

export const chatPickerRoutes = new Hono();

chatPickerRoutes.use("*", authMiddleware);

/** One provider's offering, in exactly the shape the picker's client already consumes. */
interface ProviderModels {
  models: string[];
  names: Record<string, string>;
  limits: Record<string, number>;
  thinking: Record<string, { reasoning: boolean; efforts: string[] }>;
  modalities: Record<string, string[]>;
}

const EMPTY: ProviderModels = { models: [], names: {}, limits: {}, thinking: {}, modalities: {} };

chatPickerRoutes.get("/models", async (c) => {
  /*
   * Active accounts decide which providers exist for a person, exactly as the console's own
   * picker does: a provider with no live credential cannot serve a request, so offering it
   * would be offering a failure. `distinct` because three OpenAI accounts are one provider.
   */
  const accounts = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true },
    distinct: ["provider"],
  });

  // `Map<string, string>`: the spec ids are a union type, and an account's provider column
  // is a free string, so the lookup has to widen rather than narrow.
  const labelById = new Map<string, string>(PROVIDER_SPECS.map((spec) => [spec.id, spec.label]));
  const providers = accounts
    .map((account) => account.provider)
    .filter((id) => labelById.has(id))
    .sort((a, b) => (labelById.get(a) ?? a).localeCompare(labelById.get(b) ?? b))
    .map((id) => ({ id, label: labelById.get(id) ?? id }));

  /*
   * `surface: "chat"`: a model can be switched off for this picker without being switched off
   * for `/v1/models`. The catalogue's single switch writes both at once.
   */
  const catalog = await buildModelCatalog({ surface: "chat" });

  const models: Record<string, ProviderModels> = {};
  for (const provider of providers) models[provider.id] = { ...EMPTY, models: [] };

  for (const entry of catalog) {
    // Aliases are not routable ids in a picker: an alias resolves to a target, and the
    // target is what is listed here. `owned_by` is the gateway provider on these entries.
    const bucket = models[entry.owned_by];
    if (!bucket) continue;

    bucket.models.push(entry.id);
    bucket.names[entry.id] = entry.name;

    const window = entry.limit?.context ?? entry.context_length;
    if (typeof window === "number" && window > 0) bucket.limits[entry.id] = window;

    const config = entry.config as
      | { reasoning?: unknown; reasoning_options?: unknown; modalities?: unknown }
      | null
      | undefined;
    const efforts = Array.isArray(config?.reasoning_options)
      ? (config.reasoning_options as { type?: string; values?: unknown }[]).flatMap((option) =>
          option?.type === "effort" && Array.isArray(option.values)
            ? option.values.filter((value): value is string => typeof value === "string")
            : [],
        )
      : [];
    bucket.thinking[entry.id] = { reasoning: config?.reasoning === true, efforts };

    const input = (config?.modalities as { input?: unknown } | undefined)?.input;
    bucket.modalities[entry.id] = Array.isArray(input)
      ? input.filter((value): value is string => typeof value === "string")
      : [];
  }

  // Alphabetical inside a provider, by the name a person reads rather than the id.
  for (const bucket of Object.values(models)) {
    bucket.models.sort((a, b) => (bucket.names[a] ?? a).localeCompare(bucket.names[b] ?? b));
  }

  /*
   * A provider with nothing to offer is not offered.
   *
   * The list came from ACTIVE ACCOUNTS alone, so a provider whose every model is switched off on the
   * Models page still got a tab - one that opens onto an empty list and reads as a broken picker. The
   * accounts still decide which providers exist (a provider with no live credential cannot serve), and
   * the catalogue decides which of them have something to pick; both are needed, so the buckets are
   * what get filtered, not the account read.
   */
  const offerable = providers.filter((provider) => (models[provider.id]?.models.length ?? 0) > 0);
  for (const provider of providers) {
    if (!offerable.includes(provider)) delete models[provider.id];
  }

  /*
   * Aliases ride along as selectable ENTRIES, which is what makes a person's own "task groups"
   * usable from chat: an alias named `deep` pinned to a reasoning model, or `fast` pinned to a
   * cheap one, is a predefined group they can pick instead of the model id. No new mapping - the
   * gateway already resolves an alias to its target before routing, capability narrowing and
   * pricing, so picking one is identical to picking the model it names, and the pin is honoured.
   */
  const aliases = await aliasIndex();

  return c.json({
    success: true,
    data: {
      // Only providers with at least one selectable model: see the filter above.
      providers: offerable,
      models,
      aliases: [...aliases.values()]
        // A disabled alias is not offered: `aliasIndex` carries the flag, and the gateway would
        // resolve a disabled one to nothing, which reads as a broken model.
        .filter((entry) => entry.enabled)
        .map((entry) => ({
          name: entry.alias,
          target: entry.target,
          provider: entry.provider ?? null,
          description: entry.description ?? null,
          // The target's display name, whichever provider's bucket knows it.
          label: entry.target,
        })),
    },
  });
});
