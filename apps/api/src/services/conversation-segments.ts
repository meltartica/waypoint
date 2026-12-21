/**
 * Folding a provider's stream events into the transcript's segment shape.
 *
 * Pure, and separated from the runner for the file budget - which is also the honest seam: this file
 * knows what a thought, a tool call and a text run look like in a stored message, while
 * `conversation-run.ts` owns starting, streaming, persisting and finishing a run.
 */
import type { Segment } from "./conversation-run.js";

export function applyEvent(segments: Segment[], event: any): void {
  switch (event?.type) {
    case "text": {
      const last = segments[segments.length - 1];
      if (last && last.kind === "text") {
        last.text = String(last.text ?? "") + event.delta;
      } else {
        closeLive(segments);
        segments.push({ kind: "text", text: String(event.delta ?? "") });
      }
      return;
    }
    case "reasoning": {
      const last = segments[segments.length - 1];
      if (last && last.kind === "thought") {
        last.text = String(last.text ?? "") + event.delta;
      } else {
        closeLive(segments);
        segments.push({ kind: "thought", text: String(event.delta ?? ""), live: true });
      }
      return;
    }
    case "tool_call": {
      /*
       * Tool-call arguments arrive as fragments keyed by `index`, so they are concatenated
       * in place. A gateway-executed tool is NOT re-emitted as a call (see AGENTS §9): its
       * result arrives as `tool_result` below.
       */
      const index = Number(event.index ?? 0);
      const existing = segments.find((s) => s.kind === "tool" && s.index === index);
      if (existing) {
        existing.arguments = String(existing.arguments ?? "") + String(event.argumentsDelta ?? "");
      } else {
        closeLive(segments);
        segments.push({
          kind: "tool",
          index,
          id: event.id ?? "",
          name: event.name ?? "",
          arguments: String(event.argumentsDelta ?? ""),
        });
      }
      return;
    }
    case "tool_result": {
      // Matched by CALL ID, not position: a gateway-executed tool reports the id of the
      // call it answers, and the two can arrive in either order across servers.
      const existing = segments.find((s) => s.kind === "tool" && s.id === event.id);
      if (existing) {
        existing.ok = event.ok;
        existing.content = typeof event.content === "string" ? event.content : JSON.stringify(event.content ?? "");
        existing.durationMs = event.durationMs;
        // A document the turn produced: the card is rebuilt from this, so a reload keeps it.
        if (event.document) existing.document = event.document;
      }
      return;
    }
    case "done": {
      // The authoritative finish: clear every live marker so nothing spins forever.
      closeLive(segments);
      return;
    }
    default:
      return;
  }
}

/** Clear live markers, so a finished run and its final snapshot have no spinner. */
export function closeLive(segments: Segment[]): void {
  for (const segment of segments) {
    if (segment.kind === "thought" || segment.kind === "tool") delete segment.live;
  }
}

/** The plain-text fallback stored alongside the segments (export, search, non-segment readers). */
export function textOf(segments: Segment[]): string {
  return segments
    .filter((s) => s.kind === "text")
    .map((s) => String(s.text ?? ""))
    .join("\n");
}

/**
 * Start a run and return immediately.
 *
 * The caller (the route) has already checked that the conversation belongs to this user.
 * Everything after the first `await` happens detached: the promise is not returned, so an
 * HTTP disconnect has nothing to cancel.
 */
