import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const xiaomiMiMoSpec: ProviderSpec = {
  id: "xiaomi_mimo",
  label: "Xiaomi MiMo",
  modelsDevId: "xiaomi",
  credential: "api_key",
  // The adapter defaults to `api.xiaomi.com`, but every endpoint an operator can
  // pick lives on `api.xiaomimimo.com`. Both are recorded: the adapter fallback
  // is what an account with no stored endpoint used before, and changing it
  // would silently move existing accounts.
  defaultEndpoint: "https://api.xiaomi.com/v1",
  endpoints: [
    { label: "API", url: "https://api.xiaomimimo.com/v1" },
    { label: "Token Plan (Singapore)", url: "https://token-plan-sgp.xiaomimimo.com/v1" },
    { label: "Token Plan (China)", url: "https://token-plan-cn.xiaomimimo.com/v1" },
    { label: "Token Plan (Europe)", url: "https://token-plan-ams.xiaomimimo.com/v1" },
  ],
  modelsUrl: "https://api.xiaomimimo.com/v1/models",
  discovery: { kind: "bearer" },
  quota: null,
  capabilities: { tools: false, vision: true, streamUsage: false },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "xiaomi_mimo",
      defaultEndpoint: "https://api.xiaomi.com/v1",
      tools: false,
      vision: true,
      streamUsage: false,
    }),
};
