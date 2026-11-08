import { OpenAICodexAdapter } from "./adapter.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const codexSpec: ProviderSpec = {
  id: "codex",
  label: "OpenAI Codex",
  // Bills as OpenAI: the token is a ChatGPT credential, so models.dev files its
  // models under `openai` and the exact-id lookup matches with no translation.
  modelsDevId: "openai",
  credential: "oauth",
  defaultEndpoint: "https://chatgpt.com/backend-api/codex",
  endpoints: [],
  // The catalogue reads a different envelope and needs `client_version`, which
  // is a required QUERY PARAMETER; a bare URL cannot express that.
  modelsUrl: "https://chatgpt.com/backend-api/codex/models",
  discovery: { kind: "custom" },
  quota: "codex",
  capabilities: { tools: true, vision: true, streamUsage: false },
  create: () => new OpenAICodexAdapter(),
};
