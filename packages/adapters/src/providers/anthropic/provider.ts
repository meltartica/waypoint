import { AnthropicAdapter } from "./adapter.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const anthropicSpec: ProviderSpec = {
  id: "anthropic",
  label: "Anthropic",
  modelsDevId: "anthropic",
  credential: "api_key",
  defaultEndpoint: "https://api.anthropic.com/v1",
  endpoints: [{ label: "Anthropic", url: "https://api.anthropic.com/v1" }],
  modelsUrl: "https://api.anthropic.com/v1/models",
  // The key travels in `x-api-key`, not `Authorization`, and the API pins an
  // `anthropic-version`. Both are declared here so discovery stays data.
  discovery: { kind: "x-api-key", path: "/v1/models", version: "2023-06-01" },
  quota: null,
  capabilities: { tools: true, vision: true, streamUsage: false },
  create: () => new AnthropicAdapter(),
};
