import type { ProviderSpec } from "../provider-spec.js";

import { anthropicSpec } from "./anthropic/provider.js";
import { codexSpec } from "./codex/provider.js";
import { deepseekSpec } from "./deepseek/provider.js";
import { deepseekWebSpec } from "./deepseek-web/provider.js";
import { githubCopilotSpec } from "./github-copilot/provider.js";
import { googleSpec } from "./google/provider.js";
import { groqSpec } from "./groq/provider.js";
import { mistralSpec } from "./mistral/provider.js";
import { openaiSpec } from "./openai/provider.js";
import { opencodeGoSpec } from "./opencode-go/provider.js";
import { opencodeZenSpec } from "./opencode-zen/provider.js";
import { xiaomiMiMoSpec } from "./xiaomi-mimo/provider.js";
import { zhipuaiCodingPlanSpec } from "./zhipuai-coding-plan/provider.js";

/**
 * Every provider the gateway can route, in the order the dashboard lists them.
 *
 * This array is the ONE place a provider is registered. Adding a provider is a
 * new folder with `provider.ts` plus one import and one entry here; the
 * catalogue, the pricing map, the quota exemptions, model discovery and the
 * adapter registration are all derived from these specs.
 *
 * Order is user-visible (`GET /providers` preserves it), so new entries belong
 * at the end unless there is a reason to group them.
 */
export const PROVIDER_SPECS: ProviderSpec[] = [
  openaiSpec,
  anthropicSpec,
  googleSpec,
  groqSpec,
  deepseekSpec,
  mistralSpec,
  githubCopilotSpec,
  codexSpec,
  xiaomiMiMoSpec,
  opencodeZenSpec,
  opencodeGoSpec,
  zhipuaiCodingPlanSpec,
  deepseekWebSpec,
];

/** Lookup by id. Built once at module load. */
export const PROVIDER_SPECS_BY_ID: Map<string, ProviderSpec> = new Map(
  PROVIDER_SPECS.map((spec) => [spec.id, spec]),
);

export function providerSpec(id: string): ProviderSpec | undefined {
  return PROVIDER_SPECS_BY_ID.get(id);
}
