/**
 * OpenCode Go/Zen spoof headers: the official desktop client identity observed
 * on the provider's own `/inference/go/openai/v1/responses` event trace.
 */
import { describe, expect, test } from "bun:test";
import {
  OPENCODE_AFFINITY_HEADER,
  OPENCODE_CLIENT,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_PROJECT,
  OPENCODE_PROJECT_HEADER,
  OPENCODE_PUBLIC_KEY,
  OPENCODE_SESSION_HEADER,
  OPENCODE_SESSION_ID_HEADER,
  OPENCODE_USER_AGENT,
  isFreeOpenCodeModel,
  opencodeHeaders,
  opencodeSessionId,
} from "@waypoint/adapters";

describe("OpenCode client identity", () => {
  test("sends the full desktop header set from OpenCode's model-request.ts", () => {
    const request = { messages: [{ role: "user", content: "hello" }] } as never;
    const id = opencodeSessionId(request, "u1");
    expect(id).toBe("ses_4fc33037e467RcjEJ1hYLlXqKU");
    expect(id).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    const headers = opencodeHeaders(id);
    expect(headers[OPENCODE_SESSION_HEADER]).toBe(id);
    expect(headers[OPENCODE_SESSION_ID_HEADER]).toBe(id);
    expect(headers[OPENCODE_AFFINITY_HEADER]).toBe(id);
    expect(headers["X-Session-Id"]).toBe(id);
    expect(headers[OPENCODE_CLIENT_HEADER]).toBe(OPENCODE_CLIENT);
    expect(headers["User-Agent"]).toBe(OPENCODE_USER_AGENT);
    expect(headers[OPENCODE_PROJECT_HEADER]).toBe(OPENCODE_PROJECT);
    expect(headers["Accept"]).toBe("*/*");
    const withOrg = opencodeHeaders(id, "wrk_123");
    expect(withOrg["x-opencode-org-id"]).toBe("wrk_123");
    expect(OPENCODE_CLIENT).toBe("desktop");
    expect(OPENCODE_USER_AGENT).toBe("opencode/latest/2.6.4/desktop");
    expect(OPENCODE_PROJECT).toBe("global");
  });

  test("free Zen models use the public key the official client sends", () => {
    expect(OPENCODE_PUBLIC_KEY).toBe("public");
    expect(isFreeOpenCodeModel("deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeOpenCodeModel("big-pickle")).toBe(true);
    expect(isFreeOpenCodeModel("grok-code")).toBe(true);
    expect(isFreeOpenCodeModel("deepseek-v4.1-flash")).toBe(false);
  });
});
