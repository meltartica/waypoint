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
import type { ChatRequest, ChatResponse, StreamEvent, ToolCall, TokenUsage, FallbackChain } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { computeCost, priceFor } from "./pricing.js";
import { TokenCounter } from "@waypoint/adapters";

const tokenCounter = new TokenCounter();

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

  /**
   * Stream a chat request, yielding structured events.
   *
   * Two properties matter here and are easy to get wrong:
   *
   *  1. **The request is logged exactly like `chat()`.** Without that, every
   *     streamed agent call would be invisible to Cost/Usage/analytics.
   *  2. **A provider that cannot stream falls back to `chat()`** and emits its
   *     result as a single text event. A client asking for a stream must not get
   *     a hard failure merely because the routed provider lacks `stream()`.
   */
  async *chatStream(userId: string, request: ChatRequest): AsyncGenerator<StreamEvent> {
    const started = Date.now();
    const accounts = await prisma.account.findMany({ where: { userId, active: true } });

    if (accounts.length === 0) {
      throw new Error("No active accounts configured");
    }

    const chain: FallbackChain = {
      strategy: "round_robin",
      providers: accounts.map((a) => a.provider as any),
      maxRetries: 2,
    };
    const routed = accounts.map((a) => ({
      ...a,
      provider: a.provider as any,
      lastUsedAt: a.lastUsedAt?.toISOString(),
      createdAt: a.createdAt.toISOString(),
    }));

    let text = "";
    let usage: TokenUsage | undefined;
    let finishReason: ChatResponse["finishReason"] = "stop";
    let model = request.model;
    let responseId = "";
    let provider = "";
    // Tool-call fragments accumulate by index; arguments arrive split.
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    try {
      for await (const chunk of router.stream(request, routed, chain)) {
        if (chunk.id) responseId = chunk.id;
        for (const event of chunk.events) {
          switch (event.type) {
            case "text":
              text += event.delta;
              break;
            case "tool_call": {
              const cur = toolAcc.get(event.index) ?? { id: "", name: "", args: "" };
              if (event.id) cur.id = event.id;
              if (event.name) cur.name = event.name;
              if (event.argumentsDelta) cur.args += event.argumentsDelta;
              toolAcc.set(event.index, cur);
              break;
            }
            case "usage":
              usage = event.usage;
              break;
            case "done":
              finishReason = event.finishReason;
              if (event.model) model = event.model;
              if (event.id) responseId = event.id;
              // Swallowed here: a single authoritative `done` is emitted after the
              // loop, once tool fragments and usage are resolved. Forwarding the
              // adapter's own `done` as well would emit two terminal events, which
              // is a protocol violation (duplicate message_stop / [DONE]).
              continue;
          }
          yield event;
        }
      }

      const toolCalls: ToolCall[] = [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .filter(([, v]) => v.name)
        .map(([, v]) => ({ id: v.id || `call_${v.name}`, name: v.name, arguments: v.args || "{}" }));

      if (toolCalls.length) finishReason = "tool_calls";

      // Providers often omit usage on streams; fall back to a local estimate so
      // the request is still accounted for rather than logged as zero.
      const finalUsage: TokenUsage = usage ?? {
        inputTokens: tokenCounter.countTokens(request.messages.map((m) => m.content).join(" ")),
        outputTokens: tokenCounter.countTokens(text),
        totalTokens:
          tokenCounter.countTokens(request.messages.map((m) => m.content).join(" ")) +
          tokenCounter.countTokens(text),
      };

      yield { type: "done", finishReason, model, id: responseId, usage: finalUsage };

      await this.logRequest(userId, {
        provider: provider || (accounts[0]?.provider ?? "unknown"),
        model,
        usage: finalUsage,
        latencyMs: Date.now() - started,
      });
    } catch (err) {
      // Fall back to the non-streaming path rather than failing the client.
      console.warn("Streaming unavailable, falling back to buffered response:", err);
      const response = await this.chat(userId, { ...request, stream: false });
      yield { type: "text", delta: response.content };
      yield {
        type: "done",
        finishReason: response.toolCalls?.length ? "tool_calls" : response.finishReason,
        model: response.model,
        id: response.id,
        usage: response.usage,
      };
    }
  }

  /** Shared request logging so streaming and non-streaming stay consistent. */
  private async logRequest(
    userId: string,
    entry: { provider: string; model: string; usage: TokenUsage; latencyMs: number },
  ) {
    const price = await priceFor(entry.provider, entry.model);
    const { cost, unpriced } = computeCost(price, entry.provider, entry.usage);

    await prisma.request.create({
      data: {
        userId,
        provider: entry.provider,
        model: entry.model,
        inputTokens: entry.usage.inputTokens,
        outputTokens: entry.usage.outputTokens,
        cacheReadTokens: entry.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: entry.usage.cacheWriteTokens ?? 0,
        cost,
        unpriced,
        latencyMs: entry.latencyMs,
        status: "success",
      },
    });
  }
}

export const providerService = new ProviderService();
