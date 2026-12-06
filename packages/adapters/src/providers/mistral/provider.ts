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
      /*
       * An API key, or the ID token of an account signed in through OAuth - whichever the account
       * has. A Mistral account signed in by OAuth has no key at all, so preferring `apiKey` with a
       * fallback keeps both credential kinds on one adapter.
       */
      authToken: (account) => account.apiKey ?? account.accessToken ?? undefined,
      /*
       * `x-external-organization-id`: the API's ID-token grant requires an explicit organization,
       * and it is not derivable from the token - it is read from `/v1/users/me/workspaces` at
       * sign-in and stored in `orgId`. Absent for a keyed account and for a personal account, which
       * the API accepts.
       */
      headers: (_request, account) =>
        account.orgId ? { "x-external-organization-id": account.orgId } : undefined,
    }),
};
