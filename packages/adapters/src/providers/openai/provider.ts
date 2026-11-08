import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const openaiSpec: ProviderSpec = {
  id: "openai",
  label: "OpenAI",
  modelsDevId: "openai",
  credential: "api_key",
  defaultEndpoint: "https://api.openai.com/v1",
  endpoints: [{ label: "OpenAI", url: "https://api.openai.com/v1" }],
  modelsUrl: "https://api.openai.com/v1/models",
  discovery: { kind: "bearer" },
  quota: null,
  capabilities: { tools: true, vision: true, streamUsage: true },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "openai",
      defaultEndpoint: "https://api.openai.com/v1",
      tools: true,
      vision: true,
      streamUsage: true,
    }),
};
