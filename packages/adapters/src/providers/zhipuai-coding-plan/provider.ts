import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const zhipuaiCodingPlanSpec: ProviderSpec = {
  id: "zhipuai_coding_plan",
  label: "Zhipu AI Coding Plan",
  modelsDevId: "zhipuai-coding-plan",
  credential: "api_key",
  defaultEndpoint: "https://api.z.ai/api/coding/paas/v4",
  endpoints: [
    { label: "Anthropic", url: "https://api.z.ai/api/anthropic" },
    { label: "Coding Plan", url: "https://api.z.ai/api/coding/paas/v4" },
    { label: "API v1", url: "https://api.z.ai/api/v1" },
  ],
  modelsUrl: "https://api.z.ai/api/coding/paas/v4/models",
  discovery: { kind: "bearer" },
  quota: null,
  capabilities: { tools: true, vision: true, streamUsage: true },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "zhipuai_coding_plan",
      defaultEndpoint: "https://api.z.ai/api/coding/paas/v4",
      tools: true,
      vision: true,
      streamUsage: true,
    }),
};
