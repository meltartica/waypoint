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
const { fromOpenAIContent, fromOpenAIStreamChunk } = await import("@waypoint/adapters/src/openai-compat.js");
const { mistralSpec } = await import("@waypoint/adapters/src/providers/mistral/provider.js");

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

describe("Mistral adapter options", () => {
  test("enable the same wire features the spec declares", () => {
    // The declared capability and the adapter's own options are two places; when they drift the
    // toggle says on and the adapter drops the field, which is the bug that hid search and tools.
    const options = (mistralSpec.create() as any).options;
    expect(options.tools).toBe(mistralSpec.capabilities.tools);
    expect(options.vision).toBe(mistralSpec.capabilities.vision);
    expect(options.streamUsage).toBe(mistralSpec.capabilities.streamUsage);
  });
});

describe("Mistral reasoning content", () => {
  test("a thinking chunk becomes a reasoning event, not answer text", () => {
    const events = fromOpenAIStreamChunk({
      model: "mistral-medium",
      id: "1",
      choices: [
        {
          delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "17 * 23 = 391" }] }] },
          finish_reason: null,
        },
      ],
    });
    expect(events).toEqual([{ type: "reasoning", delta: "17 * 23 = 391" }]);
  });

  test("the transition chunk keeps thinking and the first answer in order", () => {
    const events = fromOpenAIContent([
      { type: "thinking", thinking: [{ type: "text", text: "done thinking" }] },
      { type: "text", text: "The answer is 391." },
    ]);
    expect(events).toEqual([
      { type: "reasoning", delta: "done thinking" },
      { type: "text", delta: "The answer is 391." },
    ]);
  });

  test("a plain string still maps exactly as before", () => {
    expect(fromOpenAIContent("hello")).toEqual([{ type: "text", delta: "hello" }]);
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
