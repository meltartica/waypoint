import { DeepSeekWebAdapter } from "./adapter.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const deepseekWebSpec: ProviderSpec = {
  id: "deepseek_web",
  label: "DeepSeek (Web)",
  /**
   * No models.dev entry: the web surface has no published pricing, so its
   * requests record as `unpriced` rather than being estimated. A model with no
   * price is deliberately unroutable through the catalog, which is correct here
   * because this provider is chosen explicitly by an account, never by model id.
   */
  modelsDevId: null,
  credential: "api_key",
  defaultEndpoint: "https://chat.deepseek.com/api/v0",
  endpoints: [],
  modelsUrl: null,
  discovery: { kind: "custom" },
  quota: null,
  capabilities: { tools: false, vision: false, streamUsage: false },
  create: () => new DeepSeekWebAdapter(),
};
