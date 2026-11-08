import { GitHubCopilotAdapter } from "./adapter.js";
import type { ProviderSpec } from "../../provider-spec.js";

export const githubCopilotSpec: ProviderSpec = {
  id: "github_copilot",
  label: "GitHub Copilot",
  modelsDevId: "github-copilot",
  credential: "oauth",
  defaultEndpoint: "https://api.githubcopilot.com",
  endpoints: [],
  // The catalogue needs a Copilot token minted from the GitHub token first.
  modelsUrl: "https://api.githubcopilot.com/models",
  discovery: { kind: "custom" },
  quota: "github_copilot",
  capabilities: { tools: false, vision: false, streamUsage: false },
  create: () => new GitHubCopilotAdapter(),
};
