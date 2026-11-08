import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const groqSpec: ProviderSpec = {
  id: "groq",
  label: "Groq",
  modelsDevId: "groq",
  credential: "api_key",
  defaultEndpoint: "https://api.groq.com/openai/v1",
  endpoints: [{ label: "Groq", url: "https://api.groq.com/openai/v1" }],
  modelsUrl: "https://api.groq.com/openai/v1/models",
  discovery: { kind: "bearer" },
  quota: null,
  // No tools: Groq's smaller models reject a `tools` array outright, and this
  // account's lineup is those models. Re-enable per provider if that changes.
  capabilities: { tools: false, vision: true, streamUsage: false },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "groq",
      defaultEndpoint: "https://api.groq.com/openai/v1",
      tools: false,
      vision: true,
      streamUsage: false,
    }),
};

