import Anthropic from "@anthropic-ai/sdk";
import { contentToText, type ProviderAdapter, type ChatRequest, type ChatResponse, type Account, type StreamChunk, type TokenUsage } from "@waypoint/types";
import { TokenCounter } from "../../token-counter.js";
import { withCustomHeaders } from "../../provider-headers.js";
import {
  fromAnthropicStopReason,
  fromAnthropicToolCalls,
  toAnthropicMessages,
  toAnthropicToolChoice,
  toAnthropicTools,
} from "../../anthropic-compat.js";

export class AnthropicAdapter implements ProviderAdapter {
  name = "anthropic" as const;
  private counter = new TokenCounter();

  async chat(request: ChatRequest, account: Account): Promise<ChatResponse> {
    const client = new Anthropic({
      apiKey: account.apiKey ?? undefined,
      defaultHeaders: withCustomHeaders(undefined, account),
    });
    const start = Date.now();

    // Separate system message from conversation messages
    const systemMsg = request.messages.find((m) => m.role === "system");
    const conversationMsgs = request.messages.filter((m) => m.role !== "system");

    const tools = toAnthropicTools(request);
    const toolChoice = toAnthropicToolChoice(request.toolChoice);

    const response = await client.messages.create(
      {
        model: request.model,
        max_tokens: request.maxTokens ?? 4096,
        system: systemMsg ? contentToText(systemMsg.content) : undefined,
        messages: toAnthropicMessages(conversationMsgs) as any,
        temperature: request.temperature,
        ...(tools ? { tools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice as any } : {}),
      },
      // The caller's disconnect cancels the upstream generation.
      { signal: request.signal },
    );

    const textBlock = response.content.find((b) => b.type === "text") as
      | { type: "text"; text: string }
      | undefined;
    const usage: TokenUsage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      // The SDK already returns these; they were being discarded.
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };

    const toolCalls = fromAnthropicToolCalls(response.content);

    return {
      id: response.id,
      provider: "anthropic",
      model: response.model,
      content: textBlock?.text ?? "",
      finishReason: fromAnthropicStopReason(response.stop_reason),
      usage,
      latencyMs: Date.now() - start,
      ...(toolCalls ? { toolCalls } : {}),
    };
  }

  async *stream(request: ChatRequest, account: Account): AsyncGenerator<StreamChunk> {
    const client = new Anthropic({
      apiKey: account.apiKey ?? undefined,
      defaultHeaders: withCustomHeaders(undefined, account),
    });
    const systemMsg = request.messages.find((m) => m.role === "system");
    const conversationMsgs = request.messages.filter((m) => m.role !== "system");

    const tools = toAnthropicTools(request);
    const toolChoice = toAnthropicToolChoice(request.toolChoice);

    const stream = client.messages.stream(
      {
        model: request.model,
        max_tokens: request.maxTokens ?? 4096,
        system: systemMsg ? contentToText(systemMsg.content) : undefined,
        messages: toAnthropicMessages(conversationMsgs) as any,
        temperature: request.temperature,
        ...(tools ? { tools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice as any } : {}),
      },
      { signal: request.signal },
    );

    // Anthropic streams structured events; text arrives as `text_delta`, tool
    // arguments as `input_json_delta` fragments, and usage on `message_delta`.
    let toolIndex = -1;
    const toolIndexes = new Map<number, number>();

    for await (const event of stream) {
      if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        toolIndex++;
        toolIndexes.set(event.index, toolIndex);
        yield {
          id: "",
          events: [
            {
              type: "tool_call",
              index: toolIndex,
              id: event.content_block.id,
              name: event.content_block.name,
            },
          ],
        };
        continue;
      }

      if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") {
          yield { id: "", events: [{ type: "text", delta: event.delta.text }] };
        } else if (event.delta.type === "thinking_delta") {
          // Extended thinking. Kept off the `text` channel so the scratchpad
          // never reaches the assistant's visible reply.
          yield { id: "", events: [{ type: "reasoning", delta: event.delta.thinking }] };
        } else if (event.delta.type === "input_json_delta") {
          yield {
            id: "",
            events: [
              {
                type: "tool_call",
                index: toolIndexes.get(event.index) ?? 0,
                // A partial JSON fragment; the consumer concatenates.
                argumentsDelta: event.delta.partial_json,
              },
            ],
          };
        }
        continue;
      }

      if (event.type === "message_delta") {
        const usage = (event as any).usage;
        if (usage) {
          yield {
            id: "",
            events: [
              {
                type: "usage",
                usage: {
                  inputTokens: usage.input_tokens ?? 0,
                  outputTokens: usage.output_tokens ?? 0,
                  totalTokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
                  cacheReadTokens: usage.cache_read_input_tokens ?? 0,
                  cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
                },
              },
            ],
          };
        }
        const stop = (event as any).delta?.stop_reason;
        if (stop) {
          yield {
            id: "",
            events: [{ type: "done", finishReason: fromAnthropicStopReason(stop), model: "", id: "" }],
          };
        }
      }
    }
  }

  countTokens(text: string): number {
    return this.counter.countTokens(text);
  }

  async validateConfig(account: Account): Promise<boolean> {
    return !!account.apiKey;
  }
}
