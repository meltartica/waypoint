import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import api from "../lib/api";

/**
 * Conversations and saved prompts.
 *
 * The chat page already streams its own responses over `fetch` rather than
 * axios, because SSE needs the raw body. Everything NON-streaming goes through
 * the shared axios client, so auth headers and 401 handling stay in one place.
 */

// ─── Types ─────────────────────────────────────────────────────────

export interface ConversationSummary {
  id: string;
  title: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

/**
 * A stored message.
 *
 * `segments` is typed loosely on purpose. It is the client's own render shape,
 * round-tripped through the server verbatim, and the authoritative type lives in
 * the chat page. Re-declaring it here would mean two definitions that have to be
 * kept in step, and a mismatch would only surface at render time.
 */
export interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  segments: unknown;
  attachments: { name: string; size: number }[] | null;
  provider: string | null;
  model: string | null;
  tokens: number | null;
  latency: number | null;
  outputTokens: number | null;
  ttftMs: number | null;
  createdAt: string;
}

export interface ConversationDetail extends ConversationSummary {
  systemPrompt: string | null;
  temperature: number | null;
  maxTokens: number | null;
  messages: StoredMessage[];
}

export interface SavedPrompt {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/** A message as the chat sends it for storage. */
export interface OutgoingMessage {
  role: "user" | "assistant";
  content: string;
  segments?: unknown;
  attachments?: { name: string; size: number }[];
  provider?: string;
  model?: string;
  tokens?: number;
  latency?: number;
  outputTokens?: number;
  ttftMs?: number;
}

// ─── Conversations ─────────────────────────────────────────────────

export function useConversations() {
  return useQuery({
    queryKey: ["conversations"],
    queryFn: () =>
      api.get("/conversations").then((r) => r.data.data as ConversationSummary[]),
    // Refetch on focus: a conversation opened in another tab should appear here
    // rather than the list going quietly stale.
    refetchOnWindowFocus: true,
  });
}

export function useConversation(id: string | null) {
  return useQuery({
    queryKey: ["conversation", id],
    queryFn: () =>
      api.get(`/conversations/${id}`).then((r) => r.data.data as ConversationDetail),
    // Nothing to fetch without an id; the chat starts a new one on first send.
    enabled: !!id,
  });
}

export function useCreateConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post("/conversations").then((r) => r.data.data as ConversationSummary),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversations"] }),
  });
}

export function useUpdateConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...patch
    }: {
      id: string;
      title?: string;
      pinned?: boolean;
      systemPrompt?: string | null;
      temperature?: number | null;
      maxTokens?: number | null;
    }) => api.patch(`/conversations/${id}`, patch).then((r) => r.data.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["conversations"] });
      qc.invalidateQueries({ queryKey: ["conversation", vars.id] });
    },
  });
}

export function useDeleteConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/conversations/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversations"] }),
  });
}

/**
 * Append messages to a conversation.
 *
 * Mutation only — the chat calls it fire-and-forget after a turn settles, so a
 * storage failure cannot break an answer the user has already received. It
 * invalidates the list so the sidebar's ordering and title update.
 */
export function useAppendMessages() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, messages }: { id: string; messages: OutgoingMessage[] }) =>
      api.post(`/conversations/${id}/messages`, { messages }).then((r) => r.data.data),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: ["conversations"] });
      qc.invalidateQueries({ queryKey: ["conversation", vars.id] });
    },
  });
}

// ─── Saved prompts ─────────────────────────────────────────────────

export function useSavedPrompts() {
  return useQuery({
    queryKey: ["saved-prompts"],
    queryFn: () => api.get("/conversations/prompts/all").then((r) => r.data.data as SavedPrompt[]),
  });
}

export function useCreatePrompt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { title: string; body: string }) =>
      api.post("/conversations/prompts/all", data).then((r) => r.data.data as SavedPrompt),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["saved-prompts"] }),
  });
}

export function useDeletePrompt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/conversations/prompts/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["saved-prompts"] }),
  });
}
