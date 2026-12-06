/**
 * Whether a tool request reaches the provider at all.
 *
 * The reported bug was a silent one: the chat UI asked for `web_search`, the gateway built the
 * tool surface, and the adapter dropped the array because the PROVIDER spec said `tools: false`.
 * The model then answered "I cannot search the web" - a refusal that reads as the feature being
 * broken, with nothing in any log to say the tool never left the process.
 *
 * Two invariants, both of which are one line and both invisible to every other kind of test:
 *
 *  1. A provider whose wire format accepts `tools` must say so, or no model on it can ever be
 *     offered one. Per-MODEL capability is the gateway's decision (catalogue `tool_call`).
 *  2. When the model may not take tools, the request sent upstream must carry NONE - assigned,
 *     not conditionally merged, because `{...request}` puts the caller's array straight back.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const provider = readFileSync("apps/api/src/services/provider.ts", "utf8");
const capabilities = readFileSync("apps/api/src/services/model-capabilities.ts", "utf8");
const groq = readFileSync("packages/adapters/src/providers/groq/provider.ts", "utf8");

describe("the model capability gate", () => {
  test("is decided by the catalogue, not the provider spec", () => {
    // Moved to its own module when `provider.ts` hit its file budget; the gate itself must still
    // be a per-MODEL lookup, and `provider.ts` must still go through it.
    expect(capabilities).toContain("export async function modelTakesTools");
    expect(capabilities).toContain("config?.tool_call !== false");
    expect(provider).toContain("modelTakesTools(request.model)");
  });

  test("assigns the tool list, so a dropped surface stays dropped", () => {
    expect(provider).toContain("tools: effectiveTools");
    // The old conditional spread left the caller's tools in place whenever the gateway added none.
    expect(provider).not.toContain("...(effectiveTools?.length ? { tools: effectiveTools } : {})");
  });
});

describe("a provider whose wire accepts tools says so", () => {
  test("groq is on, with the per-model gate carrying the exceptions", () => {
    expect(groq).toContain("capabilities: { tools: true");
    expect(groq).toContain("tools: true");
  });
});

describe("a tool loop that spent its rounds owes prose", () => {
  test("the cap runs one final tool-free turn instead of ending silently", () => {
    // The reported symptom: a spinner that resolved into an empty bubble.
    expect(provider).toContain("if (capped && !sawText)");
    expect(provider).toContain("Stop searching. Summarise what you already found");
    // And if even that says nothing, the caller is told, not shown a blank turn.
    expect(provider).toContain("could not put together a summary");
  });
});
