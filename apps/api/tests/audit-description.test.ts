/**
 * Audit descriptions and date ranges: coarse mutations must read as what
 * happened, legacy labels upgrade on read, and date windows bound the trail.
 */
import { describe, expect, test } from "bun:test";
import {
  AUDIT_RANGES,
  auditRangeSince,
  describeCoarseMutation,
  isAuditRange,
  presentAuditRow,
} from "../src/services/audit-description.js";

describe("audit coarse mutation descriptions", () => {
  test("describes conversation routes instead of exposing the HTTP path", () => {
    expect(describeCoarseMutation("POST", "/conversations")).toMatchObject({
      targetType: "conversation",
      targetLabel: "New conversation",
      action: "create",
    });
    expect(describeCoarseMutation("POST", "/conversations/conv1/messages")).toMatchObject({
      targetType: "message",
      targetLabel: "Message in conversation",
      action: "send",
      targetId: "conv1",
    });
    expect(describeCoarseMutation("PATCH", "/conversations/conv1")).toMatchObject({
      targetType: "conversation",
      targetLabel: "Conversation",
      action: "update",
      targetId: "conv1",
    });
  });

  test("describes provider, OAuth and model actions with readable names", () => {
    expect(describeCoarseMutation("POST", "/providers/opencode_zen/models/sync")).toMatchObject({
      targetType: "provider",
      targetLabel: "Models for OpenCode Zen",
      action: "sync",
      targetId: "opencode_zen",
    });
    expect(describeCoarseMutation("POST", "/providers/groq/models/test")).toMatchObject({
      targetLabel: "Models for Groq",
      action: "test",
    });
    expect(describeCoarseMutation("POST", "/oauth/opencode_zen/account/start")).toMatchObject({
      targetType: "account",
      targetLabel: "Sign-in for OpenCode Zen",
      action: "start",
    });
    expect(describeCoarseMutation("POST", "/models/toggle")).toMatchObject({
      targetType: "model",
      targetLabel: "Model visibility",
      action: "toggle",
    });
  });

  test("never falls back to a raw method and path", () => {
    const described = describeCoarseMutation("PATCH", "/some-new-resource/123");
    expect(described.targetLabel).toBe("Some New Resource");
    expect(described.targetId).toBe("123");
    expect(described.action).toBe("update");
    expect(described.targetLabel).not.toContain("/");
    expect(described.targetLabel).not.toContain("PATCH");
  });

  test("upgrades legacy stored coarse rows on read, including action and type", () => {
    expect(
      presentAuditRow({
        targetLabel: "POST /conversations",
        targetType: "request",
        targetId: null,
        action: "create",
      }),
    ).toMatchObject({
      targetType: "conversation",
      targetLabel: "New conversation",
      action: "create",
    });
    expect(
      presentAuditRow({
        targetLabel: "POST /providers/groq/models/test",
        targetType: "request",
        targetId: null,
        action: "create",
      }),
    ).toMatchObject({
      targetType: "provider",
      targetLabel: "Models for Groq",
      action: "test",
      targetId: "groq",
    });
    expect(presentAuditRow({ targetLabel: "My account" }).targetLabel).toBe("My account");
    expect(presentAuditRow({ targetLabel: null }).targetLabel).toBeNull();
  });
});

describe("audit date ranges", () => {
  test("computes the lookback start and validates range names", () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    expect(auditRangeSince("all", now)).toBeNull();
    expect(auditRangeSince("24h", now)?.getTime()).toBe(now - 24 * 60 * 60 * 1000);
    expect(auditRangeSince("7d", now)?.getTime()).toBe(now - 7 * 24 * 60 * 60 * 1000);
    expect(auditRangeSince("30d", now)?.getTime()).toBe(now - 30 * 24 * 60 * 60 * 1000);
    expect(auditRangeSince("90d", now)?.getTime()).toBe(now - 90 * 24 * 60 * 60 * 1000);
    expect(AUDIT_RANGES).toContain("30d");
    expect(isAuditRange("all")).toBe(true);
    expect(isAuditRange("1y")).toBe(false);
  });
});
