import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import { opencodeHeaders, opencodeSessionId } from "../../opencode-session.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const opencodeGoSpec: ProviderSpec = {
  id: "opencode_go",
  label: "OpenCode Go",
  modelsDevId: "opencode-go",
  credential: "api_key",
  defaultEndpoint: "https://opencode.ai/zen/go/v1",
  endpoints: [{ label: "OpenCode Go", url: "https://opencode.ai/zen/go/v1" }],
  modelsUrl: null,
  discovery: { kind: "custom" },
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
      headers: (request) =>
        opencodeHeaders(opencodeSessionId(request, request.callerUserId ?? "")),
    }),
};

