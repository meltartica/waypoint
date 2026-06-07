import { encodingForModel } from "js-tiktoken";

let encoder: ReturnType<typeof encodingForModel> | null = null;

/**
 * Count tokens using OpenAI's tokenizer (cl100k_base).
 * Works as a reasonable approximation for all providers.
 */
export class TokenCounter {
  private getEncoder() {
    if (!encoder) {
      encoder = encodingForModel("gpt-4o");
    }
    return encoder;
  }

  countTokens(text: string): number {
    return this.getEncoder().encode(text).length;
  }

  countMessagesTokens(
    messages: { role: string; content: string }[],
  ): { inputTokens: number } {
    const enc = this.getEncoder();
    let total = 0;
    for (const msg of messages) {
      // ~4 tokens overhead per message (role, separators)
      total += 4;
      total += enc.encode(msg.role).length;
      total += enc.encode(msg.content).length;
    }
    return { inputTokens: total };
  }
}
