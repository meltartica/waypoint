import { createHash } from "node:crypto";
import type { ChatRequest } from "@waypoint/types";

/**
 * OpenCode Go/Zen expect clients to identify the conversation they belong to.
 * Without it the gateway cannot route requests efficiently or reuse prompt
 * caches: https://opencode.ai/docs/go/#where-can-i-use-it
 */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

/**
 * OpenCode asks clients to identify themselves instead of sending the generic
 * SDK user agent (the OpenAI SDK would report `OpenAI/JS <version>`).
 */
export const WAYPOINT_USER_AGENT = "waypoint/1.0";

/**
 * Derive a stable session id for a conversation.
 *
 * Keyed on the conversation's stable prefix — the system prompt plus the first
 * user message — so every turn of the same conversation resolves to the same id
 * (appending turns never changes the prefix) while separate conversations stay
 * distinct. `scope` keeps unrelated callers that happen to open with the same
 * message from sharing a session, and should be the owning user id.
 */
export function opencodeSessionId(request: ChatRequest, scope = ""): string {
  const system = request.messages.find((m) => m.role === "system")?.content ?? "";
  const opening = request.messages.find((m) => m.role === "user")?.content ?? "";
  const digest = createHash("sha256")
    .update(`${scope}\u0000${system}\u0000${opening}`)
    .digest("hex");
  return `wp-${digest.slice(0, 32)}`;
}

/**
 * Headers every OpenCode chat request should carry. Pass the result of
 * `opencodeSessionId` for real conversations, or a one-off id for synthetic
 * probes (e.g. a model test) that are not part of a conversation.
 */
export function opencodeHeaders(sessionId: string): Record<string, string> {
  return {
    [OPENCODE_SESSION_HEADER]: sessionId,
    "User-Agent": WAYPOINT_USER_AGENT,
  };
}
