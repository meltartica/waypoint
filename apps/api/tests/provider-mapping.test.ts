/*
 * The provider translation traps.
 *
 * These are the mappings where getting the shape wrong produces a REQUEST THAT SUCCEEDS
 * and an answer that is wrong or missing - a nameless tool the model cannot call, a vector
 * silently misdecoded, an auth prompt that reads as a malformed request. None of them can be
 * caught by a typecheck, which is why each has a test.
 */
import { describe, expect, test } from "bun:test";

const { toCodexTools, splitInstructions } = await import("@waypoint/adapters/src/providers/codex/adapter.js");
const { cacheKeyFor, promptTextFor } = await import("../src/services/prompt-cache.js");

describe("Codex tool definitions", () => {
  test("the flat Responses shape, NOT Chat Completions' nested one", () => {
    const tools = toCodexTools({
      model: "m",
      messages: [],
      tools: [{ name: "get_weather", description: "d", parameters: { type: "object" } }],
    } as never) as any[];
    expect(tools[0].name).toBe("get_weather");
    // A nested `{type, function:{…}}` is accepted by the API as a tool with NO NAME, so
    // the model is offered a tool it cannot call and the failure looks like the model
    // declining. This assertion is the whole reason the test exists.
    expect(tools[0].function).toBeUndefined();
    expect(tools[0].parameters).toEqual({ type: "object" });
  });

  test("a schema is always present, because the API requires one", () => {
    const tools = toCodexTools({ model: "m", messages: [], tools: [{ name: "noop" }] } as never) as any[];
    expect(tools[0].parameters).toEqual({ type: "object", properties: {} });
  });

  test("no tools means NO tools field, so a plain request is unchanged", () => {
    expect(toCodexTools({ model: "m", messages: [] } as never)).toBeUndefined();
  });
});

describe("Codex message translation", () => {
  test("a tool result becomes function_call_output, and the call is replayed first", () => {
    const { input, instructions } = splitInstructions({
      model: "m",
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "weather?" },
        { role: "assistant", content: "checking", toolCalls: [{ id: "call_1", name: "get_weather", arguments: "{}" }] },
        { role: "tool", toolCallId: "call_1", content: '{"t":21}' },
      ],
    } as never);
    expect(instructions).toBe("be terse");
    const types = input.map((item: any) => item.type ?? item.role);
    // `role: "tool"` is not a valid Responses role, so the second round of a tool loop
    // would be rejected outright without this translation.
    expect(types).toEqual(["user", "function_call", "assistant", "function_call_output"]);
    const output = input.find((i: any) => i.type === "function_call_output") as any;
    expect(output.call_id).toBe("call_1");
    expect(output.output).toBe('{"t":21}');
  });

  test("a tool result with no call id is dropped rather than sent uncorrelated", () => {
    const { input } = splitInstructions({ model: "m", messages: [{ role: "tool", content: "x" }] } as never);
    expect(input).toHaveLength(0);
  });
});

describe("the prompt cache key", () => {
  const base = (over: Record<string, unknown> = {}) => ({
    model: "m",
    temperature: 0,
    maxTokens: 100,
    messages: [{ role: "user", content: "hello" }],
    ...over,
  });

  test("only an EXPLICIT temperature 0 is cacheable", () => {
    expect(cacheKeyFor(base() as never)).not.toBeNull();
    // An absent temperature is the provider's default, which is not 0 for any provider
    // here - treating it as deterministic would cache creative answers.
    expect(cacheKeyFor(base({ temperature: undefined }) as never)).toBeNull();
    expect(cacheKeyFor(base({ temperature: 1 }) as never)).toBeNull();
  });

  test("the agent loop and web search are never cached", () => {
    // Their output is not a function of the prompt: tools have side effects.
    expect(cacheKeyFor(base({ mcp: true }) as never)).toBeNull();
    expect(cacheKeyFor(base({ webSearch: true }) as never)).toBeNull();
    expect(cacheKeyFor(base({ mcpServers: ["s"] }) as never)).toBeNull();
  });

  test("transport noise does not change the key, but sampling does", () => {
    const withNoise = cacheKeyFor(base({ stream: true, user: "u1", mcp: false }) as never);
    expect(withNoise).toBe(cacheKeyFor(base() as never));
    expect(cacheKeyFor(base({ maxTokens: 200 }) as never)).not.toBe(cacheKeyFor(base() as never));
    expect(cacheKeyFor(base({ messages: [{ role: "user", content: "other" }] }) as never)).not.toBe(
      cacheKeyFor(base() as never),
    );
  });

  test("the cached entry's prompt preview is the conversation, not the scaffolding", () => {
    // The preview is what the dashboard shows for a stored entry, so it must be the
    // prompt the caller sent - and never the assistant's own answer, which would let a
    // cache entry look like it answered itself.
    const text = promptTextFor({
      model: "m",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "ask" },
        { role: "assistant", content: "answer" },
      ],
    } as never);
    expect(text).toContain("sys");
    expect(text).toContain("ask");
    expect(text).not.toContain("answer");
  });
});
