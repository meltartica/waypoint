//! Live run streaming: reasoning events carry a live marker until the next segment closes them,
//! snapshots reach subscribers immediately, and the run route exposes an SSE stream.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { applyEvent, closeLive } from "../src/services/conversation-segments.js";
import { publishRunUpdate, subscribeToRun } from "../src/services/conversation-run-live.js";

const run = readFileSync("apps/api/src/services/conversation-run.ts", "utf8");
const route = readFileSync("apps/api/src/routes/conversation-runs.ts", "utf8");
const chat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const client = readFileSync("apps/web/src/lib/run-stream.ts", "utf8");

describe("live conversation streaming", () => {
  test("a thought stays live until text or a tool starts, and done clears every marker", () => {
    const segments: any[] = [];
    applyEvent(segments, { type: "reasoning", delta: "Thinking" });
    expect(segments[0]).toMatchObject({ kind: "thought", text: "Thinking", live: true });

    applyEvent(segments, { type: "tool_call", index: 0, id: "c1", name: "load_skill", argumentsDelta: "{}" });
    expect(segments[0].live).toBeUndefined();
    expect(segments[1]).toMatchObject({ kind: "tool", name: "load_skill" });

    applyEvent(segments, { type: "reasoning", delta: "More" });
    expect(segments[2]).toMatchObject({ kind: "thought", live: true });
    applyEvent(segments, { type: "text", delta: "Answer" });
    expect(segments[2].live).toBeUndefined();
    expect(segments[3]).toMatchObject({ kind: "text", text: "Answer" });

    applyEvent(segments, { type: "reasoning", delta: "Last" });
    applyEvent(segments, { type: "done" });
    expect(segments.every((s) => !("live" in s))).toBe(true);

    applyEvent(segments, { type: "reasoning", delta: "Again" });
    closeLive(segments);
    expect(segments.every((s) => !("live" in s))).toBe(true);
  });

  test("subscribers get running snapshots and unsubscribe cleanly", () => {
    const seen: any[] = [];
    const stop = subscribeToRun("run-live-test", (snapshot) => seen.push(snapshot));
    const segments: any[] = [{ kind: "thought", text: "Reasoning", live: true }];
    publishRunUpdate("run-live-test", {
      model: "gpt-5.6-luna",
      provider: "codex",
      segments,
      startedAt: Date.now() - 50,
      firstTokenAt: null,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      status: "running",
      model: "gpt-5.6-luna",
      provider: "codex",
      message: { content: "", segments },
    });
    publishRunUpdate("run-live-test", {
      status: "done",
      model: "gpt-5.6-luna",
      provider: "codex",
      segments: [{ kind: "text", text: "Done" }],
      startedAt: Date.now() - 50,
      firstTokenAt: Date.now() - 10,
    });
    expect(seen[1]).toMatchObject({ status: "done", message: { content: "Done" } });
    expect(typeof seen[1].message.latencyMs).toBe("number");
    stop();
    publishRunUpdate("run-live-test", {
      model: null,
      provider: null,
      segments: [],
      startedAt: Date.now(),
      firstTokenAt: null,
    });
    expect(seen).toHaveLength(2);
  });

  test("the server pushes snapshots over SSE and the client uses them with a poll fallback", () => {
    expect(run).toContain('import { publishRunUpdate } from "./conversation-run-live.js"');
    expect(run).toContain("const PERSIST_EVERY_MS = 250;");
    expect(run).toContain("publishRunUpdate(runId, { model, provider, segments, usage, startedAt, firstTokenAt })");
    expect(route).toContain('conversationRunRoutes.get("/:id/runs/:runId/stream"');
    expect(route).toContain('"Content-Type": "text/event-stream"');
    expect(route).toContain('"X-Accel-Buffering": "no"');
    expect(route).not.toContain('"Connection"');
    expect(client).toContain("store.getState().auth.accessToken");
    expect(client).toContain('Accept: "text/event-stream"');
    expect(chat).toContain("streamRun(id, runId, apply, controller.signal)");
    expect(chat).toContain("segment.live === true ? { live: true } : {}");
  });
});
