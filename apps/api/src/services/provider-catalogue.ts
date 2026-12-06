/**
 * What the Providers page lists: the supported providers, the promoted few, and the whole tail.
 *
 * Three groups in one array, because the page renders one search over all of them and only splits
 * them at layout time:
 *
 *  1. **Promoted** - catalogue providers worth putting beside the supported ones. They have no spec
 *     (the generic OpenAI-compatible adapter serves them), but they are the ones people ask for, and
 *     reachable only through a 300-row tail is the difference between supported and findable.
 *  2. **Supported** - the twelve with a spec: capabilities, discovery, quota, an adapter tuned to the
 *     provider's quirks.
 *  3. **Everything else models.dev knows** - addable and routable with a key and an endpoint, because
 *     `account.endpoint` is a free field and the generic adapter speaks their protocol.
 *
 * Both vocabularies are tracked. models.dev keys its catalogue by kebab ids (`opencode`,
 * `github-copilot`) while the gateway uses snake (`opencode_zen`, `github_copilot`), so deduping on
 * the gateway id alone listed the same provider twice - once as a card, once in the tail.
 */
import { PROVIDER_SPECS, toCatalogEntry } from "@waypoint/adapters";
import { prisma } from "./prisma.js";

/**
 * Catalogue ids that belong beside the supported providers.
 *
 * Zhipu's two entries are the GLM models people actually come here for, and each is a separate
 * account type (pay-as-you-go vs a coding plan) with its own base URL.
 */
const PROMOTED = ["zhipuai", "zhipuai-coding-plan"];

/**
 * Spec'd providers that belong in the alphabetical list rather than at the top.
 *
 * The page opens with the providers an operator is expected to set up first; these three are
 * reached by signing in with an existing subscription (or by a key that most people paste into a
 * client directly), so they read as part of the long tail rather than as a starting point. They keep
 * every capability of their spec - only their position changes.
 */
const TAILED = new Set(["anthropic", "openai", "github_copilot"]);

interface CatalogRow {
  id: string;
  name: string;
  api: string | null;
  doc: string | null;
  env: unknown;
}

export async function providerCatalogue(): Promise<Record<string, unknown>[]> {
  const configured = PROVIDER_SPECS.map((spec) => ({
    ...toCatalogEntry(spec),
    configured: true,
    // Still spec-backed; `primary` only decides which grid it starts in.
    primary: !TAILED.has(spec.id),
    modelsDevId: spec.modelsDevId,
    endpoint: spec.defaultEndpoint,
  }));

  const known = await prisma.catalogProvider
    .findMany({ orderBy: { name: "asc" } })
    .catch(() => [] as CatalogRow[]);

  const promoted = known
    .filter((row) => PROMOTED.includes(row.id))
    .map((row) => ({
      name: row.id,
      label: row.name,
      type: "api_key",
      modelsUrl: null,
      /*
       * Its OWN documented base, and nothing else.
       *
       * The dropdown briefly offered the whole family (`open.bigmodel.cn` and `api.z.ai`, plan and
       * pay-as-you-go), which let an account be pointed at the other product's endpoint - a
       * coding-plan key against the pay-as-you-go base, and vice versa. Two products, two
       * endpoints: each entry lists only its own, and a provider with one endpoint renders the
       * read-only field instead of a select.
       */
      endpoints: row.api ? [{ label: row.name, url: row.api }] : [],
      defaultEndpoint: row.api ?? null,
      configured: false,
      promoted: true,
      primary: true,
      modelsDevId: row.id,
      endpoint: row.api ?? null,
      doc: row.doc,
    }));

  const declared = new Set<string>(configured.map((entry) => entry.name as string));
  const declaredCatalogIds = new Set<string>(
    configured
      .map((entry) => (entry as { modelsDevId?: string | null }).modelsDevId)
      .filter((id): id is string => Boolean(id)),
  );
  for (const row of promoted) declaredCatalogIds.add(row.name);

  const others = known
    .filter((row) => !declared.has(row.id) && !declaredCatalogIds.has(row.id))
    .map((row) => ({
      name: row.id,
      label: row.name,
      // The generic adapter speaks the OpenAI protocol, so that is what these are offered as.
      type: "api_key",
      modelsUrl: null,
      endpoints: row.api ? [{ label: row.name, url: row.api }] : [],
      defaultEndpoint: row.api ?? null,
      configured: false,
      primary: false,
      modelsDevId: row.id,
      doc: row.doc,
    }));

  // Promoted first so the page can render them above the supported grid without re-sorting the tail.
  return [...promoted, ...configured, ...others];
}
