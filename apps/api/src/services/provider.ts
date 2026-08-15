import {
  ProviderRouter,
  OpenAIAdapter,
  AnthropicAdapter,
  GeminiAdapter,
  GroqAdapter,
  DeepSeekAdapter,
  MistralAdapter,
  XiaomiMiMoAdapter,
  OpenCodeZenAdapter,
  OpenCodeGoAdapter,
  DeepSeekWebAdapter,
  GitHubCopilotAdapter,
  GitHubCodexAdapter,
  TokenCounter,
  CompressionPipeline,
  type PipelineMode,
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
router.registerAdapter(new XiaomiMiMoAdapter());
router.registerAdapter(new OpenCodeZenAdapter());
router.registerAdapter(new OpenCodeGoAdapter());
router.registerAdapter(new DeepSeekWebAdapter());
router.registerAdapter(new GitHubCopilotAdapter());
router.registerAdapter(new GitHubCodexAdapter());

const tokenCounter = new TokenCounter();

export class ProviderService {
  /**
   * Route a chat request through the fallback chain for a given user.
   */
  async chat(
    userId: string,
    request: ChatRequest,
    compressionMode: PipelineMode = "on",
  ) {
    // Apply compression pipeline
    const pipeline = new CompressionPipeline(compressionMode);
    const { messages: compressedMessages, totalSaved, totalPercent } =
      pipeline.compressMessages(request.messages);

    request.messages = compressedMessages;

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

    // Calculate total savings (compression + actual)
    const originalTokens = tokenCounter.countTokens(
      request.messages.map((m) => m.content).join(" ")
    );
    const compressionSaved = totalSaved;
    const actualSaved = Math.max(0, originalTokens - response.usage.inputTokens);

    // Log the request
    await prisma.request.create({
      data: {
        userId,
        provider: response.provider,
        model: response.model,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        savedTokens: compressionSaved,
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
      compression: {
        mode: compressionMode,
        savedTokens: compressionSaved,
        savingPercent: totalPercent,
      },
    };
  }

  private estimateCost(provider: string, usage: { inputTokens: number; outputTokens: number }): number {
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
