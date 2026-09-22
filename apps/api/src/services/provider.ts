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
} from "@waypoint/adapters";
import type { ChatRequest, Account, FallbackChain } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { computeCost, priceFor } from "./pricing.js";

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

export class ProviderService {
  /**
   * Route a chat request through the fallback chain for a given user.
   */
  async chat(userId: string, request: ChatRequest) {
    // Get user's active accounts
    const accounts = await prisma.account.findMany({
      where: { userId, active: true },
    });

    if (accounts.length === 0) {
      throw new Error("No active accounts configured");
    }

    // Build fallback chain — round_robin rotates same-priority accounts
    const chain: FallbackChain = {
      strategy: "round_robin",
      providers: accounts.map((a) => a.provider as any),
      maxRetries: 2,
    };

    // Route the request
    const { response, account } = await router.route(
      request,
      accounts.map((a) => ({
        ...a,
        provider: a.provider as any,
        lastUsedAt: a.lastUsedAt?.toISOString(),
        createdAt: a.createdAt.toISOString(),
      })),
      chain,
    );

    // Price from the synced models.dev catalog. A model with no catalog price is
    // recorded at cost 0 and flagged unpriced — never estimated.
    const price = await priceFor(response.provider, response.model);
    const { cost, unpriced } = computeCost(price, response.provider, response.usage);

    // Log the request
    await prisma.request.create({
      data: {
        userId,
        provider: response.provider,
        model: response.model,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        // Without these the cache-aware cost maths above would always see zero.
        cacheReadTokens: response.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: response.usage.cacheWriteTokens ?? 0,
        cost,
        unpriced,
        latencyMs: response.latencyMs,
        status: "success",
      },
    });

    // Update the used account's lastUsedAt
    await prisma.account.update({
      where: { id: account.id },
      data: { lastUsedAt: new Date() },
    });

    return response;
  }
}

export const providerService = new ProviderService();
