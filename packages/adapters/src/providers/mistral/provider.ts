import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const mistralSpec: ProviderSpec = {
  id: "mistral",
  label: "Mistral AI",
  modelsDevId: "mistral",
  credential: "api_key",
  defaultEndpoint: "https://api.mistral.ai/v1",
  endpoints: [{ label: "Mistral", url: "https://api.mistral.ai/v1" }],
  modelsUrl: "https://api.mistral.ai/v1/models",
  discovery: { kind: "bearer" },
  quota: null,
  /**
   * Text only, and no `stream_options`. Mistral does not document
   * `include_usage` and an unrecognised body field is a needless way to earn a
   * 400; `chatStream` falls back to its local token estimate when no usage
   * chunk arrives. `tools` is off for the same reason it is off on Groq: the
   * gateway's own tool loop is exercised through providers that accept them.
   */
  capabilities: { tools: false, vision: false, streamUsage: false },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "mistral",
      defaultEndpoint: "https://api.mistral.ai/v1",
      tools: false,
      vision: false,
      streamUsage: false,
    }),
};
