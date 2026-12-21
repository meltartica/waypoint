/**
 * The dashboard's view of the provider catalogue, filled from `GET /providers`.
 *
 * ## Why this exists
 *
 * The label, the logo key and the endpoint table used to be three separate
 * hand-maintained copies: `providerLabels` here, `providerEndpoints` and
 * `defaultEndpoints` in `add-account-dialog.tsx`, and `providerEndpoints` again
 * in `edit-account-dialog.tsx`. Adding a provider meant editing all of them, and
 * forgetting one produced a card labelled with a raw id or a dialog with no
 * endpoint to pick.
 *
 * The API now serves the catalogue from the provider specs (`GET /providers`
 * returns `label`, `endpoints` and `defaultEndpoint` alongside `name`), so this
 * module is a thin cache in front of that response. The seed below keeps the
 * first paint correct and keeps the dashboard working if the request is slow or
 * the user lacks `accounts.view`; the fetched values overwrite it.
 *
 * Logos are the one thing that cannot travel over HTTP: they are Vite static
 * imports, so `lib/logos.ts` stays the source and this module only says WHICH
 * key to look up.
 */

export type ProviderEndpoint = { label: string; url: string }

/** One row of `GET /providers`, as the dashboard consumes it. */
export interface ProviderCatalogRow {
  name: string
  label: string
  type?: string
  modelsUrl?: string | null
  endpoints?: ProviderEndpoint[]
  defaultEndpoint?: string | null
}

interface CatalogEntry {
  label: string
  endpoints: ProviderEndpoint[]
  defaultEndpoint: string | null
}

/**
 * Values for the providers that exist today.
 *
 * Deliberately duplicated with the API specs rather than being the only source:
 * a wrong label here is a cosmetic fallback for one paint, while an empty table
 * would render a dialog with no endpoint at all. Anything NOT listed here still
 * works once the catalogue arrives.
 */
const SEED: Record<string, CatalogEntry> = {
  openai: {
    label: "OpenAI",
    endpoints: [{ label: "OpenAI", url: "https://api.openai.com/v1" }],
    defaultEndpoint: "https://api.openai.com/v1",
  },
  anthropic: {
    label: "Anthropic",
    endpoints: [{ label: "Anthropic", url: "https://api.anthropic.com/v1" }],
    defaultEndpoint: "https://api.anthropic.com/v1",
  },
  google: {
    label: "Google Gemini",
    endpoints: [
      { label: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta/interactions" },
    ],
    defaultEndpoint: "https://generativelanguage.googleapis.com/v1beta/interactions",
  },
  groq: {
    label: "Groq",
    endpoints: [{ label: "Groq", url: "https://api.groq.com/openai/v1" }],
    defaultEndpoint: "https://api.groq.com/openai/v1",
  },
  deepseek: {
    label: "DeepSeek",
    // Sentinels, not URLs: `web` makes the dialog post `deepseek_web` instead,
    // which routes to a different adapter on the server.
    endpoints: [
      { label: "API", url: "api" },
      { label: "Web", url: "web" },
    ],
    defaultEndpoint: "https://api.deepseek.com/v1",
  },
  deepseek_web: { label: "DeepSeek (Web)", endpoints: [], defaultEndpoint: null },
  mistral: {
    label: "Mistral AI",
    endpoints: [{ label: "Mistral", url: "https://api.mistral.ai/v1" }],
    defaultEndpoint: "https://api.mistral.ai/v1",
  },
  github_copilot: { label: "GitHub Copilot", endpoints: [], defaultEndpoint: null },
  codex: { label: "OpenAI Codex", endpoints: [], defaultEndpoint: null },
  xiaomi_mimo: {
    label: "Xiaomi MiMo",
    endpoints: [
      { label: "API", url: "https://api.xiaomimimo.com/v1" },
      { label: "Token Plan (Singapore)", url: "https://token-plan-sgp.xiaomimimo.com/v1" },
      { label: "Token Plan (China)", url: "https://token-plan-cn.xiaomimimo.com/v1" },
      { label: "Token Plan (Europe)", url: "https://token-plan-ams.xiaomimimo.com/v1" },
    ],
    // The adapter falls back to `api.xiaomi.com`, which is NOT one of the
    // endpoints above, so the dialog must not prefill it. See
    // `initialEndpointFor` for why the two are kept apart.
    defaultEndpoint: "https://api.xiaomi.com/v1",
  },
  opencode_zen: {
    label: "OpenCode Zen",
    endpoints: [{ label: "OpenCode Zen", url: "https://opencode.ai/zen/v1" }],
    defaultEndpoint: "https://opencode.ai/zen/v1",
  },
  opencode_go: {
    label: "OpenCode Go",
    endpoints: [{ label: "OpenCode Go", url: "https://opencode.ai/zen/go/v1" }],
    defaultEndpoint: "https://opencode.ai/zen/go/v1",
  },
}

const catalog = new Map<string, CatalogEntry>(Object.entries(SEED))

/**
 * Accept whatever `GET /providers` returned and merge it over the seed.
 *
 * Tolerates a partial row rather than trusting the response shape: an entry with
 * no `label` must not blank a working one, and a provider the response omits
 * keeps its seed entry.
 */
export function setProviderCatalog(rows: unknown): void {
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const r = row as Record<string, unknown>
    const name = typeof r.name === "string" ? r.name : null
    if (!name) continue
    const key = normalizeProviderName(name)
    const previous = catalog.get(key)
    const endpoints = Array.isArray(r.endpoints)
      ? (r.endpoints as ProviderEndpoint[]).filter(
          (e) => e && typeof e.label === "string" && typeof e.url === "string",
        )
      : previous?.endpoints ?? []
    catalog.set(key, {
      label: typeof r.label === "string" && r.label ? r.label : (previous?.label ?? name),
      endpoints,
      defaultEndpoint:
        typeof r.defaultEndpoint === "string" ? r.defaultEndpoint : (previous?.defaultEndpoint ?? null),
    })
  }
}

/** The dashboard calls the API with underscores and links with hyphens. */
export function normalizeProviderName(name: string): string {
  return name.replace(/-/g, "_")
}

export function providerLabelFor(name: string): string {
  return catalog.get(normalizeProviderName(name))?.label ?? name
}

export function providerEndpointsFor(name: string): ProviderEndpoint[] {
  return catalog.get(normalizeProviderName(name))?.endpoints ?? []
}

/**
 * The endpoint a NEW account should start with.
 *
 * Not the same as the spec's `defaultEndpoint`, which is the adapter's fallback
 * when an account stores none. Two cases make them differ, and both would break
 * a request if the dialog prefilled the adapter default:
 *
 *   - DeepSeek's endpoints are the sentinels `api` / `web`, so prefilling would
 *     send `api` as the base URL.
 *   - Xiaomi's adapter falls back to `api.xiaomi.com` while its four selectable
 *     endpoints are all on `api.xiaomimimo.com`, so a prefilled value would not
 *     be in the list the user is choosing from.
 *
 * A single declared endpoint is the one unambiguous case, and it is exactly what
 * the old hand-written `defaultEndpoints` table held.
 */
export function initialEndpointFor(name: string): string {
  const endpoints = providerEndpointsFor(name)
  return endpoints.length === 1 ? endpoints[0].url : ""
}

/**
 * Label lookup keyed by URL slug, kept as a plain object so the twelve existing
 * `providerLabels[toUrlName(x)]` call sites need no change.
 *
 * A `Proxy` rather than a snapshot object: the catalogue arrives asynchronously,
 * and a snapshot would freeze whatever the seed said at import time. Reads go
 * straight through to the live map, so a provider the API knows about but this
 * file does not still gets its own name.
 */
export const providerLabels: Record<string, string> = new Proxy({} as Record<string, string>, {
  get(_target, key) {
    if (typeof key !== "string") return undefined
    const entry = catalog.get(normalizeProviderName(key))
    return entry?.label
  },
  has(_target, key) {
    if (typeof key !== "string") return false
    return catalog.has(normalizeProviderName(key))
  },
})

/**
 * The client identities worth offering for a provider.
 *
 * Mirrors `CLIENT_PROFILES` in `packages/adapters` - not imported, because that module pulls the
 * provider registry into the bundle for three strings. The list is short and changes with a
 * release, and the server validates whatever is sent (`knownProfile`), so a drift here costs a
 * hidden option, never a broken request.
 */
export interface ClientProfileChoice {
  id: string;
  label: string;
  hint: string;
  /** Providers the profile is for. Empty means "any". */
  providers: string[];
}

const CLIENT_PROFILE_CHOICES: ClientProfileChoice[] = [
  {
    id: "waypoint",
    label: "Waypoint (default)",
    hint: "Send no client identity of its own. Right for every API key.",
    providers: [],
  },
  {
    id: "mistral-vibe",
    label: "Mistral Vibe",
    hint: "For Mistral accounts signed in through OAuth rather than an API key.",
    providers: ["mistral", "mistral_vibe"],
  },
  {
    id: "opencode",
    label: "OpenCode",
    hint: "For OpenCode Zen and OpenCode Go endpoints.",
    providers: ["opencode_zen", "opencode_go"],
  },
];

/** The defaults plus whatever applies to this provider. Empty when nothing does. */
export function clientProfileChoices(provider: string): ClientProfileChoice[] {
  const specific = CLIENT_PROFILE_CHOICES.filter(
    (choice) => choice.providers.length > 0 && choice.providers.includes(provider),
  );
  if (specific.length === 0) return [];
  return CLIENT_PROFILE_CHOICES.filter((choice) => choice.providers.length === 0).concat(specific);
}

/** The `items` map `Select` needs, or the trigger prints the stored id. */
export function clientProfileItems(provider: string) {
  return clientProfileChoices(provider).map((choice) => ({
    value: choice.id,
    label: choice.label,
  }));
}
