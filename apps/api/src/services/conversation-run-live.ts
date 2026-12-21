/**
 * Live run updates for watchers, owned by the API process running the turn.
 *
 * The transcript row in Postgres is flushed on an interval so a reload or another
 * replica can resume; that interval is fine for durability and too slow for the
 * chat shell, where reasoning must start animating the moment the model thinks
 * it. Every provider event therefore publishes a snapshot to in-process
 * subscribers (the run SSE route), and the persisted row remains the fallback.
 */
import { textOf } from "./conversation-segments.js";
import type { Segment } from "./conversation-run.js";

export interface RunUpdateInput {
  status?: "running" | "done" | "error" | "cancelled";
  error?: string | null;
  model: string | null;
  provider: string | null;
  segments: Segment[];
  usage?: { total_tokens?: number | null; completion_tokens?: number | null } | null;
  startedAt: number;
  firstTokenAt: number | null;
}

export interface RunSnapshot {
  status: string;
  error: string | null;
  model: string | null;
  provider: string | null;
  message: {
    content: string;
    segments: unknown;
    provider: string | null;
    model: string | null;
    tokens: number | null;
    outputTokens: number | null;
    latencyMs: number | null;
    ttftMs: number | null;
  };
}

type Listener = (snapshot: RunSnapshot) => void;

const listeners = new Map<string, Set<Listener>>();

/** Listen for live snapshots of one run. The returned function always unsubscribes. */
export function subscribeToRun(runId: string, listener: Listener): () => void {
  let set = listeners.get(runId);
  if (!set) {
    set = new Set();
    listeners.set(runId, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) listeners.delete(runId);
  };
}

/** Build the same envelope as `GET .../runs/:runId` from in-memory state and push it. */
export function publishRunUpdate(runId: string, input: RunUpdateInput): void {
  const set = listeners.get(runId);
  if (!set || set.size === 0) return;
  const snapshot: RunSnapshot = {
    status: input.status ?? "running",
    error: input.error ?? null,
    model: input.model,
    provider: input.provider,
    message: {
      content: textOf(input.segments),
      segments: input.segments,
      provider: input.provider,
      model: input.model,
      tokens: input.usage?.total_tokens ?? null,
      outputTokens: input.usage?.completion_tokens ?? null,
      latencyMs: input.status && input.status !== "running" ? Date.now() - input.startedAt : null,
      ttftMs: input.firstTokenAt ? input.firstTokenAt - input.startedAt : null,
    },
  };
  for (const listener of set) {
    try {
      listener(snapshot);
    } catch {
      /* A dead SSE connection must not stop the run or the other watchers. */
    }
  }
}
