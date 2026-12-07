/**
 * The incognito turn, client side.
 *
 * A plain `fetch` rather than the shared axios instance, because the response is an SSE stream and
 * axios would buffer it. That has one consequence worth stating: **this call must attach the token
 * itself.** A bare request to a protected `/api` path carries no credentials, answers 401, and the
 * interceptor's next sweep clears the session - `apps/web/tests/api-credentials.test.ts` fails the
 * suite for exactly that mistake, and this file is the one place that cannot use the shared instance.
 *
 * The frames are this route's own (`text` / `reasoning` / `done` / `error`), not OpenAI's: the
 * incognito route is not a protocol surface, and pretending otherwise would invite a client to
 * treat it as one.
 */
import { store } from "@/store"

export interface IncognitoTurn {
  model: string
  messages: { role: "user" | "assistant"; content: string }[]
  webSearch?: boolean
  mcp?: boolean
  python?: boolean
  signal: AbortSignal
  onText: (delta: string) => void
  onReasoning?: (delta: string) => void
}

/** Run one incognito turn, streaming into the callbacks. Resolves when the stream ends. */
export async function streamIncognito(turn: IncognitoTurn): Promise<void> {
  const token = store.getState().auth.accessToken
  const base = import.meta.env.VITE_API_URL ?? "/api"

  const response = await fetch(`${base}/chat/incognito`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      model: turn.model,
      messages: turn.messages,
      ...(turn.webSearch ? { webSearch: true } : {}),
      ...(turn.mcp ? { mcp: true } : {}),
      ...(turn.python ? { python: true } : {}),
    }),
    signal: turn.signal,
  })

  if (!response.ok) {
    // A refused turn answers JSON, not a stream: the body is the only thing worth showing.
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message ?? `The request was refused (${response.status}).`)
  }

  const reader = response.body?.getReader()
  if (!reader) throw new Error("The answer could not be streamed.")

  const decoder = new TextDecoder()
  let buffer = ""

  /*
   * Frames are `data: {...}\n\n`. A chunk can end mid-frame, so the tail is kept for the next read -
   * a naive per-chunk `JSON.parse` fails on exactly the long answers where streaming matters.
   */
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
      let frame: { type?: string; delta?: string; message?: string }
      try {
        frame = JSON.parse(line.slice(5).trim())
      } catch {
        continue
      }
      if (frame.type === "text" && frame.delta) turn.onText(frame.delta)
      else if (frame.type === "reasoning" && frame.delta) turn.onReasoning?.(frame.delta)
      else if (frame.type === "error") throw new Error(frame.message ?? "The answer could not be generated.")
    }
  }
}
