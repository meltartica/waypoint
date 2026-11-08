import { GeminiAdapter } from "./adapter.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const googleSpec: ProviderSpec = {
  id: "google",
  label: "Google Gemini",
  modelsDevId: "google",
  credential: "api_key",
  defaultEndpoint: "https://generativelanguage.googleapis.com/v1beta/interactions",
  endpoints: [
    { label: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta/interactions" },
  ],
  modelsUrl: "https://generativelanguage.googleapis.com/v1/models",
  // Gemini takes the key in the query string; there is no auth header.
  discovery: { kind: "query-key", path: "/v1/models" },
  quota: null,
  /**
   * No tools: this adapter never builds `functionDeclarations`, so a `tools`
   * array would be silently ignored. Vision is on (`inlineData` parts).
   */
  capabilities: { tools: false, vision: true, streamUsage: false },
  create: () => new GeminiAdapter(),
};
