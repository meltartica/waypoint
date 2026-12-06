//! Which models an account can actually serve is the one thing providers do not publish: a catalogue
//! lists what the VENDOR has, not what this plan includes. Protects: the classification of a failed
//! probe (a 429 or a 401 must never be recorded as "this model is gone", because routing would then
//! avoid a working account), and the stored shape the routing filter reads.
import { describe, expect, test } from "bun:test";
import { classifyProbe, unavailableModels } from "../src/services/account-model-check";

describe("probe verdicts", () => {
  test("a refused credential is about the ACCOUNT, not the model", () => {
    for (const status of [401, 402, 403]) {
      expect(classifyProbe(status, "invalid api key")).toBe("account");
    }
  });

  test("a 403 that names the model is an ENTITLEMENT refusal for that model", () => {
    // OpenCode, verbatim: a workspace that has not enabled the model.
    expect(classifyProbe(403, "Model access is disabled. Change model access at https://opencode.ai/console/x")).toBe("model");
    // …while a bare 403 is the credential.
    expect(classifyProbe(403, "Forbidden")).toBe("account");
    expect(classifyProbe(403, "invalid api key")).toBe("account");
  });

  test("a rate limit is inconclusive: it must not be read as a dead model", () => {
    expect(classifyProbe(429, "Free usage limit reached")).toBe("throttled");
  });

  test("404 and 410 are the model", () => {
    expect(classifyProbe(404, "model not found")).toBe("model");
    // OpenCode, verbatim, for a retired id. Reading this as transient stopped a whole check on model #1.
    expect(classifyProbe(410, "Model beam-free has been deprecated.")).toBe("model");
  });

  test("a 400 is read from its message, because providers disagree", () => {
    // Groq: model_not_found. Mistral: Invalid model. Cohere-style: unsupported.
    expect(classifyProbe(400, "The model `gpt-oss-120b` does not exist")).toBe("model");
    expect(classifyProbe(400, "Invalid model")).toBe("model");
    expect(classifyProbe(400, "This model is not supported for your plan")).toBe("model");
    expect(classifyProbe(422, "model deprecat")).toBe("model");
    // A 400 about the REQUEST is not a verdict on the model.
    expect(classifyProbe(400, "messages: field required")).toBe("transient");
  });

  test("server errors are transient, never a recorded refusal", () => {
    expect(classifyProbe(500, "internal")).toBe("transient");
    expect(classifyProbe(502, "bad gateway")).toBe("transient");
    expect(classifyProbe(null, "socket hang up")).toBe("transient");
  });
});

describe("the stored refusal list", () => {
  test("reads what the check wrote", () => {
    const stored = { checkedAt: "2026-12-06T07:00:00Z", unavailable: ["gpt-4o", "o1-preview"] };
    expect([...unavailableModels(stored)]).toEqual(["gpt-4o", "o1-preview"]);
  });

  test("an account never checked has refused nothing", () => {
    for (const value of [null, undefined, {}, { unavailable: null }, { unavailable: "nope" }]) {
      expect(unavailableModels(value).size).toBe(0);
    }
  });
});
