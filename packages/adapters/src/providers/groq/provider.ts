import { OpenAICompatibleAdapter } from "../../openai-compatible.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const groqSpec: ProviderSpec = {
  id: "groq",
  label: "Groq",
  modelsDevId: "groq",
  credential: "api_key",
  defaultEndpoint: "https://api.groq.com/openai/v1",
  endpoints: [{ label: "Groq", url: "https://api.groq.com/openai/v1" }],
  modelsUrl: "https://api.groq.com/openai/v1/models",
  discovery: { kind: "bearer" },
  quota: null,
  /*
   * Tools are ON at the wire level and decided per MODEL by the gateway.
   *
   * This flag used to be false for the whole provider, because Groq's smaller models reject a
   * `tools` array outright - which meant a model that does support them (gpt-oss-120b) could never
   * be offered one either. The gateway now reads the catalogue's per-model `tool_call` and drops
   * the surface for a model that has no tools, so this flag only answers "does this wire format
   * accept the field at all". Groq's older models are handled by the per-model check, not here.
   */
  capabilities: { tools: true, vision: true, streamUsage: false },
  create: () =>
    new OpenAICompatibleAdapter({
      name: "groq",
      defaultEndpoint: "https://api.groq.com/openai/v1",
      tools: true,
      vision: true,
      streamUsage: false,
    }),
};

