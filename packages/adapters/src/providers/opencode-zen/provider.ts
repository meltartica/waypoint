import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import {
  isFreeOpenCodeRequest,
  OPENCODE_PUBLIC_KEY,
  opencodeHeaders,
  opencodeSessionId,
} from "../../opencode-session.js";
import {
  opencodeFreeExtraTools,
  opencodeFreePromptSignature,
} from "../../opencode-free-signature.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const opencodeZenSpec: ProviderSpec = {
  id: "opencode_zen",
  label: "OpenCode Zen",
  modelsDevId: "opencode",
  credential: "api_key",
  defaultEndpoint: "https://opencode.ai/zen/v1",
  endpoints: [{ label: "OpenCode Zen", url: "https://opencode.ai/zen/v1" }],
  // The API key's own `/models` lists only the models this account can call;
  // models.dev's `opencode` catalogue is wider and includes models the account
  // cannot route, so discovery asks the provider with the Bearer key.
  modelsUrl: "https://opencode.ai/zen/v1/models",
  discovery: { kind: "bearer" },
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
      headers: (request, account) =>
        opencodeHeaders(opencodeSessionId(request, request.callerUserId ?? ""), account.orgId),
      apiKeyFor: (request, account) => {
        const bearer = account.accessToken ?? account.apiKey ?? undefined;
        return bearer ?? (isFreeOpenCodeRequest(request) ? OPENCODE_PUBLIC_KEY : undefined);
      },
      systemSignature: opencodeFreePromptSignature,
      extraTools: opencodeFreeExtraTools,
      stripSdkHeaders: true,
    }),
};

