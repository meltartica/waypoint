/**
 * OpenCode Go/Zen client identity and session headers.
 *
 * Mirrors OpenCode's `session/model-request.ts`: a stable `ses_<12hex><14base62>`
 * session id on three affinity headers, the exact desktop User-Agent and client
 * header, project header, and the literal `public` bearer for free Zen models.
 */
import { createHash } from "node:crypto";
import type { ChatRequest } from "@waypoint/types";

/**
 * OpenCode Go/Zen expect clients to identify the conversation they belong to.
 * Without it the gateway cannot route requests efficiently or reuse prompt
 * caches: https://opencode.ai/docs/go/#where-can-i-use-it
 */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";
export const OPENCODE_SESSION_ID_HEADER = "x-opencode-session-id";
export const OPENCODE_AFFINITY_HEADER = "x-session-affinity";
export const OPENCODE_PROJECT_HEADER = "x-opencode-project";
export const OPENCODE_ORG_HEADER = "x-opencode-org-id";
export const OPENCODE_PROJECT = "global";

/** The desktop client identity OpenCode Go/Zen greet with routing and limits. */
export const OPENCODE_CLIENT_HEADER = "x-opencode-client";
export const OPENCODE_CLIENT = "desktop";
export const OPENCODE_USER_AGENT = "opencode/latest/2.6.4/desktop";
export const OPENCODE_PUBLIC_KEY = "public";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** OpenCode ids are `ses_` + 12 lowercase hex chars + 14 base62 chars. */
function sessionSuffix(digest: Buffer): string {
  const hex = digest.subarray(0, 6).toString("hex");
  let random = "";
  for (let i = 6; i < 20; i++) random += BASE62[digest[i] % 62];
  return hex + random;
}

/**
 * The OpenCode client uses the literal `public` key when no account is signed
 * in; free Zen models accept that credential, while a service-account key is
 * refused their quota. Paid models keep the account's real key.
 */
export function isFreeOpenCodeModel(model: string): boolean {
  return model.endsWith("-free") || model === "big-pickle" || model === "grok-code";
}

export function isFreeOpenCodeRequest(request: ChatRequest): boolean {
  return isFreeOpenCodeModel(request.model);
}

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
    .digest();
  // OpenCode ids start with a descending millisecond timestamp; its free-tier
  // gate rejects ids whose time prefix is not near the current date. Anchor the
  // timestamp to the UTC day and take the time-of-day from the conversation
  // hash so the id stays stable within a day.
  const dayStart = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const timestamp = dayStart + (digest.readUInt32BE(0) % 86_400_000);
  const value = (~(BigInt(timestamp) * 0x1000n + 1n)) & ((1n << 48n) - 1n);
  const hex = value.toString(16).padStart(12, "0");
  return `ses_${hex}${sessionSuffix(digest).slice(12)}`;
}

/**
 * Headers every OpenCode chat request should carry. Pass the result of
 * `opencodeSessionId` for real conversations, or a one-off id for synthetic
 * probes (e.g. a model test) that are not part of a conversation.
 */
export function opencodeHeaders(sessionId: string, orgId?: string | null): Record<string, string> {
  return {
    "Accept": "*/*",
    "User-Agent": OPENCODE_USER_AGENT,
    "x-opencode-client": OPENCODE_CLIENT,
    [OPENCODE_SESSION_HEADER]: sessionId,
    [OPENCODE_SESSION_ID_HEADER]: sessionId,
    [OPENCODE_AFFINITY_HEADER]: sessionId,
    "X-Session-Id": sessionId,
    [OPENCODE_PROJECT_HEADER]: OPENCODE_PROJECT,
    ...(orgId ? { [OPENCODE_ORG_HEADER]: orgId } : {}),
  };
}
