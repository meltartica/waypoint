import {
  ProviderRouter,
  OpenAIAdapter,
  AnthropicAdapter,
  GeminiAdapter,
  GroqAdapter,
  DeepSeekAdapter,
  MistralAdapter,
  OllamaAdapter,
  XiaomiMiMoAdapter,
  OpenCodeZenAdapter,
  DeepSeekWebAdapter,
  GitHubCopilotAdapter,
  GitHubCodexAdapter,
  TokenCounter,
  CavemanCompressor,
} from "@waypoint/adapters";
import type { ChatRequest, Account, FallbackChain } from "@waypoint/types";
import { prisma } from "./prisma.js";

// Register all adapters
const router = new ProviderRouter();
router.registerAdapter(new OpenAIAdapter());
router.registerAdapter(new AnthropicAdapter());
router.registerAdapter(new GeminiAdapter());
router.registerAdapter(new GroqAdapter());
router.registerAdapter(new DeepSeekAdapter());
router.registerAdapter(new MistralAdapter());
router.registerAdapter(new OllamaAdapter());
router.registerAdapter(new XiaomiMiMoAdapter());
router.registerAdapter(new OpenCodeZenAdapter());
router.registerAdapter(new DeepSeekWebAdapter());
router.registerAdapter(new GitHubCopilotAdapter());
router.registerAdapter(new GitHubCodexAdapter());

const tokenCounter = new TokenCounter();
const compressor = new CavemanCompressor();

export class ProviderService {
  /**
   * Route a chat request through the fallback chain for a given user.
   */
  async chat(userId: string, request: ChatRequest) {
    // Apply caveman compression to save tokens
    const originalContent = request.messages.map((m) => m.content).join(" ");
    request.messages = request.messages.map((m) => ({
      ...m,
      content: compressor.compress(m.content),
    }));

    // Get user's active accounts
    const accounts = await prisma.account.findMany({
      where: { userId, active: true },
    });

    if (accounts.length === 0) {
      throw new Error("No active accounts configured");
    }

    // Build fallback chain
    const chain: FallbackChain = {
      strategy: "priority",
      providers: accounts.map((a) => a.provider as any),
      maxRetries: 2,
    };

    // Route the request
    const response = await router.route(
      request,
      accounts.map((a) => ({
        ...a,
        provider: a.provider as any,
        lastUsedAt: a.lastUsedAt?.toISOString(),
        createdAt: a.createdAt.toISOString(),
      })),
      chain,
    );

    // Calculate savings
    const originalTokens = tokenCounter.countTokens(originalContent);
    const savedTokens = Math.max(0, originalTokens - response.usage.inputTokens);

    // Log the request
    await prisma.request.create({
      data: {
        userId,
        provider: response.provider,
        model: response.model,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        savedTokens,
        cost: this.estimateCost(response.provider, response.usage),
        latencyMs: response.latencyMs,
        status: "success",
      },
    });

    // Update account lastUsedAt
    await prisma.account.updateMany({
      where: { userId, provider: response.provider },
      data: { lastUsedAt: new Date() },
    });

    return {
      ...response,
      savedTokens,
      savingPercent:
        originalTokens > 0
          ? Math.round((savedTokens / originalTokens) * 100)
          : 0,
    };
  }

  private estimateCost(provider: string, usage: { inputTokens: number; outputTokens: number }): number {
    // Rough cost estimates per 1M tokens (USD)
    const costs: Record<string, { input: number; output: number }> = {
      openai: { input: 2.5, output: 10 },
      anthropic: { input: 3, output: 15 },
      google: { input: 1.25, output: 5 },
      groq: { input: 0.05, output: 0.1 },
      deepseek: { input: 0.14, output: 0.28 },
      mistral: { input: 1, output: 3 },
    };

    const rate = costs[provider] ?? { input: 1, output: 3 };
    return (
      (usage.inputTokens * rate.input + usage.outputTokens * rate.output) /
      1_000_000
    );
  }
}

export const providerService = new ProviderService();
