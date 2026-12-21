//! Provider-qualified model ids: `/v1/models` publishes models.dev-prefixed ids so clients
//! such as OpenCode can resolve display names and limits, while requests still accept the
//! legacy bare ids (including Groq ids that themselves contain a slash).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseQualifiedModel, providerQualifiedId } from "../src/services/model-reference.js";

const modelsRoute = readFileSync("apps/api/src/routes/models.ts", "utf8");
const provider = readFileSync("apps/api/src/services/provider.ts", "utf8");
const auth = readFileSync("apps/api/src/middleware/protocol-auth.ts", "utf8");

describe("provider-qualified model ids", () => {
  test("the wire prefix is the models.dev catalog id", () => {
    expect(providerQualifiedId("groq", "openai/gpt-oss-20b")).toBe("groq/openai/gpt-oss-20b");
    expect(providerQualifiedId("codex", "gpt-5.6-luna")).toBe("openai/gpt-5.6-luna");
    expect(providerQualifiedId("opencode_zen", "mimo-v2.6-flash-free")).toBe("opencode/mimo-v2.6-flash-free");
    expect(providerQualifiedId("opencode_go", "muse-ember-1.1")).toBe("opencode-go/muse-ember-1.1");
    expect(providerQualifiedId("mistral", "zai-glm-5")).toBe("mistral/zai-glm-5");
  });

  test("only known catalog prefixes parse, and the raw id keeps its own slashes", () => {
    expect(parseQualifiedModel("groq/openai/gpt-oss-20b")).toEqual({
      prefix: "groq",
      raw: "openai/gpt-oss-20b",
      providers: ["groq"],
    });
    expect(parseQualifiedModel("openai/gpt-5.6-luna")?.providers).toContain("codex");
    expect(parseQualifiedModel("opencode-go/muse-ember-1.1")).toMatchObject({ providers: ["opencode_go"] });
    expect(parseQualifiedModel("mimo-v2.6-flash-free")).toBeNull();
    expect(parseQualifiedModel("unknown-provider/model")).toBeNull();
    expect(parseQualifiedModel("@slug/model")).toBeNull();
  });

  test("the listing qualifies ids and the request path resolves both forms", () => {
    expect(modelsRoute).toContain("providerQualifiedId(entry.provider ?? entry.owned_by, entry.id)");
    expect(modelsRoute).toContain("data: [...catalog, ...aliasEntries]");
    expect(provider).toContain("resolveModelReference(incoming, caller)");
    expect(provider).toContain("pinnedProviders.length ? { provider: { in: pinnedProviders } } : {}");
    expect(provider).not.toContain("async function resolveAlias");
    expect(auth).toContain("resolveModelReference({ model } as ChatRequest");
  });
});
