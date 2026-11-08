import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import { opencodeHeaders, opencodeSessionId } from "../../opencode-session.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const opencodeZenSpec: ProviderSpec = {
  id: "opencode_zen",
  label: "OpenCode Zen",
  modelsDevId: "opencode",
  credential: "api_key",
  defaultEndpoint: "https://opencode.ai/zen/v1",
  endpoints: [{ label: "OpenCode Zen", url: "https://opencode.ai/zen/v1" }],
  // No public catalogue: `/models` needs the session cookie, so discovery is
  // custom (see `fetchModelsFromProvider`) and the dashboard shows no URL.
  modelsUrl: null,
  discovery: { kind: "custom" },
  quota: null,
  capabilities: { tools: true, vision: true, streamUsage: true },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "opencode_zen",
      defaultEndpoint: "https://opencode.ai/zen/v1",
      tools: true,
      vision: true,
      streamUsage: true,
      // Zen needs a stable session id per conversation for routing and prompt
      // caching. This is now applied on the STREAM path too; the old adapter
      // sent it only on `chat()`, so streamed requests lost both the session id
      // and the account's custom headers.
      headers: (request) =>
        opencodeHeaders(opencodeSessionId(request, request.callerUserId ?? "")),
    }),
};

