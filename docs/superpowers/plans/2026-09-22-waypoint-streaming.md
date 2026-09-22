# Streaming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the protocol surfaces stream incrementally — real token-by-token output and incremental tool-call arguments — so coding agents behave normally instead of stalling on a single lumped response.

**Architecture:** Widen the stream contract from bare `string` deltas to structured events, add a streaming path to `ProviderService` that logs the same `Request` row as `chat()`, implement `stream()` for the providers that lack it (starting with `opencode_go`, the only provider currently configured), then translate events into each protocol's own streaming wire format.

## Global Constraints

- **No test framework.** Verify with `curl`, throwaway scripts, `bunx tsc --noEmit`.
- **Typecheck baselines:** `packages/adapters` = **53** errors; `apps/api` has pre-existing Hono `TS2769` errors. A new error of any other class is a defect.
- **Streaming must be logged.** A streamed request writes the same `requests` row (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `cost`, `unpriced`, `latencyMs`) as `chat()`. Unlogged streams would silently under-count the Cost/Usage dashboard.
- **Wire formats differ per protocol and must not be unified:**
  - OpenAI Chat Completions: SSE, `data: {...}\n\n`, terminated by `data: [DONE]`.
  - Anthropic: SSE with **named events** (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`), each `event: <name>\ndata: {...}\n\n`.
  - Responses: SSE with named events (`response.created`, `response.output_text.delta`, `response.completed`).
  - Gemini: SSE `data: {...}` frames of candidate objects.
  - Ollama: **NDJSON** (one JSON object per line) — never SSE.
- **A provider without `stream()` must not fail the request.** Fall back to the non-streaming path and emit the full result as a single frame, or the client breaks. Log that fallback.
- Import extensions use `.js` even in TS.

---

## File Structure

**Modify**
- `packages/types/src/index.ts` — widen `StreamChunk` into structured events; add `StreamEvent` union.
- `packages/adapters/src/router.ts` — yield `StreamChunk` objects, not bare strings.
- `packages/adapters/src/providers/opencode-go-adapter.ts` — **add `stream()`** (currently missing).
- `packages/adapters/src/providers/opencode-zen-adapter.ts` — add `stream()`.
- `packages/adapters/src/providers/openai-adapter.ts`, `deepseek-adapter.ts`, `groq-adapter.ts`, `mistral-adapter.ts`, `xiaomi-mimo-adapter.ts` — emit structured chunks incl. tool-call deltas.
- `packages/adapters/src/providers/anthropic-adapter.ts` — emit structured chunks incl. `input_json_delta`.
- `apps/api/src/services/provider.ts` — add `chatStream(userId, request)` that yields events **and** logs the completed request.
- `apps/api/src/routes/chat.ts`, `anthropic.ts`, `responses.ts`, `gemini.ts`, `ollama.ts` — `stream:true` branches.
- `AGENTS.md` — document streaming per protocol and the no-stream fallback.

---

### Task 1: Structured stream events

**Files:** Modify `packages/types/src/index.ts`, `packages/adapters/src/router.ts`

**Interfaces — Produces:**
```ts
type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; finishReason: ChatResponse["finishReason"]; model: string; id: string; usage?: TokenUsage };
interface StreamChunk { id: string; events: StreamEvent[] }
```

- [ ] **Step 1:** Add the types. `argumentsDelta` is a **partial JSON fragment** — providers stream tool arguments across chunks, so consumers accumulate.
- [ ] **Step 2:** `router.stream()` yields `StreamChunk` instead of `string`.
- [ ] **Step 3: Verify** — adapters typecheck to **53** (every adapter implementing `stream()` now mismatches, so they will error until Tasks 3-4 fix them; do Tasks 2-4 before re-asserting the baseline).
- [ ] **Step 4: Commit** — `feat(types): structured stream events`

---

### Task 2: Streaming on ProviderService, with logging

**Files:** Modify `apps/api/src/services/provider.ts`

**Interfaces — Produces:** `chatStream(userId, request): AsyncGenerator<StreamEvent, void, void>` (or an async iterable plus a completion promise).

- [ ] **Step 1:** Mirror `chat()`: resolve accounts, build the chain, call `router.stream()`, and accumulate text plus any tool-call fragments.
- [ ] **Step 2: On completion, write the `requests` row** using the accumulated usage — the same fields `chat()` writes, including cache tokens and the catalog cost via `priceFor`/`computeCost`. If the provider never reports usage, still write a row with the tokens that are known rather than skipping it.
- [ ] **Step 3: On provider failure, fall back** to `chat()` and emit its content as a single `text` event followed by `done` — a client asking for a stream must never get a hard error just because the routed provider cannot stream.
- [ ] **Step 4: Verify** — a streamed request produces exactly one new `requests` row with plausible tokens, and the dashboard totals increase accordingly.
- [ ] **Step 5: Commit** — `feat(api): streaming service that logs the request`

---

### Task 3: `stream()` for the providers that lack it

**Files:** Modify `opencode-go-adapter.ts`, `opencode-zen-adapter.ts`, `mistral-adapter.ts`, `xiaomi-mimo-adapter.ts`

- [ ] **Step 1: `opencode_go` first** — it is the only provider configured today, so without this every streamed request falls back. Use the OpenAI SDK's `stream: true` and map `chunk.choices[0].delta` to events, including `delta.tool_calls[].function.arguments` fragments.
- [ ] **Step 2:** Same for `opencode_zen`, `mistral`, `xiaomi_mimo` (OpenAI-compatible clients).
- [ ] **Step 3: Verify** — a streamed `opencode_go` request emits multiple `text` events (proof it is incremental, not one lumped frame), and the content matches the non-streamed answer.
- [ ] **Step 4: Commit** — `feat(adapters): streaming for remaining providers`

---

### Task 4: Tool-call deltas in existing streamers

**Files:** Modify `openai-adapter.ts`, `deepseek-adapter.ts`, `groq-adapter.ts`, `anthropic-adapter.ts`

- [ ] **Step 1: OpenAI format** — map `delta.tool_calls[]` (`index`, `id`, `function.name`, `function.arguments` fragment) to `tool_call` events. `arguments` arrives fragmented and must be concatenated by the consumer.
- [ ] **Step 2: Anthropic** — map `content_block_start` (`tool_use` with `id`/`name`), `input_json_delta` (`partial_json`), and `content_block_stop`.
- [ ] **Step 3: Verify** — with an echo server emitting split tool-call fragments, assert the concatenated arguments reconstruct valid JSON.
- [ ] **Step 4: Commit** — `feat(adapters): incremental tool-call deltas`

---

### Task 5: Protocol streaming routes

**Files:** Modify `chat.ts`, `anthropic.ts`, `responses.ts`, `gemini.ts`, `ollama.ts`

- [ ] **Step 1: Chat Completions** — when `stream:true`, emit SSE `data:` frames with `chat.completion.chunk` objects, and `data: [DONE]` last. Must be a `ReadableStream` from Hono, not a buffered string.
- [ ] **Step 2: Anthropic** — named SSE events in the correct order, starting with `message_start` and ending `message_stop`.
- [ ] **Step 3: Responses** — `response.created`, then `response.output_text.delta` per text chunk, then `response.completed` carrying the final response object.
- [ ] **Step 4: Gemini** — SSE `data:` frames per candidate.
- [ ] **Step 5: Ollama** — NDJSON lines; the final line has `done:true` and the usage counts.
- [ ] **Step 6: Verify** — for each protocol, assert the frames arrive **incrementally** (more than one frame for a multi-token answer), the terminator is correct, and the concatenated text equals the non-streamed answer.
- [ ] **Step 7: Commit** — `feat(api): streaming on all five protocol surfaces`

---

### Task 6: Docs + end-to-end

- [ ] **Step 1:** `AGENTS.md` — record each protocol's streaming wire format, the no-`stream()` fallback, and that streamed requests are logged.
- [ ] **Step 2: End-to-end** — stream from all five surfaces; assert multi-frame output, correct termination, equal final text, and that each streamed request produced exactly one `requests` row; adapters typecheck back to **53**.
- [ ] **Step 3: Commit** — `docs: record streaming behaviour`

---

## Self-Review

**Spec coverage:** structured events → Task 1. Logging streamed requests → Task 2. `opencode_go` streaming (the blocking gap) → Task 3. Tool-call deltas → Task 4. All five wire formats → Task 5. Docs/verification → Task 6.

**Placeholder scan:** no TBD; each step names concrete field mappings and exact frame terminators.

**Type consistency:** `StreamEvent` is produced by adapters (Tasks 1, 3, 4), aggregated by `ProviderService.chatStream` (Task 2), consumed by routes (Task 5). `ChatResponse["finishReason"]` is reused in the `done` event so tool/stream finish reasons stay consistent with the non-streaming path.
