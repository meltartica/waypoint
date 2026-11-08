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
  /** The folder this chat is filed under, or null for Unfiled. */
  folderId: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /**
   * Present only on a search result: whether the term was found in the title or in a
   * message, and for a message match a window of text around it.
   *
   * The reason a row matched has to come from the server, because the list only carries
   * titles and a match deep inside a transcript is otherwise unexplainable.
   */
  matchedIn?: "title" | "message";
  snippet?: string | null;
}

/**
 * A user-made folder in the history sidebar.
 *
 * One chat belongs to at most one folder, so this is a plain grouping rather
 * than a label set — see the schema comment for why.
 */
export interface ConversationFolder {
  id: string;
  name: string;
  /** The user's own order; lower sorts first. */
  position: number;
  count: number;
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

/**
 * The conversation list, optionally filtered by a search term.
 *
 * The search runs on the SERVER, and the query key includes the term so results are cached
 * per term. Filtering the already-loaded list in the browser would look identical for the
 * 200 most recent chats and then silently fail for the old thread that searching is for.
 */
export function useConversations(search?: string) {
  const term = (search ?? "").trim();
  return useQuery({
    queryKey: ["conversations", term],
    queryFn: () =>
      api
        .get("/conversations", { params: term ? { search: term } : {} })
        .then((r) => r.data.data as ConversationSummary[]),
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
      /** `null` unfiles the chat; omit to leave it where it is. */
      folderId?: string | null;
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

// ─── Folders ───────────────────────────────────────────────────────

export function useFolders() {
  return useQuery({
    queryKey: ["conversation-folders"],
    queryFn: () =>
      api.get("/conversations/folders").then((r) => r.data.data as ConversationFolder[]),
  });
}

export function useCreateFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      api.post("/conversations/folders", { name }).then((r) => r.data.data as ConversationFolder),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversation-folders"] }),
  });
}

export function useUpdateFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...patch }: { id: string; name?: string; position?: number }) =>
      api.patch(`/conversations/folders/${id}`, patch).then((r) => r.data.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversation-folders"] }),
  });
}

/**
 * Delete a folder.
 *
 * The chats inside it are NOT deleted — the server nulls their `folderId`
 * (`onDelete: SetNull`), so they reappear under Unfiled. The conversations list
 * is invalidated too, because every chat that was in the folder now renders in a
 * different section.
 *
 * A failed delete is surfaced by the caller rather than swallowed: the 409 on a
 * duplicate name is the only expected error here, but a 404 means the folder was
 * already gone in another tab and the sidebar is stale.
 */
export function useDeleteFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/conversations/folders/${id}`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["conversation-folders"] });
      qc.invalidateQueries({ queryKey: ["conversations"] });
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
