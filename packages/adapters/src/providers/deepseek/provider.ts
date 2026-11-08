import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const deepseekSpec: ProviderSpec = {
  id: "deepseek",
  label: "DeepSeek",
  modelsDevId: "deepseek",
  credential: "api_key",
  defaultEndpoint: "https://api.deepseek.com/v1",
  /**
   * `api` and `web` are sentinels, not URLs: the dashboard sends the literal
   * string and `add-account-dialog.tsx` rewrites the provider to
   * `deepseek_web` for `web`, which routes to a different adapter entirely.
   */
  endpoints: [
    { label: "API", url: "api" },
    { label: "Web", url: "web" },
  ],
  modelsUrl: "https://api.deepseek.com/v1/models",
  discovery: { kind: "bearer" },
  quota: null,
  capabilities: { tools: true, vision: true, streamUsage: true },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "deepseek",
      defaultEndpoint: "https://api.deepseek.com/v1",
      tools: true,
      vision: true,
      streamUsage: true,
    }),
};
