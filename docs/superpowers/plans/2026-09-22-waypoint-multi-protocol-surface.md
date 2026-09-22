# Multi-Protocol Gateway Surface Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let any coding agent use Waypoint by exposing the four protocol families clients actually speak — Anthropic Messages, OpenAI Responses, Gemini native, and Ollama — on top of the existing normalized `ChatRequest`/`ChatResponse` core.

**Architecture:** Each protocol gets a thin route module in `apps/api/src/routes/` that translates its wire format **into** `ChatRequest`, calls the existing `providerService.chat()`, and translates `ChatResponse` **back**. No routing or pricing logic is duplicated. Model listing is shared from one helper so every protocol's model surface agrees.

**Tech Stack:** Bun, Hono, Prisma 7, PostgreSQL 16, existing adapters.

## Global Constraints

- **No test framework.** Verify with `curl`, `psql`, `bunx tsc --noEmit`, browser, or throwaway scripts.
- **Typecheck baselines must not regress:** `packages/adapters` = **53** errors. `apps/api` pre-existing total ≈ **168**, almost all Hono `TS2769` `(key: never)` overload errors from the missing `ContextVariableMap` augmentation — a *new* error of **any other class** is a defect.
- **Reuse `providerService.chat()`.** Do not add provider routing, fallback, compression, or cost logic to these routes. If a protocol needs something the core cannot express, extend `ChatRequest` rather than bypassing it.
- **Auth:** read/listing routes are **public** (matching `/v1/models`). Inference routes require a credential. Accept each protocol's native mechanism: `x-api-key` + `anthropic-version` (Anthropic), `Authorization: Bearer` (OpenAI), `?key=` or `x-goog-api-key` (Gemini). No credential ⇒ **401 in that protocol's own error envelope**, never Waypoint's `{success:false}`.
- **Errors are protocol-shaped.** Anthropic `{type:"error",error:{type,message}}`, OpenAI `{error:{message,type,param,code}}`, Gemini `{error:{code,message,status}}`, Ollama `{error:"..."}`.
- **Capacity fields must be real JSON numbers** in every model listing (`Number.isInteger` consumers).
- Import extensions use `.js` even in TS.

---

## File Structure

**Create**
- `apps/api/src/services/model-catalog.ts` — one shared builder for the model list (ids, names, limits, pricing, config), consumed by every protocol's listing route. Ends the current duplication between `/v1/models` and `/providers/:provider/models`.
- `apps/api/src/middleware/protocol-auth.ts` — resolves a caller for all four native auth styles; sets `userId`.
- `apps/api/src/routes/anthropic.ts` — `POST /v1/messages` (+ `count_tokens`).
- `apps/api/src/routes/responses.ts` — `POST /v1/responses`.
- `apps/api/src/routes/gemini.ts` — `POST /v1beta/models/{model}:generateContent` + `:streamGenerateContent`, `GET /v1beta/models`.
- `apps/api/src/routes/ollama.ts` — `GET /api/tags`, `/api/version`, `/api/ps`; `POST /api/chat`, `/api/generate`, `/api/show`.

**Modify**
- `apps/api/src/index.ts` — mount the four routers.
- `apps/api/src/routes/models.ts` — use the shared catalog builder (add `contextWindow`/`maxOutputTokens` aliases here).
- `apps/api/src/routes/providers.ts` — reuse the shared builder for `details`.
- `packages/types/src/index.ts` — only if a protocol needs a field `ChatRequest` cannot express.
- `AGENTS.md` — document the surface.

---

### Task 1: Shared model catalog builder (+ camelCase limit aliases)

**Files:** Create `apps/api/src/services/model-catalog.ts`; modify `routes/models.ts`, `routes/providers.ts`

**Interfaces — Produces:** `buildModelCatalog(): Promise<CatalogEntry[]>` where
`CatalogEntry = { id, object:"model", created, owned_by, name?, limit?:{context?,output?}, context_length?, max_output_tokens?, contextWindow?, maxOutputTokens?, pricing?, config? }`

- [ ] **Step 1:** Move the entry-building logic out of `models.ts` into `buildModelCatalog()`; keep the "only catalog-known models for their own provider" filter.
- [ ] **Step 2:** Emit **all five** capacity spellings, each a JSON number: `limit.{context,output}` (models.dev), `context_length`, `max_output_tokens` (OpenRouter/OpenAI), `contextWindow`, `maxOutputTokens` (pi-ai/DSH and ZCode).
- [ ] **Step 3:** `routes/models.ts` returns `{object:"list",data}` from it; `routes/providers.ts` builds `details` from the same function so both agree.
- [ ] **Step 4: Verify** — `curl /v1/models` shows all five spellings as numbers on every entry; `/providers/:provider/models` `details` matches `/v1/models` for the same ids.
- [ ] **Step 5: Commit** — `refactor(api): one shared model catalog builder with all capacity aliases`

---

### Task 2: Protocol-native auth

**Files:** Create `apps/api/src/middleware/protocol-auth.ts`; modify `index.ts` if needed

**Interfaces — Produces:** `resolveCaller(c, {protocol}): Promise<{userId} | null>` + `requireCaller(protocol)` middleware setting `userId`.

- [ ] **Step 1: Implement credential extraction, in order:** `x-api-key` (Anthropic), `Authorization: Bearer` (OpenAI/Ollama), `x-goog-api-key` or `?key=` (Gemini).
- [ ] **Step 2: Validate** against `GatewayKey.keyHash` (SHA-256) reusing the hashing already in `routes/gateway-keys.ts`; also allow a dashboard JWT via `authService.verifyToken` so the dashboard can smoke-test each route.
- [ ] **Step 3: On no/invalid credential, return that protocol's error envelope with HTTP 401.**
- [ ] **Step 4: Verify** — for `/v1/messages`, `/v1/responses`, `/v1beta/models/x:generateContent`, `/api/chat`: no credential ⇒ 401 in the right shape; valid gateway key ⇒ proceeds.
- [ ] **Step 5: Commit** — `feat(api): protocol-native credential resolution`

---

### Task 3: Anthropic Messages (Claude Code)

**Files:** Create `apps/api/src/routes/anthropic.ts`

**Interfaces — Consumes:** `requireCaller`, `providerService.chat`.

- [ ] **Step 1: `POST /v1/messages`.** Request: `{model, max_tokens (required), system?, messages:[{role,content}], temperature?, top_p?, stop_sequences?, stream?, metadata?}`. `content` may be a string **or** an array of blocks — accept both, flatten text blocks, and ignore/tolerate `tool_use`/`tool_result` initially.
- [ ] **Step 2: Translate to `ChatRequest`** — `system` → a `system` message; `max_tokens` → `maxTokens`; `stop_sequences` → `stop`.
- [ ] **Step 3: Translate the response** to Anthropic shape: `{id, type:"message", role:"assistant", model, content:[{type:"text",text}], stop_reason, stop_sequence:null, usage:{input_tokens,output_tokens,cache_read_input_tokens?,cache_creation_input_tokens?}}`. Map `finishReason` → `end_turn`/`max_tokens`.
- [ ] **Step 4:** `POST /v1/messages/count_tokens` returning `{input_tokens}` using the existing `TokenCounter`.
- [ ] **Step 5:** `stream:true` ⇒ SSE with Anthropic event names (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`) via `adapter.stream` where available; if streaming is unsupported for the routed provider, emit a single complete message as SSE rather than 500.
- [ ] **Step 6: Verify** — `curl -X POST /v1/messages -H "x-api-key: sk_..." -d '{"model":"claude-sonnet-4-5","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}'`; assert `type:"message"`, `content[0].type:"text"`, numeric `usage.input_tokens`. Also test array-form content and 401 shape.
- [ ] **Step 7: Commit** — `feat(api): Anthropic Messages protocol for Claude Code`

---

### Task 4: OpenAI Responses (Codex)

**Files:** Create `apps/api/src/routes/responses.ts`

- [ ] **Step 1: `POST /v1/responses`.** Request: `{model, input (string | array of items), instructions?, max_output_tokens?, temperature?, stream?}`.
- [ ] **Step 2: Translate** `instructions` → system message; `input` string → one user message; array → map `message` items (`role` + `content` blocks of `input_text`/`output_text`); tolerate `function_call`/`function_call_output` items without failing.
- [ ] **Step 3: Respond** with `{id, object:"response", created_at, status:"completed", model, output:[{type:"message",id,status:"completed",role:"assistant",content:[{type:"output_text",text,annotations:[]}]}], usage:{input_tokens,output_tokens,total_tokens}}` plus `output_text` convenience field.
- [ ] **Step 4:** Streaming ⇒ SSE with `response.created`, `response.output_text.delta`, `response.completed`.
- [ ] **Step 5: Verify** — `curl -X POST /v1/responses -d '{"model":"gpt-5.6-luna","input":"hi"}'`; assert `object:"response"`, `output[0].content[0].type:"output_text"`, numeric usage. Test array `input` and 401 shape.
- [ ] **Step 6: Commit** — `feat(api): OpenAI Responses protocol for Codex`

---

### Task 5: Gemini native

**Files:** Create `apps/api/src/routes/gemini.ts`

- [ ] **Step 1: `POST /v1beta/models/{model}:generateContent`.** Request: `{contents:[{role:"user"|"model",parts:[{text}]}], systemInstruction?:{parts}, generationConfig?:{maxOutputTokens,temperature,topP,stopSequences}}`.
- [ ] **Step 2: Translate** `systemInstruction` → system message; `model` role → `assistant`; join text parts.
- [ ] **Step 3: Respond** `{candidates:[{content:{role:"model",parts:[{text}]},finishReason:"STOP"|"MAX_TOKENS",index:0}], usageMetadata:{promptTokenCount,candidatesTokenCount,totalTokenCount}, modelVersion}`.
- [ ] **Step 4:** `:streamGenerateContent` ⇒ SSE `data:` chunks of candidate objects.
- [ ] **Step 5: `GET /v1beta/models`** returning `{models:[{name:"models/<id>",displayName,description?,inputTokenLimit,outputTokenLimit,supportedGenerationMethods:["generateContent","streamGenerateContent"]}]}` from the shared catalog — `inputTokenLimit`/`outputTokenLimit` as **numbers**.
- [ ] **Step 6: Verify** — both methods; assert `candidates[0].content.parts[0].text` and numeric `usageMetadata.promptTokenCount`; assert `inputTokenLimit` is numeric.
- [ ] **Step 7: Commit** — `feat(api): Gemini native generateContent protocol`

---

### Task 6: Ollama surface

**Files:** Create `apps/api/src/routes/ollama.ts`

- [ ] **Step 1: Reads (public):** `GET /api/version` → `{version:"0.0.0-waypoint"}`; `GET /api/tags` → `{models:[{name,model,modified_at,size,digest,details:{family,parameter_size,quantization_level}}]}`; `GET /api/ps` → `{models:[]}`.
- [ ] **Step 2: `POST /api/chat`** — `{model,messages:[{role,content}],stream?,options:{temperature,num_predict,top_p}}` → `{model,created_at,message:{role:"assistant",content},done:true,done_reason,prompt_eval_count,eval_count}`.
- [ ] **Step 3: `POST /api/generate`** — `{model,prompt,stream?,options}` → `{model,created_at,response,done,...}`.
- [ ] **Step 4: `POST /api/show`** — `{model}` → `{modelfile,parameters,template,details:{family,parameter_size,quantization_level},model_info:{...context_length as number}}`.
- [ ] **Step 5:** `stream:true` ⇒ NDJSON (one JSON object per line), Ollama's wire format — **not** SSE.
- [ ] **Step 6: Verify** — `/api/tags` lists models; `/api/chat` returns `done:true` with numeric `eval_count`; `/api/show` returns numeric `model_info.context_length`; streaming emits valid NDJSON lines.
- [ ] **Step 7: Commit** — `feat(api): Ollama-compatible surface`

---

### Task 7: Docs + end-to-end

- [ ] **Step 1:** `AGENTS.md` — document all four protocol families, their endpoints, their native auth, and that they translate onto `providerService.chat()`.
- [ ] **Step 2: End-to-end:** each protocol returns its native shape with a valid key and its native 401 without; `/v1/models` still lists all five capacity spellings as numbers; adapters typecheck still **53**; `/health` ok; no new error class in `apps/api` tsc.
- [ ] **Step 3: Commit** — `docs: record the multi-protocol gateway surface`

---

## Self-Review

**Spec coverage:** Anthropic (Claude Code) → Task 3. OpenAI Responses (Codex) → Task 4. Gemini native → Task 5. Ollama → Task 6. Public reads + authenticated calls with per-protocol native auth → Tasks 1, 2 and each route's step. Shared catalog so listing surfaces agree → Task 1. camelCase capacity aliases (ZCode/pi-ai) → Task 1 Step 2.

**Placeholder scan:** no TBD; every step names its request/response fields explicitly; verification steps carry real commands and assertions.

**Type consistency:** `buildModelCatalog()` returns `CatalogEntry[]` used by Tasks 1, 5, 6. `requireCaller(protocol)` is applied in Tasks 3-6 and sets the same `userId` the existing `authMiddleware` sets, so `providerService.chat(userId, ...)` is unchanged. Capacity keys `limit.context`, `context_length`, `max_output_tokens`, `contextWindow`, `maxOutputTokens` are consistent across Tasks 1, 5 and 6.
