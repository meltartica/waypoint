/**
 * Request replay (T3-1).
 *
 * The request log could say a call cost $0.0004 with 39 input tokens and could not say
 * what was asked, so "re-run that against a different model" was impossible: the
 * messages lived only in the client's process. This module stores the normalised body
 * and replays it.
 *
 * ## What is stored, and what is deliberately not
 *
 * The projection below keeps everything that affects the answer - messages, sampling,
 * tools, tool choice - and drops everything that describes *this transport*: the abort
 * signal, the MCP opt-in, the caller's id. Replaying a `signal` would replay a
 * cancellation, and replaying `mcp: true` would re-run tool side effects.
 *
 * **Image and attachment parts are replaced by a text placeholder.** They dominate the
 * size, and a replay cannot faithfully reproduce them, so storing them would be storage
 * without use - and a silent difference between the original and the replay is worse
 * than a stated one. `strippedParts` records that it happened so the dashboard can say so.
 */

import type { ChatRequest, Message } from "@waypoint/types";
import { prisma } from "./prisma.js";

/** Cap on the stored body. Above it the body is kept truncated and NOT replayable. */
export const REPLAY_BODY_MAX_BYTES = Number(process.env.REPLAY_BODY_MAX_BYTES ?? 64 * 1024);

export interface ReplayBody {
  body: Record<string, unknown>;
  bytes: number;
  truncated: boolean;
  strippedParts: number;
}

/**
 * The storable/replayable projection of a request.
 *
 * Returns null when there is nothing worth replaying: an empty message list cannot be
 * resubmitted, so storing it would only offer a button that cannot work.
 */
export function replayableBody(request: ChatRequest): ReplayBody | null {
  if (!request.messages?.length) return null;

  let strippedParts = 0;
  const messages: Message[] = request.messages.map((message) => {
    if (typeof message.content === "string") return message;
    const parts = (message.content as unknown[]).map((part) => {
      const kind = (part as { type?: string })?.type;
      if (kind === "text") return part;
      strippedParts++;
      // Named, not dropped: a replay that quietly omitted an image would look like the
      // model ignored it.
      return { type: "text", text: `[${kind ?? "attachment"} omitted from the replay]` };
    });
    return { ...message, content: parts as Message["content"] };
  });

  const projection = {
    model: request.model,
    messages,
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { topP: request.topP } : {}),
    ...(request.stop !== undefined ? { stop: request.stop } : {}),
    ...(request.frequencyPenalty !== undefined ? { frequencyPenalty: request.frequencyPenalty } : {}),
    ...(request.presencePenalty !== undefined ? { presencePenalty: request.presencePenalty } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    ...(request.tools?.length ? { tools: request.tools } : {}),
    ...(request.toolChoice !== undefined ? { toolChoice: request.toolChoice } : {}),
  };

  const serialised = JSON.stringify(projection);
  const bytes = Buffer.byteLength(serialised, "utf8");
  if (bytes <= REPLAY_BODY_MAX_BYTES) {
    return { body: projection, bytes, truncated: false, strippedParts };
  }

  /*
   * Too large: the body is stored WITHOUT its messages, which is the part that made it
   * large, and flagged. Storing a half-cut JSON string would produce a body that parses
   * to something the caller never sent - a replay that is subtly not the request.
   */
  const trimmed = { ...projection, messages: [] };
  return {
    body: trimmed,
    bytes,
    truncated: true,
    strippedParts,
  };
}

/** Persist a request's replayable body. Never throws: logging must not fail a request. */
export async function storeRequestBody(requestId: string, stash: ReplayBody): Promise<void> {
  try {
    await prisma.requestBody.create({
      data: {
        requestId,
        body: stash.body as never,
        bytes: stash.bytes,
        truncated: stash.truncated,
        strippedParts: stash.strippedParts,
      },
    });
  } catch {
    // A duplicate (the log retried) or a database error: the request itself succeeded,
    // and the absence of a replay body only costs the replay.
  }
}

/** The stored body, or a reason it cannot be replayed. */
export async function loadRequestBody(
  requestId: string,
): Promise<{ ok: true; request: ChatRequest; strippedParts: number } | { ok: false; reason: string }> {
  const row = await prisma.requestBody.findUnique({ where: { requestId } });
  if (!row) {
    return {
      ok: false,
      reason:
        "No body was stored for this request, so it cannot be replayed. Requests made before this feature existed, cache hits, and calls through a key with logging off have no body.",
    };
  }
  if (row.truncated) {
    return {
      ok: false,
      reason: `This request was too large to store in full (${(row.bytes / 1024).toFixed(0)}KB). Replaying the part that was kept would not be the request you sent.`,
    };
  }
  const body = row.body as Record<string, unknown> | null;
  const messages = (body?.messages ?? []) as ChatRequest["messages"];
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, reason: "The stored body has no messages to replay." };
  }
  return { ok: true, request: body as unknown as ChatRequest, strippedParts: row.strippedParts };
}
