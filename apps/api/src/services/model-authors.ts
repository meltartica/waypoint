/**
 * Model author (company) metadata for the public data dashboard.
 * Prisma stores provider ids and model ids; the public pages group by the
 * company behind the model, e.g. DeepSeek, GLM, Xiaomi or Subquadratic.
 */
export interface ModelIdentity {
  modelId: string;
  name: string;
  slug: string;
  company: string;
  companySlug: string;
}

export function slugifyData(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

export function cleanModelName(name: string): string {
  return name.replace(/\s+\bfree\b\s*$/i, "").trim();
}

const COMPANIES: Array<{ match: RegExp; name: string }> = [
  { match: /deepseek/i, name: "DeepSeek" },
  { match: /(?:^|[-_/. ])glm(?:[-_. ]|$)|z-?ai|zhipu/i, name: "GLM" },
  { match: /xiaomi|mimo/i, name: "Xiaomi" },
  { match: /qwen|qwq|alibaba/i, name: "Qwen" },
  { match: /llama|meta|muse/i, name: "Meta" },
  { match: /claude|anthropic/i, name: "Anthropic" },
  { match: /gemini|gemma|palm|google/i, name: "Google" },
  { match: /mistral|magistral|devstral|codestral|pixtral/i, name: "Mistral" },
  { match: /grok|xai/i, name: "xAI" },
  { match: /kimi|moonshot/i, name: "Moonshot" },
  { match: /minimax/i, name: "MiniMax" },
  { match: /subq|savant/i, name: "Subquadratic" },
  { match: /gpt[-_. ]?oss|openai|^gpt|^o[134]|chatgpt/i, name: "OpenAI" },
];

export function companyForModel(modelId: string, name?: string | null): string {
  const haystack = `${modelId} ${name ?? ""}`;
  return COMPANIES.find((entry) => entry.match.test(haystack))?.name ?? "Other";
}

/** Normalized identity; provider prefixes are stripped and names are human-readable. */
export function modelIdentity(modelId: string, displayName?: string | null): ModelIdentity {
  const rawName = displayName?.trim() || modelId.split("/").pop() || modelId;
  const name = cleanModelName(rawName);
  const slug = slugifyData(name.split("/").pop() || name);
  const company = companyForModel(modelId, rawName);
  return { modelId, name, slug, company, companySlug: slugifyData(company) };
}

/** Model identity used as the aggregation key: same model across providers is one row. */
export function modelKey(modelId: string, displayName?: string | null): string {
  const identity = modelIdentity(modelId, displayName);
  return `${identity.companySlug}:${identity.slug}`;
}
