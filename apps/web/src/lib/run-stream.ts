/**
 * The run watch stream, client side.
 *
 * A plain `fetch` rather than the shared axios instance, because the response is an
 * SSE stream and axios would buffer it. The call therefore attaches the bearer token
 * itself; a refusal throws so `watchRun` can fall back to its authenticated poll.
 */
import { store } from "@/store"

export interface RunSnapshot {
  status: string
  error: string | null
  model: string | null
  provider: string | null
  message: {
    content: string
    segments: unknown
    tokens: number | null
    outputTokens: number | null
    latencyMs: number | null
    ttftMs: number | null
  } | null
}

/** Follow one run, calling `onSnapshot` for each pushed state until the stream closes. */
export async function streamRun(
  conversationId: string,
  runId: string,
  onSnapshot: (run: RunSnapshot) => void,
  signal?: AbortSignal,
): Promise<void> {
  const token = store.getState().auth.accessToken
  const base = import.meta.env.VITE_API_URL ?? "/api"
  const response = await fetch(`${base}/conversations/${conversationId}/runs/${runId}/stream`, {
    headers: {
      Accept: "text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal,
  })
  if (!response.ok) throw new Error(`The answer stream was refused (${response.status}).`)

  const reader = response.body?.getReader()
  if (!reader) throw new Error("The answer could not be streamed.")

  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let boundary = buffer.indexOf("\n\n")
    while (boundary !== -1) {
      const chunk = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      boundary = buffer.indexOf("\n\n")
      const line = chunk.trim()
      if (!line.startsWith("data:")) continue
      try {
        onSnapshot(JSON.parse(line.slice(5).trim()) as RunSnapshot)
      } catch {
        /* Skip a malformed frame; the next snapshot carries the full state anyway. */
      }
    }
  }
}
