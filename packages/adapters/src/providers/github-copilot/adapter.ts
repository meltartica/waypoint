import OpenAI from "openai";
import type {
  ProviderAdapter,
  ChatRequest,
  ChatResponse,
  Account,
  StreamChunk,
  TokenUsage,
} from "@waypoint/types";
import { TokenCounter } from "../../token-counter.js";
import { withCustomHeaders } from "../../provider-headers.js";
import { fromOpenAIStreamChunk , toOpenAIContent} from "../../openai-compat.js";
import { oauthManager } from "../../oauth-manager.js";

/**
 * Headers `api.githubcopilot.com` requires alongside the token. Sending a bare
 * `Authorization` is rejected — the endpoint gates on the editor identity the
 * Copilot clients send.
 */
function copilotHeaders(): Record<string, string> {
  return {
    "Copilot-Integration-Id": "vscode-chat",
    "Editor-Version": "vscode/1.99.3",
    "Editor-Plugin-Version": "copilot-chat/0.26.7",
    "User-Agent": "GitHubCopilotChat/0.26.7",
    "X-Initiator": "user",
  };
}

/**
 * Resolves the credential to authenticate inference with.
 *
 * The GitHub OAuth token stored at sign-in is **not** what this endpoint
 * accepts: it has to be exchanged for a short-lived Copilot token
 * (`copilot_internal/v2/token`), which expires within the hour. There is nowhere
 * on `Account` to cache that second token, so it is re-minted per request —
 * a cheap call, and it removes any chance of serving a token that went stale
 * between requests.
 */
async function copilotToken(account: Account): Promise<string> {
  const githubToken = account.accessToken ?? account.apiKey;
  if (!githubToken) throw new Error("No GitHub token on this account.");
  const minted = await oauthManager.mintCopilotToken(githubToken);
  if (!minted.token) throw new Error("Copilot token exchange returned no token.");
  return minted.token;
}

export class GitHubCopilotAdapter implements ProviderAdapter {
  name = "github_copilot" as const;
  private counter = new TokenCounter();

  private async client(account: Account): Promise<OpenAI> {
    return new OpenAI({
      apiKey: await copilotToken(account),
      baseURL: "https://api.githubcopilot.com",
      defaultHeaders: withCustomHeaders(copilotHeaders(), account),
    });
  }

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = await this.client(account);
    const start = Date.now();

    const response = await client.chat.completions.create(
      {
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role as any, content: toOpenAIContent(m.content) })),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: false,
      },
      { signal: request.signal },
    );

    const choice = response.choices[0];
    const usage: TokenUsage = {
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0,
    };

    return {
      id: response.id,
      provider: "github_copilot",
      model: response.model,
      content: choice.message.content ?? "",
      finishReason: (choice.finish_reason as any) ?? "stop",
      usage,
      latencyMs: Date.now() - start,
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const client = await this.client(account);

    const stream = await client.chat.completions.create(
      {
        model: request.model,
        messages: request.messages.map((m) => ({ role: m.role as any, content: toOpenAIContent(m.content) })),
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: true,
      },
      { signal: request.signal },
    );

    for await (const chunk of stream) {
      const events = fromOpenAIStreamChunk(chunk);
      if (events.length) yield { id: (chunk as any).id, events };
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    // The GitHub token alone is not enough to infer with; the Copilot token
    // must be mintable, so validate by actually exchanging it.
    if (!(account.accessToken || account.apiKey)) return false;
    try {
      await oauthManager.mintCopilotToken((account.accessToken ?? account.apiKey)!);
      return true;
    } catch {
      return false;
    }
  }
}
