import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import { opencodeHeaders, opencodeSessionId } from "../../opencode-session.js";
import {
  opencodeFreeExtraTools,
  opencodeFreePromptSignature,
} from "../../opencode-free-signature.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const opencodeGoSpec: ProviderSpec = {
  id: "opencode_go",
  label: "OpenCode Go",
  modelsDevId: "opencode-go",
  credential: "api_key",
  defaultEndpoint: "https://opencode.ai/zen/go/v1",
  endpoints: [{ label: "OpenCode Go", url: "https://opencode.ai/zen/go/v1" }],
  // Account-scoped list, same as Zen: never advertise models.dev's wider set.
  modelsUrl: "https://opencode.ai/zen/go/v1/models",
  discovery: { kind: "bearer" },
  /**
   * Go is the one OpenCode endpoint with a published remaining-allowance meter,
   * which is why the Quota page has a source for it and not for Zen.
   */
  quota: "opencode_go",
  capabilities: { tools: true, vision: true, streamUsage: true },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "opencode_go",
      defaultEndpoint: "https://opencode.ai/zen/go/v1",
      tools: true,
      vision: true,
      streamUsage: true,
      headers: (request, account) =>
        opencodeHeaders(opencodeSessionId(request, request.callerUserId ?? ""), account.orgId),
      apiKeyFor: (_request, account) => account.accessToken ?? account.apiKey ?? undefined,
      systemSignature: opencodeFreePromptSignature,
      extraTools: opencodeFreeExtraTools,
      stripSdkHeaders: true,
    }),
};

