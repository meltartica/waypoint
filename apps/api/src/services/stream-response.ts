/**
 * SSE/NDJSON writing that survives the client hanging up.
 *
 * Every streaming route wraps its raw controller in this. Two things go wrong
 * without it, and both only appear once cancellation is actually wired up (see
 * `ChatRequest.signal`):
 *
 *  - Once the client disconnects, Bun cancels the response stream, and
 *    `controller.enqueue()` on a cancelled stream throws. The throw lands inside
 *    the route's own `catch`, whose first action is another `enqueue` — so the
 *    cancellation surfaced as an exception escaping `start()` instead of as a
 *    clean end of stream.
 *  - The terminal frame (`data: [DONE]`, `message_stop`) is written after the
 *    provider generator returns. For an aborted request there is nobody to
 *    receive it, and writing it is what triggered the throw above.
 *
 * Deliberately not a queue or a buffer: it adds no latency and holds no backpressure
 * state, because the response is written straight through exactly as before.
 */
export interface GuardedController<T> {
  enqueue(chunk: T): void;
  close(): void;
}

export function guardedController<T>(
  raw: ReadableStreamDefaultController<T>,
  signal?: AbortSignal,
): GuardedController<T> {
  return {
    enqueue(chunk: T) {
      // Checked before the try so an aborted stream does no work at all, rather
      // than building a frame and discarding it.
      if (signal?.aborted) return;
      try {
        raw.enqueue(chunk);
      } catch {
        // The stream was cancelled between the check and the write.
      }
    },
    close() {
      try {
        raw.close();
      } catch {
        // Already closed or cancelled: nothing to release.
      }
    },
  };
}
