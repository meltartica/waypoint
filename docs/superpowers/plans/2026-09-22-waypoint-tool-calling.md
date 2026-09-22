# Tool Calling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Waypoint able to carry tool/function calls end-to-end, so tool-using coding agents (Claude Code, Codex) actually work rather than just connecting.

**Architecture:** Extend the normalized core (`ChatRequest`/`ChatResponse`) with tools, tool choice, tool calls and tool results — then map that one representation onto each provider's native wire format inside the adapters, and onto each client protocol in the routes. Providers that cannot express tools fail loudly rather than silently dropping the call.

**Tech Stack:** Bun, Hono, Prisma 7, existing adapters (`openai`, `anthropic`, `deepseek`, opencode family).

## Global Constraints

- **No test framework.** Verify with `curl`, throwaway scripts, `bunx tsc --noEmit`.
- **Typecheck baselines:** `packages/adapters` = **53** errors; `apps/api` has pre-existing Hono `TS2769` `(key: never)` errors. A new error of **any other class** is a defect.
- **Shapes come from the SDK type definitions, not memory.** Verified so far:
  - Chat Completions: `{id, type:"function", function:{name, arguments(string)}}`, `tool` role message requires `tool_call_id`, `finish_reason` includes `"tool_calls"`.
  - Anthropic `Tool`: `{name, input_schema, description?}`; `ToolUseBlock`: `{type:"tool_use", id, name, input, caller}`; `ToolResultBlockParam`: `{type:"tool_result", tool_use_id, content?, is_error?}`; `stop_reason: "tool_use"`.
  - Responses `FunctionTool`: `{type:"function", name, parameters, strict}`; `ResponseFunctionToolCall`: `{type:"function_call", call_id, name, arguments(string)}`; a tool result is an input item `{type:"function_call_output", call_id, output}`.
- **Arguments are JSON strings** on the OpenAI side and **structured objects** on the Anthropic side. The normalized core keeps the **object** plus the raw string, so each protocol can render whichever it needs without re-parsing.
- **Never silently drop a tool call.** If the routed provider cannot express tools, return an error — a dropped tool call makes an agent loop forever.
- Import extensions use `.js` even in TS.

---

## File Structure

**Modify**
- `packages/types/src/index.ts` — tool types on `ChatRequest`/`ChatResponse`/`Message`/`ChatResponse`.
- `packages/adapters/src/providers/openai-adapter.ts` — tools, tool_choice, tool_calls, tool role messages. (Also serves deepseek/groq/mistral/opencode via their own adapters.)
- `packages/adapters/src/providers/anthropic-adapter.ts` — `tools`/`tool_choice`, `tool_use`/`tool_result` blocks, `stop_reason: tool_use`.
- `packages/adapters/src/providers/deepseek-adapter.ts` — same as openai (OpenAI-compatible wire format).
- `packages/adapters/src/providers/opencode-go-adapter.ts`, `opencode-zen-adapter.ts` — same.
- `apps/api/src/routes/chat.ts` — accept `tools`/`tool_choice`, emit `tool_calls`, `finish_reason:"tool_calls"`.
- `apps/api/src/routes/anthropic.ts` — accept `tools`/`tool_choice`, emit `tool_use` blocks, `stop_reason:"tool_use"`; accept `tool_result` blocks on the way in.
- `apps/api/src/routes/responses.ts` — accept `tools`, emit `function_call` output items; accept `function_call_output` input items.
- `apps/api/src/routes/gemini.ts` — accept `tools[].functionDeclarations`, emit `functionCall` parts; accept `functionResponse` parts.
- `apps/api/src/routes/ollama.ts` — accept `tools`, emit `message.tool_calls`.
- `AGENTS.md` — document tool support and which providers can serve it.

---

### Task 1: Normalized tool types

**Files:** Modify `packages/types/src/index.ts`

**Interfaces — Produces:**
```ts
interface ToolDefinition { name: string; description?: string; parameters?: Record<string, unknown> }
type ToolChoice = "auto" | "none" | "required" | { name: string }
interface ToolCall { id: string; name: string; arguments: string }   // raw JSON string
interface Message { role: ... | "tool"; content: string; toolCallId?: string; toolCalls?: ToolCall[]; name?: string }
interface ChatRequest { ...; tools?: ToolDefinition[]; toolChoice?: ToolChoice }
interface ChatResponse { ...; toolCalls?: ToolCall[]; finishReason: ... | "tool_calls" }
```

- [ ] **Step 1:** Add the types above. `ChatResponse.finishReason` gains `"tool_calls"`; the union becomes `"stop" | "length" | "error" | "content_filter" | "tool_calls"`.
- [ ] **Step 2: Verify** — adapters typecheck stays **53** (types are additive and optional).
- [ ] **Step 3: Commit** — `feat(types): normalized tool definitions, calls and results`

---

### Task 2: OpenAI Chat Completions tool support

**Files:** Modify `packages/adapters/src/providers/openai-adapter.ts`, `deepseek-adapter.ts`, `opencode-go-adapter.ts`, `opencode-zen-adapter.ts`

**Interfaces — Consumes:** Task 1 types.

- [ ] **Step 1: Outbound mapping.** Send `tools` as `[{type:"function", function:{name, description, parameters}}]` and `tool_choice`. Map a `tool` role message to `{role:"tool", tool_call_id, content}`; map an assistant message carrying `toolCalls` to `{role:"assistant", content, tool_calls:[{id,type:"function",function:{name,arguments}}]}`.
- [ ] **Step 2: Inbound mapping.** Read `choice.message.tool_calls` into `ToolCall[]` (`arguments` stays the raw JSON string). Set `finishReason: "tool_calls"` when present.
- [ ] **Step 3: Apply the identical change to the other three adapters** (they share the OpenAI wire format) — repeat the code per file, do not extract a shared helper unless all four are byte-identical.
- [ ] **Step 4: Verify against an echo server** — post a request with `tools`, assert the upstream received `tools[]` in OpenAI shape with the JSON-schema `parameters` intact; have the echo return a `tool_calls` response and assert the adapter surfaces `ToolCall[]` and `finishReason:"tool_calls"`.
- [ ] **Step 5: Commit** — `feat(adapters): tool calling for OpenAI-compatible providers`

---

### Task 3: Anthropic tool support

**Files:** Modify `packages/adapters/src/providers/anthropic-adapter.ts`

- [ ] **Step 1: Outbound.** `tools: [{name, description, input_schema: parameters}]`. `tool_choice`: Anthropic uses `{type:"auto"|"any"|"tool"|"none"}` — map `"required"`→`{type:"any"}`, `{name}`→`{type:"tool", name}`. Render an assistant `toolCalls` message as `content:[{type:"tool_use", id, name, input}]` (parse the JSON string into `input`), and a `tool` role message as a **user** message containing `{type:"tool_result", tool_use_id, content}`.
- [ ] **Step 2: Inbound.** Map `tool_use` blocks to `ToolCall` (`arguments` = `JSON.stringify(input)`), text blocks to `content`. `stop_reason:"tool_use"` ⇒ `finishReason:"tool_calls"`.
- [ ] **Step 3: Verify with an echo server** — assert upstream got `tools[].input_schema` and correctly-mapped `tool_choice`; assert a `tool_use` response surfaces as `ToolCall[]`.
- [ ] **Step 4: Commit** — `feat(adapters): tool calling for Anthropic`

---

### Task 4: Chat Completions route

**Files:** Modify `apps/api/src/routes/chat.ts`

- [ ] **Step 1:** Accept `tools` (OpenAI shape) and `tool_choice`; pass through to `ChatRequest`. Accept `role:"tool"` messages with `tool_call_id`, and assistant messages with `tool_calls`.
- [ ] **Step 2:** Emit `choices[0].message.tool_calls` when present, `content: null` (OpenAI sends null, not `""`, alongside tool calls), and `finish_reason:"tool_calls"`.
- [ ] **Step 3: Verify** — a request with tools returns either text or `tool_calls` with `finish_reason` matching; a `tool` role follow-up is accepted.
- [ ] **Step 4: Commit** — `feat(api): tool calling on chat completions`

---

### Task 5: Anthropic + Responses routes

**Files:** Modify `apps/api/src/routes/anthropic.ts`, `apps/api/src/routes/responses.ts`

- [ ] **Step 1: Anthropic inbound.** Accept `tools` (`{name, description, input_schema}`) and `tool_choice`; accept `tool_use` and `tool_result` blocks in `messages[].content`.
- [ ] **Step 2: Anthropic outbound.** Emit `content: [{type:"text"|"tool_use"}]` — a `tool_use` block needs `{type,id,name,input,caller}`; `stop_reason:"tool_use"`.
- [ ] **Step 3: Responses inbound.** Accept `tools` (FunctionTool) and `function_call_output` items in `input`.
- [ ] **Step 4: Responses outbound.** Append `{type:"function_call", call_id, name, arguments, id, status:"completed"}` items to `output`; `status:"completed"`.
- [ ] **Step 5: Verify** — both protocols return conformant tool shapes (rerun the field-presence assertions from the conformance pass, extended with the tool types).
- [ ] **Step 6: Commit** — `feat(api): tool calling on Anthropic and Responses`

---

### Task 6: Gemini + Ollama routes, then docs

**Files:** Modify `apps/api/src/routes/gemini.ts`, `apps/api/src/routes/ollama.ts`, `AGENTS.md`

- [ ] **Step 1: Gemini.** Accept `tools:[{functionDeclarations:[{name,description,parameters}]}]`; emit `parts:[{functionCall:{name,args}}]`; accept `parts:[{functionResponse:{name,response}}]`. Use `finishReason:"STOP"` (Gemini has no distinct tool reason).
- [ ] **Step 2: Ollama.** Accept `tools`; emit `message.tool_calls:[{function:{name,arguments}}]` (Ollama's shape has no `id`).
- [ ] **Step 3: Docs.** Record tool support per protocol in `AGENTS.md`, and note which providers can serve it.
- [ ] **Step 4: Verify end-to-end** — request tools through each of the five surfaces; assert the right shape on a provider that supports tools and a clear error on one that does not.
- [ ] **Step 5: Commit** — `feat(api): tool calling on Gemini and Ollama, docs`

---

## Self-Review

**Spec coverage:** normalized representation → Task 1. Provider-side mapping (OpenAI-compatible, Anthropic) → Tasks 2-3. Client-side mapping for all five surfaces → Tasks 4-6. No-silent-drop rule → Task 6 Step 4.

**Placeholder scan:** no TBD; each step names the concrete field mapping; verification steps assert specific shapes.

**Type consistency:** `ToolCall {id, name, arguments}` is produced by adapters (Tasks 2-3) and consumed by every route (Tasks 4-6). `finishReason:"tool_calls"` is set by adapters and translated by each route into its protocol's own value (`tool_calls` / `tool_use` / `STOP` / Ollama's implicit). `ToolChoice` is mapped per protocol in Tasks 2-3.
