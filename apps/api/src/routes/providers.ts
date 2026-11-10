import { Hono } from "hono";
import { Prisma } from "@prisma/client";
import {
  CODEX_CLIENT_VERSION,
  oauthManager,
  providerSpec,
  PROVIDER_SPECS,
  toCatalogEntry,
  withClientVersion,
} from "@waypoint/adapters";
import { authMiddleware } from "../middleware/auth.js";
import { providerService } from "../services/provider.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { PROVIDER_MAP } from "../services/pricing.js";
import { buildModelCatalog } from "../services/model-catalog.js";

export const providerRoutes = new Hono();

/**
 * The per-model shape this page returns, kept explicit so the enabled (catalog)
 * and disabled (stored-only) paths cannot drift into different objects.
 */
interface ProviderModelDetail {
  id: string;
  name: string;
  enabled: boolean;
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

providerRoutes.use("*", authMiddleware);

// List available providers
providerRoutes.get("/", requirePermission("accounts.view"), async (c) => {
  // Derived from the provider specs. The dashboard's label, logo key and
  // endpoint table used to be three separate hand-maintained copies of this
  // list; serving it from one source is what lets them stop drifting.
  const providers = PROVIDER_SPECS.map(toCatalogEntry);

  return c.json({ success: true, data: providers });
});

// Fetch models from provider API (returns saved models if available)
providerRoutes.get("/:provider/models", requirePermission("models.view"), async (c) => {
  const userId = c.get("userId") as string;
  // `as string`: inserting a middleware before the handler makes Hono drop its
  // path-param inference, so `param()` widens to `string | undefined` even
  // though the route pattern guarantees the segment exists.
  const provider = c.req.param("provider") as string;

  const account = await prisma.account.findFirst({
    where: { provider, active: true },
  });

  if (!account) {
    return c.json(
      { success: false, error: { code: "NO_ACCOUNT", message: "No active account for this provider" } },
      404,
    );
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
      buildModelCatalog(),
      prisma.disabledModel.findMany({ where: { provider }, select: { model: true } }),
      prisma.modelPrice.findMany({
        where: { provider: PROVIDER_MAP[provider] ?? provider },
        select: { model: true, name: true },
      }),
    ]);
    const disabledSet = new Set(disabled.map((d) => d.model));
    const nameByModel = new Map(prices.map((p) => [p.model, p.name]));
    const byId = new Map(catalog.filter((e) => e.owned_by === provider).map((e) => [e.id, e]));

    // An explicit shape rather than the whole catalog entry: the page reads these
    // fields and nothing else, and a disabled model has no catalog entry to
    // spread (see below), so both sources have to produce the same object.
    const details: ProviderModelDetail[] = syncedIds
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
          enabled: !disabledSet.has(entry.id),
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
        enabled: false,
      });
    }

    details.sort((a, b) => a.name.localeCompare(b.name));

    return c.json({ success: true, data: details.map((d) => d.id), details, saved: true });
  }

  return c.json({ success: true, data: [], details: [], saved: false });
});

// Sync models (fetches from API and saves to DB)
providerRoutes.post("/:provider/models/sync", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  // `as string`: inserting a middleware before the handler makes Hono drop its
  // path-param inference, so `param()` widens to `string | undefined` even
  // though the route pattern guarantees the segment exists.
  const provider = c.req.param("provider") as string;

  const account = await prisma.account.findFirst({
    where: { provider, active: true },
  });

  if (!account) {
    return c.json(
      { success: false, error: { code: "NO_ACCOUNT", message: "No active account for this provider" } },
      404,
    );
  }

  try {
    // Pass the whole account: the OAuth providers authenticate with
    // `accessToken`, and Copilot must mint a Copilot token from it first.
    const fetched = await fetchModelsFromProvider({
      provider,
      apiKey: account.apiKey,
      accessToken: account.accessToken,
      endpoint: account.endpoint,
    });

    // Persist only ids the pricing snapshot can name.
    //
    // This must read `ModelPrice` **directly**, not `buildModelCatalog()`: the
    // catalog is itself assembled *from* `Account.models`, so filtering a fresh
    // provider list against it is circular. Once the stored list was empty (or
    // held old ids) the catalog knew nothing, every fetched id looked "unnamed",
    // and the sync wrote an empty list — a dead end that could never recover,
    // because the next attempt read the emptiness it had just written.
    //
    // Price rows come from models.dev and are independent of what we have stored,
    // which is what makes them a valid source of truth here.
    const mappedProvider = PROVIDER_MAP[provider] ?? provider;
    const fetchedIds = fetched.map((m) => m.id);
    const priced = await prisma.modelPrice.findMany({
      where: { provider: mappedProvider, model: { in: fetchedIds } },
      select: { model: true, name: true },
    });
    const priceByModel = new Map(priced.map((p) => [p.model, p]));

    /**
     * How old the local snapshot is.
     *
     * An id can be missing from the snapshot simply because models.dev added it
     * after the last price sync — which is exactly what happened with
     * `gpt-6-luna` and `space-bunny-free`. Reporting the age turns "no catalog
     * entry" from a dead end into a diagnosis the UI can act on.
     */
    const snapshot = await prisma.modelPrice.aggregate({
      where: { provider: mappedProvider },
      _max: { syncedAt: true },
      _count: true,
    });
    const priceSnapshot = {
      provider: mappedProvider,
      syncedAt: snapshot._max.syncedAt ?? null,
      entries: snapshot._count,
    };

    // Skipped ids are reported **by name and reason**, not just counted. A bare
    // "skipped 3" tells the operator nothing they can act on: the two reasons
    // need different responses (run a price sync vs. the upstream naming a model
    // models.dev has never heard of), and seeing the ids is how you tell which.
    const models: string[] = [];
    const skippedModels: { id: string; reason: string }[] = [];

    /*
     * Resolve a catalog entry for each id, in three tiers.
     *
     * models.dev is a third-party snapshot and lags the real catalogue — Mistral
     * lists 46 models against its 35 — so "no catalog entry" was hiding models
     * that the provider describes perfectly well. The tiers recover them without
     * inventing anything:
     *
     *   1. exact models.dev row                         (real price)
     *   2. an *alias* of the id has a models.dev row     (real price, renamed id)
     *   3. the provider's own metadata                   (no price -> unpriced)
     *
     * Tiers 2 and 3 have to write a `ModelPrice` row keyed by the requested id,
     * because that table *is* the catalog: `buildModelCatalog` reads it, and a
     * model with no row is not routable at all. `syncPrices` only ever upserts,
     * so these rows survive a price refresh — and when models.dev later adds the
     * id, the upsert overwrites it with real pricing and `source: models.dev`.
     * The fallback is therefore self-upgrading rather than permanent.
     */
    const fallbackRows: ModelPriceFallbackRow[] = [];
    // Aliases may point at rows filed under a *different* models.dev provider id,
    // so look those up separately rather than reusing the exact-match map.
    const aliasCandidates = fetched.flatMap((m) => m.aliases ?? []);
    const aliasRows =
      aliasCandidates.length > 0
        ? await prisma.modelPrice.findMany({
            where: { provider: mappedProvider, model: { in: aliasCandidates } },
            select: { model: true, name: true, input: true, output: true, cacheRead: true, cacheWrite: true, config: true },
          })
        : [];
    const aliasByModel = new Map(aliasRows.map((r) => [r.model, r]));

    for (const model of fetched) {
      const id = model.id;

      // The provider itself says this is not a chat model (embedding, OCR,
      // moderation, speech). Listing it would make the model picker lie.
      if (!isChatModel(model)) {
        skippedModels.push({ id, reason: "provider reports this is not a chat model" });
        continue;
      }

      const exact = priceByModel.get(id);
      if (exact?.name?.trim()) {
        models.push(id);
        continue;
      }
      if (exact && !exact.name?.trim()) {
        // A real row with no display name is a models.dev placeholder; the
        // provider's own name is strictly better, so fall through and fill it in.
      }

      // Tier 2: a known alias of this id carries real pricing.
      const alias = (model.aliases ?? []).map((a) => aliasByModel.get(a)).find((r) => r?.name?.trim());
      if (alias) {
        fallbackRows.push({
          provider: mappedProvider,
          model: id,
          name: alias.name!.trim(),
          input: alias.input,
          output: alias.output,
          cacheRead: alias.cacheRead,
          cacheWrite: alias.cacheWrite,
          config: { ...((alias.config ?? {}) as object), id, aliasOf: alias.model },
          source: "models.dev:alias",
        });
        models.push(id);
        continue;
      }

      // Tier 3: the provider's own metadata. No price exists, so the row is
      // cost 0 and requests against it are recorded as unpriced — never
      // estimated, which is the standing rule for this catalog.
      const providerName = model.name?.trim();
      if (providerName) {
        const modalities = modalitiesFor(model);
        fallbackRows.push({
          provider: mappedProvider,
          model: id,
          name: providerName,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          config: {
            id,
            name: providerName,
            ...(model.description ? { description: model.description } : {}),
            ...(model.contextLength
              ? { limit: { context: model.contextLength }, context_length: model.contextLength }
              : {}),
            ...(modalities ? { modalities } : {}),
            ...(model.capabilities ? { capability_flags: model.capabilities } : {}),
            pricing_source: "provider",
          },
          source: "provider",
        });
        models.push(id);
        continue;
      }

      skippedModels.push({
        id,
        reason: exact
          ? "catalog entry has no display name"
          : "no catalog entry, and the provider gives no display name",
      });
    }

    if (fallbackRows.length > 0) {
      // `skipDuplicates` so a re-sync does not fight an existing models.dev row.
      // The `config` cast is contained here: the values come from parsed JSON
      // responses, which are JSON-serializable by construction, but the provider
      // capability flags are typed `unknown` and Prisma's `InputJsonValue` cannot
      // see through that.
      await prisma.modelPrice.createMany({
        data: fallbackRows.map((r) => ({ ...r, config: r.config as Prisma.InputJsonObject })),
        skipDuplicates: true,
      });
      console.info(
        `[models] ${provider}: wrote ${fallbackRows.length} fallback catalog entries ` +
          `(${fallbackRows.filter((r) => r.source === "provider").length} from provider metadata, ` +
          `${fallbackRows.filter((r) => r.source === "models.dev:alias").length} via alias)`,
      );
    }

    const skipped = skippedModels.length;

    // Never destroy a working list because one run matched nothing. Without
    // this, a provider that renamed its ids (or a snapshot that has not caught
    // up) empties the account, and every later sync fails identically.
    if (models.length === 0 && fetched.length > 0) {
      const previous = Array.isArray(account.models) ? (account.models as string[]) : [];
      return c.json({
        success: true,
        data: previous,
        skipped,
        skippedModels,
        priceSnapshot,
        message:
          `${provider} listed ${fetched.length} model${fetched.length === 1 ? "" : "s"}, but the ` +
          `catalog cannot name any of them — keeping the ${previous.length} already stored. ` +
          `Run a price sync, or the provider may use different ids than models.dev records.`,
      });
    }

    // Save models to DB
    await prisma.account.update({
      where: { id: account.id },
      data: { models },
    });

    // An empty result has two very different causes, and they were previously
    // indistinguishable: the provider listed nothing (or the response shape
    // changed), or it listed models the catalog cannot name. Only the second is
    // a catalog problem, so the message has to say which.
    //
    // The skip breakdown matters now that "not a chat model" is a common and
    // *correct* outcome: calling all 19 of Mistral's embeddings/OCR/speech
    // models "without a catalog name" would send the operator to refresh prices
    // for a problem no price sync can fix.
    const NON_CHAT_REASON = "provider reports this is not a chat model";
    const nonChat = skippedModels.filter((s) => s.reason === NON_CHAT_REASON).length;
    const catalogGap = skipped - nonChat;

    const parts: string[] = [];
    if (catalogGap > 0) parts.push(`${catalogGap} with no catalog entry`);
    if (nonChat > 0) parts.push(`${nonChat} not chat-capable`);

    // Only a catalog gap can be helped by refreshing prices; a non-chat model
    // will never become routable that way.
    const staleHint =
      catalogGap > 0 && priceSnapshot.syncedAt
        ? ` The local snapshot is from ${priceSnapshot.syncedAt.toISOString().slice(0, 10)} — ` +
          `refresh prices if that looks old.`
        : "";

    const message =
      fetched.length === 0
        ? `${provider} returned no models. The endpoint responded, so this is either an ` +
          `empty entitlement or a response shape we do not recognise — check the account.`
        : skipped > 0
          ? `Synced ${models.length} models · skipped ${skipped} (${parts.join(", ")}).${staleHint}`
          : `Synced ${models.length} models`;

    return c.json({ success: true, data: models, skipped, skippedModels, priceSnapshot, message });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "SYNC_FAILED", message: err.message } },
      500,
    );
  }
});

// Test a specific model
providerRoutes.post("/:provider/models/test", requirePermission("accounts.manage"), async (c) => {
  const userId = c.get("userId") as string;
  // `as string`: inserting a middleware before the handler makes Hono drop its
  // path-param inference, so `param()` widens to `string | undefined` even
  // though the route pattern guarantees the segment exists.
  const provider = c.req.param("provider") as string;
  const body = await c.req.json();
  const model = body.model;

  if (!model) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "Model is required" } },
      400,
    );
  }

  const account = await prisma.account.findFirst({
    where: { provider, active: true },
  });

  if (!account) {
    return c.json(
      { success: false, error: { code: "NO_ACCOUNT", message: "No active account for this provider" } },
      404,
    );
  }

  try {
    // Test through the provider's own adapter, so OAuth-based providers work:
    // their account carries an accessToken, never an API key.
    const result = await providerService.testAccount(account, model);
    return c.json({ success: true, data: result });
  } catch (err: any) {
    return c.json({ success: false, error: { code: "TEST_FAILED", message: err.message } });
  }
});

/**
 * Where a provider's catalogue lives when the account stores no endpoint.
 *
 * Read from the spec rather than a second local table: the catalogue URL and
 * the inference base genuinely differ for Xiaomi (`api.xiaomimimo.com` for
 * models, `api.xiaomi.com` for chat), so one "default endpoint" cannot serve
 * both and the duplicate table silently encoded that difference.
 */
function catalogUrlFor(provider: string): string | null {
  return providerSpec(provider)?.modelsUrl ?? null;
}

/**
 * The account shape model discovery needs. It takes the whole account rather
 * than (apiKey, endpoint) because the two OAuth providers authenticate with a
 * token, and Copilot additionally has to mint a second one before its catalogue
 * will answer.
 */
interface ModelSourceAccount {
  provider: string;
  apiKey?: string | null;
  accessToken?: string | null;
  endpoint?: string | null;
}

/**
 * A model as the *provider* describes it.
 *
 * models.dev is the pricing authority, but it is a third-party snapshot and lags
 * real catalogues — Mistral alone lists 46 models against models.dev's 35. The
 * provider's own `/models` is the fallback source of details for those gaps, and
 * for some providers it is richer than the snapshot (Mistral reports a display
 * name, description, context window, capability flags and aliases).
 *
 * Everything past `id` is optional: most providers return nothing but ids, and
 * an absent field must never be invented.
 */
export interface FetchedModel {
  id: string;
  name?: string;
  description?: string;
  /** Context window in tokens, as the provider reports it. */
  contextLength?: number;
  /** Raw provider capability flags; see `isChatModel`. */
  capabilities?: Record<string, unknown> | null;
  /**
   * Other ids that refer to the same model.
   *
   * Mistral is explicit: `codestral-2508` aliases `codestral-latest`, which
   * *is* in models.dev. Resolving through aliases recovers the real price for an
   * id the snapshot has never heard of, which a metadata-only fallback cannot.
   */
  aliases?: string[];
}

/** Shorthand for the providers that expose nothing beyond an id. */
function idOnly(ids: unknown[]): FetchedModel[] {
  return ids.filter((i): i is string => typeof i === "string" && i.length > 0).map((id) => ({ id }));
}

/**
 * A catalog row built when models.dev has nothing for the id.
 *
 * Written into `model_prices` because that table *is* the catalog — a model with
 * no row there cannot be named, priced or routed.
 */
interface ModelPriceFallbackRow {
  provider: string;
  model: string;
  name: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  config: Record<string, unknown>;
  source: string;
}

/**
 * Whether a model can serve chat, per the provider's own capability flags.
 *
 * Only an **explicit** `false` disqualifies: a missing flag means the provider
 * does not classify models this way (most do not), and treating absence as "not
 * chat" would drop entire catalogues. This is what keeps embeddings, OCR,
 * moderation and speech models out of the routable list — advertising them makes
 * the model picker lie, because they answer chat requests with a 400.
 */
function isChatModel(model: FetchedModel): boolean {
  const caps = model.capabilities;
  if (!caps) return true;
  if (caps.completion_chat === false) return false;
  // Mistral marks speech/embedding families this way when `completion_chat` is
  // absent. A model that is only one of these is not a chat model.
  const onlyNonChat =
    caps.audio === true || caps.audio_speech === true || caps.audio_transcription === true;
  if (onlyNonChat && caps.completion_chat !== true) return false;
  return true;
}

/** Provider capability flags -> the models.dev `modalities` shape the UI reads. */
function modalitiesFor(model: FetchedModel): { input: string[]; output: string[] } | undefined {
  const caps = model.capabilities;
  if (!caps) return undefined;
  const input = ["text"];
  if (caps.vision === true) input.push("image");
  if (caps.audio === true || caps.audio_transcription === true) input.push("audio");
  if (caps.ocr === true) input.push("pdf");
  const output = ["text"];
  if (caps.audio_speech === true) output.push("audio");
  return { input, output };
}

async function fetchModelsFromProvider(account: ModelSourceAccount): Promise<FetchedModel[]> {
  const { provider } = account;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const apiKey = account.apiKey ?? undefined;
  let url = "";

  // The three common discovery dialects are DATA on the provider spec, so a
  // provider that uses one needs no code here. An account endpoint overrides
  // the catalogue base, because a mirror or a gateway in front of the provider
  // serves its own `/models`.
  const spec = providerSpec(provider);
  const catalog = catalogUrlFor(provider);
  const discovery = spec?.discovery;
  if (discovery?.kind === "bearer" || discovery?.kind === "x-api-key") {
    const base = account.endpoint ?? catalog;
    if (!base) throw new Error(`No endpoint configured for ${provider}`);
    url = account.endpoint ? `${account.endpoint}${discovery.path ?? "/models"}` : base;
  } else if (discovery?.kind === "query-key") {
    const base = account.endpoint ?? catalog;
    if (!base) throw new Error(`No endpoint configured for ${provider}`);
    url = `${base}?key=${apiKey ?? ""}`;
  }

  if (discovery?.kind === "bearer") {
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  } else if (discovery?.kind === "x-api-key") {
    if (apiKey) headers["x-api-key"] = apiKey;
    if (discovery.version) headers["anthropic-version"] = discovery.version;
  }

  switch (provider) {
    case "github_copilot": {
      // The per-account catalogue lives on the Copilot API and requires the
      // short-lived Copilot token — the GitHub token from sign-in is not
      // accepted here either.
      const githubToken = account.accessToken ?? apiKey;
      if (!githubToken) throw new Error("No GitHub token on this account.");
      const minted = await oauthManager.mintCopilotToken(githubToken);
      if (!minted.token) throw new Error("Could not mint a Copilot token for model discovery.");
      url = "https://api.githubcopilot.com/models";
      headers["Authorization"] = `Bearer ${minted.token}`;
      // Same editor identity the inference endpoint requires.
      headers["Copilot-Integration-Id"] = "vscode-chat";
      headers["Editor-Version"] = "vscode/1.99.3";
      headers["Editor-Plugin-Version"] = "copilot-chat/0.26.7";
      headers["User-Agent"] = "GitHubCopilotChat/0.26.7";
      break;
    }
    case "codex": {
      // OpenAI Codex lists its catalogue off the ChatGPT backend, not GitHub.
      const token = account.accessToken ?? apiKey;
      if (!token) throw new Error("No ChatGPT token on this account.");

      if (account.apiKey && !account.accessToken) {
        // An API key belongs to the platform API, which has its own catalogue
        // and no `client_version` requirement.
        url = "https://api.openai.com/v1/models";
        headers["Authorization"] = `Bearer ${token}`;
        break;
      }

      // `client_version` is a **required query parameter**, not just a header:
      // without it the backend answers 400 `missing client_version`, which reads
      // like an auth failure and hides the real cause.
      url = withClientVersion("https://chatgpt.com/backend-api/codex/models");
      headers["Authorization"] = `Bearer ${token}`;
      headers["originator"] = "codex_cli_rs";
      headers["Version"] = CODEX_CLIENT_VERSION;
      headers["User-Agent"] = `codex-cli/${CODEX_CLIENT_VERSION} (Windows 10.0.26200; x64)`;
      break;
    }
    default:
      // The spec's `discovery` dialect already resolved a URL for the three
      // common shapes; only a provider with no readable catalogue reaches this.
      if (!url) throw new Error(`Model fetching not supported for ${provider}`);
      break;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    // The provider's own body explains more than the status line (a 400 here is
    // usually "missing Authorization header", a 401 "token expired").
    const detail = await res.text().catch(() => "");
    throw new Error(
      `${provider} /models returned ${res.status}: ${detail.slice(0, 200) || res.statusText}`,
    );
  }

  const data = (await res.json()) as any;

  if (provider === "google") {
    return idOnly((data.models ?? []).map((m: any) => m.name?.replace("models/", "")));
  }

  // Copilot's catalogue is a bare array of rich rows, not the OpenAI envelope.
  if (provider === "github_copilot") {
    const rows: any[] = Array.isArray(data) ? data : (data.data ?? []);
    return rows
      // Capability-driven rather than an id allowlist, so a newly entitled model
      // appears with no code change. Only clearly non-chat rows are dropped.
      .filter((row) => {
        const type = row?.capabilities?.type;
        if (typeof type === "string" && type) return type === "chat";
        const id = String(row?.id ?? row?.model ?? "").toLowerCase();
        return id.length > 0 && !id.includes("embedding");
      })
      // `policy.state === "disabled"` means the account owner has **not** enabled
      // that model yet (Copilot requires per-model opt-in for e.g. Claude, with
      // `policy.terms` spelling it out). Such a model answers
      // `400 model_not_supported` until it is enabled, so advertising it only
      // produces failures. The filter is self-correcting: once the user enables
      // it, the state becomes `"enabled"` and the next sync picks it up.
      //
      // Note this is *not* a general entitlement filter. Copilot exposes no such
      // signal — a model with no policy, or an `enabled` one, can still be
      // rejected because the account's plan (e.g. `free_educational_quota`) does
      // not cover it. `/models` is a global catalogue, so some over-advertising
      // is unavoidable; see AGENTS.md.
      .filter((row) => row?.policy?.state !== "disabled")
      .map((row) => ({
        id: String(row?.id ?? row?.model ?? ""),
        ...(typeof row?.name === "string" ? { name: row.name } : {}),
        ...(typeof row?.capabilities?.limits?.max_context_window_tokens === "number"
          ? { contextLength: row.capabilities.limits.max_context_window_tokens }
          : {}),
        ...(typeof row?.capabilities?.supports?.vision === "boolean"
          ? { capabilities: { vision: row.capabilities.supports.vision } }
          : {}),
      }))
      .filter((m) => m.id.length > 0);
  }

  // Codex's catalogue is neither the OpenAI envelope nor plain `{data:[{id}]}`:
  // rows live under `models` and the routable id is **`slug`** (with `id` only
  // as a fallback). Reading `id` alone silently yields an empty list, which is
  // reported as "Synced 0 models" rather than as an error.
  if (provider === "codex") {
    const rows: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.models)
        ? data.models
        : Array.isArray(data?.data)
          ? data.data
          : [];
    return rows
      // `visibility: "hide"` marks a model the account may not route, and
      // `supported_in_api: false` marks one that is not callable at all.
      .filter((row) => {
        if (String(row?.visibility ?? "").toLowerCase() === "hide") return false;
        if (row?.supported_in_api === false) return false;
        return true;
      })
      .map((row) => {
        const id = String(row?.slug ?? row?.id ?? row?.model ?? "");
        return {
          id,
          // `display_name` is the human label; Codex's `slug` is the routable id.
          ...(typeof row?.display_name === "string" ? { name: row.display_name } : {}),
        };
      })
      .filter((m) => m.id.length > 0);
  }

  // Mistral's catalogue is the richest by far: a display name, a description, the
  // context window, per-capability flags and the aliases an id is also known by.
  // It is exactly the "backup for the details" the snapshot cannot supply.
  if (provider === "mistral") {
    const rows: any[] = Array.isArray(data) ? data : (data.data ?? []);
    return rows
      .map((row) => {
        const id = String(row?.id ?? "");
        return {
          id,
          ...(typeof row?.name === "string" ? { name: row.name } : {}),
          ...(typeof row?.description === "string" ? { description: row.description } : {}),
          ...(typeof row?.max_context_length === "number"
            ? { contextLength: row.max_context_length }
            : {}),
          ...(row?.capabilities && typeof row.capabilities === "object"
            ? { capabilities: row.capabilities }
            : {}),
          ...(Array.isArray(row?.aliases)
            ? { aliases: row.aliases.filter((a: unknown): a is string => typeof a === "string") }
            : {}),
        };
      })
      .filter((m) => m.id.length > 0 && m.id !== "null");
  }

  // Anthropic's envelope carries a display name; the OpenAI-shaped ones do not.
  if (provider === "anthropic") {
    const rows: any[] = Array.isArray(data) ? data : (data.data ?? []);
    return rows
      .map((row) => ({
        id: String(row?.id ?? ""),
        ...(typeof row?.display_name === "string" ? { name: row.display_name } : {}),
        ...(typeof row?.created_at === "string" ? {} : {}),
      }))
      .filter((m) => m.id.length > 0);
  }

  // Default: the OpenAI envelope, which carries ids and nothing else.
  return idOnly((data.data ?? data.models ?? []).map((m: any) => m.id));
}