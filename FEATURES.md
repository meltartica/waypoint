# Waypoint Feature Roadmap

Living plan and progress tracker for the feature roadmap agreed after the
capacity/attribution work. **Update this file as each item lands** - it is the
single source of truth for what is done, what is in progress, and what was
deliberately deferred.

Legend: `TODO` not started - `WIP` in progress - `DONE` implemented, built and
verified - `CUT` was built and then removed as out of scope (see the scope cut at
the end of this file) - `BLOCKED` needs a decision or an external dependency (say which).

Verification bar for `DONE`: typechecks across all workspaces, the affected
image is rebuilt, and the item has an **observable** check (a request that now
behaves differently, a row that now appears, a value the API now returns).
"Compiles and looks right" is not done - that is how the five decorative
controls shipped in the first place.

---

## Progress

| ID | Feature | Tier | Backend | UI | Status |
|---|---|---|---|---|---|
| T0-1 | Enforce `GatewayKey.allowedConnections` | 0 | done | n/a (existing switch) | DONE |
| T0-2 | Enforce `GatewayKey.configManage` | 0 | done | n/a (existing switch) | DONE |
| T0-3 | Enforce `GatewayKey.autoResolve` | 0 | done | n/a (existing switch) | DONE |
| T0-4 | Wire `ProviderConfig` (endpoint + custom headers per provider) | 0 | done | done | DONE |
| T0-5 | Account health / quarantine panel | 0 | done | done | DONE |
| T0-6 | Credential expiry countdown on accounts | 0 | done | done | DONE |
| T0-7 | Cache hit-rate card on the dashboard | 0 | done | done | DONE |
| T0-8 | Share the account bench across replicas (found while building T0-5) | 0 | done | n/a | DONE |
| T1-1 | Spend caps and budget alerts | 1 | done | done | DONE |
| T1-2 | Webhooks / alerting | 1 | done | done | DONE |
| T1-3 | Routing configuration (strategy, retries, priority) | 1 | done | done | DONE |
| T1-4 | Per-user quotas | 1 | done | done | DONE |
| T1-5 | Audit log | 1 | done | done | DONE |
| T2-1 | `POST /v1/embeddings` | 2 | removed | removed | CUT - see "Scope cut" at the end |
| T2-2 | Model aliases / virtual models | 2 | done | done | DONE |
| T2-3 | Streaming for gemini, xiaomi_mimo, deepseek_web | 2 | done | n/a (adapters) | DONE |
| T2-4 | Codex tool calls | 2 | done | n/a (adapter) | DONE |
| T2-5 | Batch API | 2 | removed | removed | CUT - see "Scope cut" at the end |
| T2-6 | Prompt cache (exact match only) | 2 | removed | removed | CUT - both layers, see the 2026-12-05 round and "Scope cut" at the end |
| T3-1 | Request replay / retry with another model | 3 | done | done | DONE |
| T3-2 | Usage export (the invoice view was cut) | 3 | done | done | DONE - see "Scope cut" at the end |
| T3-3 | Key rotation with grace window + per-key usage | 3 | done | done | DONE |
| T3-4 | SSO/OIDC and multi-tenancy | 3 | done | done | DONE - both halves (SSO verified in round 16, tenancy in round 17) |
| T3-5 | Tests and CI | 3 | done | n/a (tooling) | DONE |
| T3-6 | Playground upgrades (compare, saved prompts, search) | 3 | done | done | DONE - saved prompts already existed; search and compare added this round, with the compare cost readout noted as a fallback |

---

## Decisions log

Semantics that were ambiguous in the existing UI, and the reading chosen. Each
one is recorded here because it changes behaviour a user can see.

| # | Question | Decision | Why |
|---|---|---|---|
| D1 | What is a "connection" in `allowedConnections`? | A **provider** (`openai`, `groq`, ...), not a protocol | The field's own placeholder is `openai, anthropic, groq`, and its help text says "any active connection". Enforced as a provider allowlist on the routing pool. |
| D2 | What does `autoResolve` do? | Prefer the provider a model id is **native** to when several providers can serve it | The switch says "auto-resolve ambiguous model names to native provider". "Native" = a `ModelPrice` row for that provider whose `source` is a models.dev snapshot, not a provider-supplied fallback row. |
| D3 | What does `configManage` do? | Lets a **gateway key** reach the configuration API surfaces (provider config, routing settings), on top of the owner's `providers.manage` permission | The switch says "allow this API key to manage configuration". Two locks: the key flag and the role permission. Off by default, so no existing key gains anything. |
| D4 | Budget window semantics | Calendar period (day / month / total) evaluated from `requests.cost`, not a rolling window | Matches how a person reads "spend per month", and it is the shape the dashboard already aggregates. |
| D5 | Spend-cap enforcement precision | Cached rolling total with a documented overshoot window | An exact cap needs a counter on the write path; a cached read can overshoot by the cache TTL. Verified, not just asserted: a request 0.6s after a breach still passed, and the same request after the window was refused. The TTL is on `/budgets` and stated in the UI. |
| D11 | Status for a breached spend cap | **429** with `code: budget_exceeded`, no `Retry-After` | Every client in this ecosystem backs off on 429 for "quota exhausted", and the wait here is the rest of the period rather than seconds, so a `Retry-After` would be a lie. The message names the scope, the amounts and the reset date. |
| D12 | A budget limit of `0` | **Rejected** (400), not treated as "no cap" or "spend nothing" | Both readings are plausible, and a value with two meanings is how a cap silently does nothing. Absent/`null` means no cap, which is a different value. |
| D13 | Amounts in a cap message | Decimals chosen from the SMALLER of limit and spend | Formatting them separately produced `$0.000106 of $0.000000` - a working cap that reads as zero. Verified now as `$0.00023760 of $0.00000010`. |
| D14 | Where the instance cap lives | A new `system_settings` key-value table, not env or per-user settings | Env cannot change without a restart, and `UserSettings` is per person while this bounds everyone. The table also gives T1-3 (routing) a home instead of another schema change. |
| D15 | Webhook retries and auto-disable | **Neither.** One attempt, outcome recorded on the row | A retry queue is a bigger machine than this needs, and an alert about an alert is its own failure mode. Auto-disabling after N failures would silently turn alerting off exactly when things are broken, so the failure count is shown and the operator decides. |
| D16 | Who receives an event | Caller-level events go to that person's webhooks; instance-level events (account benched, instance cap, credential expiring) go to **every** active webhook | A benched account is shared infrastructure, so it is not one person's business, and an operator watching the gateway wants it. A caller-level event is that person's data. |
| D17 | Webhook signing secret | Returned never, verified by recomputing an HMAC of the raw body | A signing key you can read back from a list endpoint is not a signing key. `hasSecret` says whether one is set, which is what the UI needs. |
| D18 | Test button dedupe | A unique key per click | The throttle exists to collapse real storms; a person clicking Test twice must get two deliveries or the button looks broken. |
| D19 | The default routing strategy | **`round_robin`**, so the default preserves existing behaviour; `priority` is opt-in | `priority` looked free because it degenerates to round robin when every account shares a level, but real data is mixed: accounts edited through the dialog carry `priority: 1` from that field's default while untouched ones carry the column default `0`. Selecting it by default would have quietly reordered production traffic for anyone with that mixture. Making something configurable must not change what it does. |
| D20 | How cost and latency ordering are expressed | As `Account.priority` levels, with equal values sharing a level | The router rotates the array under `round_robin`, so array order is destroyed; priority groups survive rotation. Shared levels are what keep the load spread: a distinct rank per account would pin all traffic to one when two are equally cheap. |
| D21 | An account with no latency measurement | Sorts **last** | No data is not evidence of being fast. The same rule applies to a provider with no price for the model under `cost_optimized`. |
| D22 | Per-user limits alongside per-key ones | **Both enforced**, and the user limit is what follows the person | A per-key limit cannot express "this person may make 100 requests a minute": they can mint another key. Verified with two keys on one account. |
| D23 | An edited limit takes effect at once | `resetRateLimit` drops the window when the limit changes | Otherwise a lowered limit inherits a count accumulated under the old one and a raised limit inherits "already used up" - both wrong, and both invisible. |
| D24 | Audit coverage vs. detail | **Both**: handlers describe their own change (diff), and a parent-level middleware writes a COARSE entry for anything they did not | A scheme that depends only on handlers remembering has the failure mode this project keeps finding - the next route added is the one that forgets. `coarse: true` marks the gap as a gap rather than letting it read as a complete record. |
| D25 | What may appear in the audit trail | Never a credential value; a key PREFIX is recorded | The prefix is already displayed in the dashboard and stored on every request row, so it identifies which key changed without being usable. Secret-shaped fields are matched by name inside `diff()` rather than trusted to each caller, because the caller is the code holding the secret. |
| D26 | A failed mutation | Not recorded | A request that changed nothing and answered 4xx is not a change. Recording it would fill the trail with attempts and bury the events that matter; authentication failures are the request log's business. |
| D27 | Audit writes | Queued and flushed on shutdown, never blocking the change | The write must not be able to fail the change it describes - but a lost audit row is the change that happened and left no trace, which is the one thing this feature exists to prevent, so the shutdown path waits for it. |
| D28 | Embeddings wire format | OpenAI's, exactly, including `encoding_format: base64` | The clients that need embeddings already speak that shape, and a bespoke one would make the feature unusable by the tools that asked for it. `base64` is implemented rather than rejected because a bulk client asks for it to save bandwidth. |
| D29 | Which providers can embed | Only those whose adapter implements `embed` (OpenAI, Mistral, Gemini) | Capability, not policy: Anthropic publishes no embeddings endpoint and Codex proxies a chat-only API, so trying them would turn a clear answer into a fallback chain of failures. |
| D30 | Embeddings and the generation policy | Treated as a generation path | They consume provider tokens, cost money and hold an upstream connection, so they belong in the concurrency accounting, the budgets and the rate limits. Verified: a blocking spend cap answers 429 for an embedding. |
| D31 | Gemini's embedding token count | A LOCAL tokenizer estimate, because the provider reports none | The gateway never invents a number the upstream did not send - but this one is used for cost, and zero would make every Gemini embedding free. The estimate is from the same tokenizer the chat path uses, and the reason is recorded in the adapter. |
| D32 | Where alias resolution happens | In `providerService.chat/chatStream/embed`, once | All five protocol surfaces and embeddings funnel through those, so resolving there cannot be forgotten by a new route - the same argument as the policy choke point. The model is REPLACED, so capability narrowing, pricing, the native-provider lookup and the `requests` row all see the real id and attribute cost truthfully. |
| D33 | An alias that pins a provider | A FILTER on the pool with no fallback, like the connection allowlist | The operator asked for that provider; falling back would make the pin advisory. An alias without a pin gets the whole capable pool. Verified: a pinned alias produced a row on that provider and failed there rather than silently succeeding elsewhere. |
| D34 | Alias validation | No chain to another alias, and no shadowing a real model id - both 400 | A chain needs following and a cycle between two aliases would deadlock routing silently; an alias with a real model's name is ambiguous in a way the operator cannot see. An unknown TARGET is only a warning, because the price snapshot lags and refusing it would block exactly the new models someone wants to name. |
| D35 | Aliases in `/v1/models` | Listed, with `owned_by: "waypoint"` and `waypoint_alias: true`, and the target's capacity and pricing | A client cannot use a name it cannot discover - but they are kept out of `buildModelCatalog`, which pricing, capability narrowing and the models page all read, because an alias there would be a routable model with no price. |
| D36 | Proving a provider streams | Assert on `requests.ttft_ms` being non-null, never on the response body | The buffered fallback produces text too, so a body assertion passes against the very behaviour being removed. `ttft_ms` is stamped only on the streaming path, which makes it the one signal that cannot be satisfied by the fallback. |
| D37 | Gemini reasoning and tool calls | `thought: true` parts become `reasoning`; a `functionCall` part becomes one complete `tool_call` | Folding thoughts into `text` shows a user the model's private scratchpad, and Gemini sends function calls whole rather than as fragments, so treating them as deltas would produce truncated JSON. |
| D38 | `deepseek_web`'s parser | Defensive: SSE frames when present, and the whole body as one `text` event when the provider ignores `stream: true` | The endpoint is a provider's private web API with no published contract and no credential here to verify against. An adapter that assumed SSE would deliver **nothing at all** on a JSON body, which reads as a broken model rather than a broken parser. Recorded as unverified for the real service. |
| D39 | Codex tool definitions | The **flat** Responses shape (`{type, name, parameters}`), never Chat Completions' nested `{type, function: {...}}` | The nested shape is accepted by the API as a tool with no name, so the model is offered a tool it cannot call and the failure looks like the model choosing not to use it - a silent wrong answer rather than a 400. |
| D40 | A `tool` message on the Responses path | `function_call_output` keyed by call id, and the assistant's tool calls replayed as `function_call` items first | `role: "tool"` is not a valid Responses role, so the second round of a tool loop would be rejected outright; and the backend matches an output to a preceding call by id, so dropping the calls breaks the pairing the output depends on. |
| D41 | `finishReason` with tool calls | `tool_calls`, on both the buffered and streaming paths | Every client and the gateway's own MCP loop branch on it to decide whether to execute anything. Reporting `stop` alongside a tool call makes the loop a no-op and shows the user an empty reply. |
| D42 | The Codex endpoint override | Honoured as a transport override; the credential kind still decides the dialect and identity headers | A mirror or self-hosted Responses-compatible base is then reachable, while `client_version` and `chatgpt-account-id` keep describing who is calling rather than where. Before this the override was silently ignored - the same shape as the decorative controls. |
| D43 | How a batch item executes | Through `providerService.chat`, the identical path a live request takes | Routing, fallback, pricing, the account bench and the `requests` row all then behave the same for batch traffic. A batch-specific call into the adapters would have been less code and would have made every one of those silently untrue for the surface that can spend the most. Verified: batch rows carry real cost and `user_agent: waypoint-batch`. |
| D44 | Batch concurrency | Its own low pool (`BATCH_CONCURRENCY`, default 2), not the interactive in-flight cap | Bulk work must not consume the capacity reserved for live requests, and it must not be counted against a cap whose purpose is protecting interactive latency. The two limits answer different questions. |
| D45 | Batch files live in Postgres | The JSONL input and outputs are `Text` columns, bounded by `BATCH_MAX_FILE_BYTES` (32MB) | A batch is only useful if it survives a restart, and this stack's containers are replaced on every rebuild - a file on the container's filesystem would make `docker compose up --build` invalidate every in-flight batch, which is the failure mode a batch API exists to avoid. The size cap is what keeps the choice bounded. |
| D46 | Cancelling a batch | Stops the work AND finalises: the completed items are still delivered | Cancelling means "stop working", not "throw away what you already did". Those items were billed and the results are the caller's; without this a cancel left them unreachable. In-flight items are marked cancelled rather than waited for, so a cancelled batch reports what it truly finished. |
| D47 | Batch counters | Recomputable from the item rows, and recomputed on finalise | Increment-as-you-go drifted the moment a second path (cancel) changed item statuses without touching the counters, and the UI then showed a number that contradicted the file it offered for download. Deriving them makes the count, the files and the table agree by construction. |
| D48 | A key's model restriction and batches | Enforced at SUBMIT time, against every line | A batch never passes through `requireCaller`'s per-request check, so without this a key limited to one model could run any model by writing it into a file - the restriction would be advisory for exactly the surface that can spend the most. Verified: 403 naming the offending `custom_id`. |
| D49 | What the prompt cache will store | Only a request with an EXPLICIT `temperature: 0`, and never the agent loop or web search | Everything else is a request whose answer is supposed to vary. Serving those from a cache would be a bug that looks like a feature working - and the failure is a confidently wrong answer, which is worse than an error. An ABSENT temperature is the provider default (never 0 here), so omitting it is not treated as deterministic. |
| D50 | A cached answer's accounting | Zero tokens and zero cost, with `outcome: "cache_hit"`, and `ttftMs: 0` on the streaming replay | The request consumed nothing upstream, so recording the cached response's tokens would make the saved money invisible and the spend figures wrong in the direction nobody notices. `ttftMs: 0` rather than null keeps a cached stream distinguishable from the buffered fallback, which is what null means. |
| D51 | An empty answer is never cached | Skipped on store | A cached `""` is indistinguishable from a failure and would be replayed long after the cause was fixed. Found by a test whose responses were empty because `max_tokens: 12` was consumed by reasoning - the guard was right and the test was wrong. |
| D52 | The cache write is not awaited | `void storeCache(...).catch(log)`, so a repeat issued immediately can still miss | A database write in front of every answer would put the cache on the latency path of the thing it accelerates. The race is the price, and the failure is now LOGGED rather than swallowed - a cache that never fills looks like a cache that is working until someone reads the hit rate. |
| D53 | The semantic layer | Off by default (`CACHE_SEMANTIC_THRESHOLD=0`); when on, comparisons run against a bounded window in process | "Close enough" is a judgement about the caller's workload that the gateway cannot make for them, and a wrong semantic hit is a confidently wrong answer. No pgvector in this stack's Postgres image, so the comparison is a bounded in-process scan - approximate by construction, and honest about it rather than pretending to be a vector index. |
| D54 | Storing prompts to make replay possible | Yes, in a separate `request_bodies` table, bounded at 64KB, with `noLog` keys storing nothing | The log could say a call cost $0.0004 and could not say what was asked, so "re-run that" was impossible. Storing the normalised request is what turns the log into a tool. Separate table so the shape every existing reader expects is untouched, and bounded because a prompt store with no ceiling becomes the largest table in the database. |
| D55 | What the stored body drops | The abort signal, the MCP/web-search opt-ins, the caller id, and image/attachment parts (replaced by a named text placeholder) | Replaying a `signal` replays a cancellation and replaying `mcp: true` re-runs tool side effects. Images dominate the size and cannot be reproduced faithfully, so a silent difference between the original and the replay would be worse than a stated one - `strippedParts` records it and the replay response reports it. |
| D56 | Whose authority a replay runs with | The dashboard user replaying it, not the key that made the original call | A replay is a new request made now: it costs money now, counts against the replayer's budget and rate limits, and is attributed to them. Running it as the original key would let someone spend another credential's allowance by replaying its history. Verified: replay rows carry no key. |
| D57 | A replay's destination | Re-resolved through current routing; only the model can be overridden | The point of a replay is "what happens now" - pinning the original provider would reproduce a failure instead of testing a fix. |
| D58 | Failed requests are replayable | Yes, and this is the case the feature exists for | The first version stored a body only on the success path, because `request-log.ts` returns early for failures. A 502 with nothing to replay leaves exactly the rows someone wants to retry as the ones that cannot be - found by a check that asserted on a failed request rather than a successful one. |
| D59 | Export is streamed, not assembled | Batches of 1000 rows written to the response as they are read, keyset-paginated on `id` | A year of a busy gateway is hundreds of thousands of rows; building that array in memory to serialise it once would spike a process whose entire design goal is serving many concurrent requests in little RAM. The export then costs the same whether it is a day or a year. JSON is the exception and only because a JSON array cannot be streamed as valid JSON without framing a consumer would not expect. |
| D60 | The statement's window | A calendar month in server time, `[from, to)` half-open | The same frame the spend caps use, so a cap and a statement cannot disagree about which month a request was in. Half-open so two adjacent months cannot both count a request made at midnight on the first. |
| D61 | What a statement must disclose | The `unpriced` count, failed requests as zero-cost, and cache tokens separately | A model with no catalog price is charged at 0, so a total that hides the count may be too low while looking exact. Cache tokens are prompt tokens served cheaply, not extra tokens, so adding them would inflate the count. Failed requests billed nothing and their number is shown, because "0 cost, 4 requests" is a fact worth seeing. |
| D62 | Who may see whose usage | `usage.view` for your own; `usage.viewAll` for the instance, and the same gate covers the per-user breakdown and the whole-instance export | Removing the names from a per-user export would still hand over other people's spend. Verified: a `viewer` role got 403 on both formats with the reason, and their own export still worked. |
| D63 | Cross-checking a bill | Every figure is compared against a direct SQL aggregate, never against another API response | A statement derived from the same query as the check proves only that the query is deterministic. Cost matched to 1e-9; requests, unpriced and failed matched exactly. |
| D64 | Rotating a key | Keeps the outgoing credential valid for a grace window (`KEY_ROTATION_GRACE_HOURS`, default 24h); `graceHours: 0` demands an immediate cut-over | Rotating used to invalidate the old digest at that instant, so every agent holding it broke - an outage caused by the operation whose entire purpose is to change a credential safely. The default is a real window because that is the safe direction, and the response states when the old one dies. |
| D65 | How many previous credentials are accepted | Exactly one, replacing any earlier generation | Two overlapping windows would make "which key is still valid" a question with several answers, and the realistic case is a single rotation in flight. |
| D66 | A grace-window request is labelled | `X-Waypoint-Key-Rotated: true` plus `X-Waypoint-Key-Expires`, and the OLD prefix is what the request row records | A grace window with no signal is how a key silently rots: the old credential keeps working until one day it does not. Recording the new prefix instead would make a grace-window call indistinguishable from a current one in the log - exactly the thing an operator needs to see before closing the window. |
| D67 | Closing the window early | `revoke` clears the digest as well as the expiry | An accepted credential with no expiry would never stop being accepted, which is the opposite of revoking. Verified: after revoke the old key is 401 and the new one still works. |
| D68 | Per-key usage reports unused keys too | LEFT JOIN, zeroes included | A list that silently drops keys with no traffic is a list you cannot audit for exactly the question it exists to answer - which keys are stale. |
| D69 | SSO is off unless configured | No issuer or client id means no SSO button and `POST /auth/oidc/start` answers 404 | A half-working sign-in button is worse than none: it takes the user away from the page that works. |
| D70 | PKCE on a confidential client | Used anyway, alongside a client secret | It costs one random string and closes the window where an intercepted `code` (a proxy log, a leaked referrer) can be exchanged by someone else. This gateway is commonly behind exactly the kind of proxy that logs URLs. |
| D71 | id_token validation | Signature against the JWKS by `kid` with an asymmetric-algorithm allow-list, plus exact `iss`, `aud`, `azp` when present, `exp`/`iat`/`nbf` with 60s skew, and the stored `nonce` | Each check answers a real attack: `alg: none` and the RS256-to-HS256 substitution (public key as HMAC secret), a token minted by any other provider, a token issued to a different application at the same provider, and a captured token replayed into another session. Verified one by one, not as a group. |
| D72 | How a completed login reaches the SPA | A single-use opaque ticket exchanged over XHR for the tokens | The callback runs on the server and must hand the browser something. Tokens in a query string end up in history, logs and referrers; a ticket that expires in a minute and can be redeemed once does not. `usedAt` is claimed with a conditional update so two simultaneous requests cannot both win. |
| D73 | What SSO may change about an account | Role mapping on every login, EXCEPT for the only user on the instance | SSO role mapping is authoritative, which is the point of it - but an IdP that maps the operator to `viewer` must not demote them out of their own gateway on their next sign-in. |
| D74 | An SSO account's password | A random `sso:`-prefixed string that bcrypt can never match, and an existing account matched by email is reused rather than duplicated | `passwordHash` is NOT NULL and an empty value would read as a deliberate empty password. Matching by email is what lets SSO and password login coexist for the same person instead of creating a second account that looks like someone else. |
| D75 | Multi-tenancy (T3-4b) | `Tenant` with a NULLABLE tenant on `User` and `Account`; `null` on an account means the SHARED pool, `null` on a user means an instance-level operator | Required `tenantId` with a synthetic default tenant would have meant a data migration on upgrade and a behaviour change for the one-user-one-account shape this gateway was built in. Putting the old behaviour on "no tenant" makes the feature opt-in per person, and the regression check (an instance-level key still routing normally) is what proves it. |
| D76 | What a tenant scopes | Which provider ACCOUNTS a caller may route through - not the dashboard, the audit log or the request table | It is what makes "this team's providers and quota" expressible. Calling it a security boundary would be a promise the code does not keep: two tenants share the log, the tables and the instance settings, and permissions still come from the role. Written on the UI card so nobody assumes otherwise. |
| D77 | The tenant filter is applied to every account query | Buffered, streaming AND embeddings, from one `tenantScope(caller)` helper | A scope that covers only some surfaces is one that can be stepped around: an embedding call would otherwise reach another tenant's account by asking for a vector instead of a completion. |
| D78 | Deleting a tenant | Its users and accounts fall back to the shared pool (`onDelete: SetNull`), and the response says how many moved | "Delete the tenant" reads like "delete everything in it", and does the opposite. Doing the destructive thing from a settings page on a team's accounts is a misreading nobody recovers from. |
| D79 | Tenant membership lives on the USER, not the key | Re-assigning someone moves every credential they hold at once | A key belongs to a person, and a person belongs to a team. Putting it on the key would mean editing every credential when someone changes team, and forgetting one would leave a stale pool reachable. |
| D80 | Endpoint overrides and tenants are independent | Each is a separate filter on the same pool | An override picks a host; a tenant picks whose accounts. Combining them would make the override a way to reach a host through an account the caller should not have, so they compose as filters rather than either winning. |
| D6 | Cache hit-rate metric | `cacheRead / (input + cacheRead)`, labelled as a share and shown with a caveat | For the OpenAI family `input_tokens` already contains cached tokens, so the share is understated; for Anthropic-style providers it is exact. It is a trend indicator, not an accounting figure, and saying so beats publishing a number that looks precise. |
| D7 | Which user's `ProviderConfig` applies to a shared account | The **requesting** caller's, applied as a per-request overlay | Accounts are instance-wide infrastructure, so an instance-wide endpoint override would let one user redirect everyone's traffic. The schema already keys the row by `userId`. |
| D8 | Account bench scope | Per process **plus** a Redis broadcast (T0-8, done) | It started in-memory, so with replicas each benched independently and the health panel reported only the replica that answered. Now the bench is applied locally and published; verified with two live replicas. |
| D9 | Where a `configManage` key may reach config | Only the new config API (`/v1/config`), on top of the owner's `providers.manage` | Deliberately not the whole dashboard: a key that could reach `/users` or `/v1/gateway-keys` would be a credential escalation by a settings toggle. The flag grants the narrow thing its label describes. |
| D10 | Trailing slash on the config collection | Not a route: use `/config`, not `/config/` | Hono registers a child's `/` as the mount path without a trailing slash, and every other collection in this app (`/accounts`, `/providers`) behaves the same way, so this matches the existing convention rather than inventing a special case. |

---

## Verification log

| Date | Item | Evidence |
|---|---|---|
| - | T0-1 | Live: a key restricted to `codex` asking for `deepseek-v4.1-flash` gets **403 `connection_not_allowed`** (buffered) and an SSE error frame (streamed, status already committed); a key restricted to `opencode_go` gets 200. **`rowsAdded: 1`** for three requests, so neither refusal wrote a request row. |
| - | T0-2 | Live, both directions: a key without the flag gets **403 `config_not_allowed`** on read and on write; a key with it gets **200** on `GET /v1/config`, **200** on `PUT /v1/config/groq`, sees its own write on the next read, and can delete it. The dashboard JWT mount (`/config`) reaches the same handlers with no flag. |
| - | T0-3 | 10 policy tests pass (`apps/api/tmp-verify/routing-policy.test.ts`, throwaway): allowlist filters without reordering, an emptied pool is refused rather than silently widened, native accounts get priority 1 and the rest 2 with the fallback kept, and the two policies compose. `nativeProvidersForModel` checked against the live snapshot. **Live routing could not distinguish it**: both `opencode` providers carry a models.dev row for the only multi-provider model in this database, so no request currently has a native/non-native split to observe. |
| - | T0-4 | Live, with an echo server running inside the api container (a container here has no route back to a host process): the override sent a `groq` request to `http://127.0.0.1:8799/v1/chat/completions`, which answered, and the echo log showed **both** custom headers (`x-wptest-header`, `z-last`) with `authorization` still present. After `DELETE`, **0** further echo hits and the same request returned **200** from the real groq endpoint. Before the echo was reachable the same request failed with `Connection error.`, which is the same proof from the other side. |
| - | T0-5 | Live: a request routed to the account whose provider answers `402` benched it, `GET /accounts/health` returned `{reason: "HTTP 402", provider: "opencode_zen", nickname: "wcsp2004", retryInMs: 106228}`, and `POST /accounts/health/clear` emptied the list. **Found while verifying:** the bench is per-process, so each replica benches independently and the endpoint only reports the replica that answered. Tracked as T0-8. |
| - | T0-6 | Live: `GET /accounts` now carries `tokenExpiresAt: 1791104873` for the codex account (an OAuth deadline) alongside `sessionExpiresAt` for the web-session providers. The card warns under 24h and flags an expired credential, reading each field in its own unit (Unix seconds vs ISO) - reading them the same way would put one 50 years out. |
| - | T0-7 | Live: `GET /tokens/analytics?range=total` totals now include `cacheReadTokens: 75376801`, `cacheWriteTokens: 0`, `cacheReadShare: 0.4926`. The card shows the share as a hint because it is provider-dependent and would be misread alone (see D6). |
| - | T0-8 | Live with **two real replicas** (`docker-compose.scale.yml`, both healthy, both subscribed to `waypoint:account-bench`): one failing request through nginx benched the account on the replica that served it, and **both** replicas then reported the same bench (`HTTP 402`, `retryInMs` 119283 vs 119275, 8ms apart, i.e. one shared absolute expiry). Clearing on replica 1 left **both** empty. |
| - | T1-1 | Live on all three scopes, each with the others clear: **per key** `block` → `429 budget_exceeded` naming the key, the amounts and the reset; same cap as `warn` → **200** with `X-Waypoint-Budget-Warning` on the response; **per account** → 429 (`$0.0888` spent); **instance** → 429 (`$2.2181`, "no reset"); limit `0` → **400 `INVALID_BUDGET`**; clearing → 200 again. `/budgets` reported `{spent: 0.0000424, limit: 1e-7, exceeded: true, action: "warn"}`. |
| - | T1-1 (overshoot, measured) | The cached spend is the documented ceiling on accuracy and it was **observed**: a request made 0.6s after the previous one still passed a cap it had already exceeded, because the 10s cache still held the old total; the same request after the window was refused. Spend grew across the run ($0.000106 → $0.000132 → $0.000158), so the figure is real and only ever lags. |
| - | T1-2 | Live against a receiver running **inside the api container** (a container here cannot reach a host process, and the host directory is not shared into the VM, so `docker cp` + `docker exec -d` is the only way). All five event types arrived: `request.failed` with `{provider, model, status 402, error "Insufficient account funds", upstreamAttempts, gatewayKeyPrefix}`, `account.quarantined` with `{accountId, provider, reason "HTTP 402", benchedUntil}`, `budget.threshold` with the full scope status, `request.refused` with `{code, status, message, protocol, gatewayKeyId, clientIp, path}`, and `credential.expiring` with `{accountId, provider, nickname, expiresAt}` after the boot sweep. **Every signature was a valid HMAC**: the receiver recomputed `sha256=` over the raw body with the configured secret and every delivery matched, and each was well formed. |
| - | T1-2 (failure path) | A webhook pointed at a dead port recorded `lastStatus: null` (never answered, deliberately distinct from a 0), `lastError: "Unable to connect..."`, `failureCount: 1` - and the signing `secret` did **not** appear anywhere in the list response. |
| - | T1-3 | Live, measured from the `requests` table because the caller cannot see which account was tried first: **stored priority decides the order** (`zen` priority 1, `go` 2 → `upstream_attempts: 2`, i.e. zen was tried and failed 402 before go served; `zen` 2, `go` 1 → `attempts: 1`, zen never contacted). **Cheapest first overrides priority** (with zen left holding the better priority, `cost_optimized` gave `attempts: 1` on `opencode_go`, the half-price provider: 0.75 vs 1.5 per 1M). **The retry budget is real**, isolated with a key restricted to the account that always fails: `maxRetries 0` → 538ms, `maxRetries 2` → 2379ms, a difference of ~1841ms against the 500+1000ms backoff. **Round robin ignores priority** (zen at priority 1 with `round_robin` → attempts `1,2,1,2`). **The default rotates**: with no `routing.instance` row at all and zen given the best priority, attempts were `2,1,2,1,2,1`. |
| - | T1-3 (defects found) | `PATCH /accounts/:id` **required `nickname`**, so a priority-only update failed with 400 - the account dialog could only ever change priority as a side effect of saving a nickname. And `priority` was validated `min(1)` while the column default and the router both use 0, so priority 0 could never be set through the API. Both fixed; priorities were restored to their original values afterwards. |
| - | T1-4 | Live, with **two different keys belonging to the same person** so a per-user limit is distinguishable from a per-key one: a 1-per-minute **account** limit let key A through and refused key B with `429 account_rate_limited`, cleared and immediately let key B through (`resetRateLimit`). An admin-set spend cap (`PATCH /users/:id/quota`, `users.manage`) refused **both** keys with the account-scope message. `GET /users` returned `quota: {budget, rateLimits}` plus `monthUsage: {spentUsd: 2.2187, requests: 1108}`. Cleanup left `{budget: null, rate_limits: null}`. |
| - | T1-5 | Live: a key create, a key update, a **rotation**, a routing change and an account toggle produced **5 entries with an actor on every one** (`user@example.com`, via dashboard). Diffs were field-level: `noLog: false -> true`, `budget: null -> {limitUsd: 12.5 ...}`, `strategy: "round_robin" -> "cost_optimized"`, `active: true -> false`, and the rotation recorded `keyHash: [redacted] -> [redacted]` with the key prefix visible. **A 400 was not recorded** (the same run added no entry for the rejected routing strategy). An update that changed nothing stored `changes: null` rather than inventing a difference. |
| - | T1-5 (defects found) | Three, all found by the test rather than by reading: (1) the loose secret-substring list matched `maxSessions`, so a real setting looked like a credential - `null -> 0` now records properly; (2) **coarse entries had no actor at all**, because `app.route()` gives a mounted router its own Hono Context and the parent-level middleware could not read what that router set - fixed with a `WeakMap<Request, actor>` (the same mechanism the concurrency slot uses); (3) the rotation endpoint had no explicit entry, so it appeared as a coarse `create` inferred from POST. |
| - | T2-1 | Live with the echo upstream as `mistral`, pointed at by a ProviderConfig override: a **batch of 3** returned `dims: 8`, `indices: [0,1,2]` and `firstValueOfEach: [3, 9, 16]` - the upstream's own values, in the caller's input order; a **single string** normalised to one input; **base64** returned a string decoding to **32 bytes = 8 float32s**. `GET /v1/embeddings/models` listed 6 models across google, mistral and openai. An empty input array answered **400** in OpenAI's envelope, and a **blocking spend cap answered 429** for an embedding - so embeddings are inside the generation policy, not beside it. Three `requests` rows were written with `outcome: embedding`, the real input tokens, and a cost of exactly `tokens x $0.1/1M` (`unpriced: false`). |
| - | T2-1 (defects found) | **The OpenAI SDK assumes `encoding_format: "base64"` when the field is omitted**, and decodes the response accordingly - so a normal JSON float array came back as **2 garbage values from 8** (`[3.85e-37, 3.85e-37]`) with no error anywhere. Isolated by calling the SDK directly in the image: omitting the field gives 2 values, sending `"float"` gives the real 8. And the models.dev provider map is **many-to-one** (`openai` and `codex` both bill as `openai`), so the inverted object kept only the last entry and answered `codex` for an OpenAI model - which is why `text-embedding-3-small` was missing from the list while `codex`, which has no embeddings API, was the only candidate. Both fixed; the same many-to-one flaw was also silently weakening `autoResolve`'s native-provider lookup. |
| - | T2-2 | Live: a request for `wptest-fast` returned **200 with `model: "deepseek-v4.1-flash"`** and the `requests` row recorded the TARGET, never the alias. A second alias pinned to `opencode_zen` produced an `opencode_zen` row (the pin was honoured - it failed 402 because that credential is dead, and a pin deliberately does not fall back). A key whose `allowedModels` lists only the **alias name** was let through for the alias and **refused with 403** for an unlisted model, so an alias cannot become a route around a model restriction. Chains (`a -> b` where `b` is an alias) and an alias shadowing a real model id were both **400** with a message naming the reason. `/v1/models` listed the alias as `owned_by: "waypoint"`, `waypoint_alias: true`, with the target's pricing and the resolved `waypoint_target`. |
| - | T2-2 (test bug, recorded) | The first run reported the model restriction as inert. It was the **fixture**: `Bun.SQL` binds a JS string as a json STRING, so `${'["alias"]'}::jsonb` stored a quoted string and `allowedModelList` parsed a string instead of an array. The product was correct all along (a correctly stored key refuses with 403) - and this is the same trap already recorded for this codebase in round 1, which is why the tracker notes it rather than the code. |
| - | T2-3 | Live against a path-branching upstream inside the container (350ms per frame, so "incremental" is measurable). All four paths streamed: **gemini** ttft 26ms / total 1432ms with 4 deltas, **xiaomi_mimo** ttft 12ms / 2115ms, **deepseek_web** ttft 19ms / 2124ms, and the **non-SSE fallback** ttft 1413ms = total with 1 delta. Text reassembled to `"Hello there!"` in every case, in order, with nothing duplicated or lost. All four `requests` rows carried a **non-null `ttft_ms`**, which is the assertion that matters (see below). The upstream log names the protocol each adapter chose: `POST /v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, `/openai/chat/completions` with `stream: true`, `/chat/completions` with `stream: true`, and `/nonsse/chat/completions`. All twelve adapters now report `stream=yes`. |
| - | T2-3 (what the assertion had to be) | "Text arrived" would have proven **nothing**: the buffered fallback produces text too, all of it at the end. `chatStream` stamps `ttft_ms` on the first non-empty delta and leaves it NULL on the fallback, so a non-null `ttft_ms` can only come from the provider's own `stream()`. That is the column the check reads, and it is now written down in AGENTS.md for the next person. |
| - | T2-4 | Live against a Responses-API echo. **What was SENT**: `tools: [{type: "function", name: "get_weather", nested: false, hasParams: true}]` (the flat Responses shape, not Chat Completions' nested one) and `tool_choice: "auto"`. **The tool loop closed**: the follow-up request carried `input: ["user:...", "function_call:get_weather:call_abc123", "assistant:Let me check that.", "function_call_output::call_abc123"]`, so the assistant's call is replayed as a `function_call` item and the result as a `function_call_output` keyed to the same call id. **What came BACK**: buffered `finish_reason: "tool_calls"` with `tool_calls[0].function.arguments = '{"city":"Paris"}'` reassembled from two delta frames; streaming emitted the name plus argument deltas and ended with `finish_reason: "tool_calls"`. Before this, the buffered path returned `content: ""` and no tool calls, because the model did exactly what it was asked and the adapter dropped the result. |
| - | T2-5 | Live against the **real working provider**, because the claim being tested is that a batch line takes the normal routing path and an echo upstream would prove only the file plumbing. Upload 200 (`object: "file"`, `purpose: batch`); a malformed line **400 naming line 1**; a key restricted to one model **403 at submit time** with the offending `custom_id`; a 3-line batch reached `completed` with `{total: 3, completed: 2, failed: 1}`; the **output file** held the two answers (`"apple"`, `"banana"`) matched by `custom_id` and the failed row with `response: null`; the **error file** held only the failure (400). Critically, **3 `requests` rows** were written with `user_agent: waypoint-batch`, real tokens and real cost, so batch traffic is not invisible in Cost/Usage. Cancel stopped the batch (`cancelled`, worker did not resume it) and, after the fix below, returned **3 recoverable answers** from the 37 cancellations of a 40-line batch, with `request_counts` matching the item rows exactly. |
| - | T2-5 (defects found) | Two, both in the cancel path and both invisible without driving it. (1) **A cancelled batch discarded the work it had already done**: `writeResultFiles` only ran at the end of a normal drain, so a cancel left "2 of 12 done" with no file to fetch - the finished items were billed and unreachable. Cancel now finalises. (2) **The counters disagreed with the rows**: cancel marked queued items failed without touching `request_counts`, so a cancelled 10-line batch reported "0 failed" while its error file held ten rows. `finalizeBatch` now RECOMPUTES the counters from the items, so the number, the files and the item table agree by construction. My own first check of this was too shallow - it counted `custom_id`s, and cancelled rows appear in the output too - which is why the second version asserts on `response.body`, not on row count. |
| - | T2-6 (exact) | Live against the real provider, with the **negative cases carrying the weight** because this feature's failure mode is a wrong answer rather than an error. Same deterministic request twice: **5214ms then 9ms**, same answer, and the second wrote a `cache_hit` row with **0 tokens, cost 0.00000000, latency 3ms**. A different prompt: 1942ms (a provider call). `temperature: 1` twice: 1907ms and 2228ms, never stored and never served. An entry forced past its TTL: 1812ms, not served. A **streaming** caller: 9ms, served from a cache filled by a buffered call, with `ttft=0` (the buffered hits carry `ttft=null`, so the two paths stay distinguishable). 5 provider rows and 3 cache-hit rows, the latter all zero-cost. Purge: 1 entry to 0. |
| - | T2-6 (semantic) | Live with a **fixed-vector embedder** (the same vector for any input), which isolates the plumbing the layer is made of: prompt A stored an entry **with an embedding** (proving the embedder was called), and a completely unrelated prompt B was served from it in **13ms** with a `cache_hit` row and the entry's separate `semantic_hits` counter incremented. What this does NOT measure is semantic QUALITY - whether a real embedding model judges two prompts equivalent is a property of that model, not of this code - so the tracker says exactly that rather than implying a real embedder was exercised. The stack is left with the layer OFF (`CACHE_SEMANTIC_THRESHOLD=0`), which is the shipping default. |
| - | T2-6 (finding) | The first run cached **nothing at all**, and the cause was worth keeping: every response had **empty content** because `max_tokens: 12` was consumed entirely by the model's reasoning before any visible text (`finish_reason: "length"`). The cache refuses to store an empty answer by design - a cached `""` is indistinguishable from a failure and would be replayed long after the cause was fixed - so the guard did its job and the test was wrong. A second cause was subtler: the store is **not awaited** (a cache write must not add latency to the answer it caches), so a check that reads the table immediately after the response can see nothing. Both are now documented in the code and the test polls instead of sleeping. |
| - | T3-1 | Live: a real call stored a 129-byte body, `GET /requests/:id/replayable` said so, and a replay returned the same answer (`"replayprobe"`, 1928ms, 39 input tokens). Replaying against **another model** really went there (`qwen3.8-flash` via `opencode_go`) and its new row names that model. **Attribution**: both replay rows carry `gateway_key_id = none (dashboard)` while the original carries the key - a replay runs as the person who clicked it, so it cannot spend another credential's allowance. A request with no stored body answered **409 `NOT_REPLAYABLE`** with the reason rather than failing obscurely. **Cross-user isolation** verified with a real second user: replay and the replayable check both returned **404**, so the stored prompt (the most sensitive thing this API returns) is not reachable by guessing an id. An image part was stored as `[image omitted from the replay]` with `stripped_parts: 1`, and the replay **said so** in its response instead of quietly sending something different. |
| - | T3-1 (defect found) | Only SUCCESSFUL calls stored a body, because `request-log.ts` has an early-return branch for failures and the first version only instrumented the success branch. A 502 therefore had nothing to replay - leaving exactly the rows someone wants to retry ("the account was disabled, run it again") as the ones that could not be. Both branches now store it, and the check that found it asserts on a **failed** request: replaying the 502 against a working model returned a real answer in 1354ms. |
| - | T3-1 (gap observed, not fixed) | A request that fails on the STREAMING path writes no `requests` row at all - `recordRequest` inside `chatStream` covers success and client-abort, and a provider failure propagates to the route instead. The buffered path records failures (that is what the row above is). Not in T3-1's scope and not fixed here, so it is recorded rather than ignored: a failed streamed request is currently invisible in the request log. |
| - | T3-2 | Every number on the statement was compared against a **direct SQL aggregate**, not against itself. For the real month: `requests 1031`, `input 79,257,397`, `output 1,030,038`, `cacheRead 76,880,545`, `cost 2.216495804` - **cost matched to 1e-9**, and requests/unpriced/failed matched exactly. Breakdowns: 13 models, 6 providers, 5 days, all four CSV kinds and the JSON kind returned the right headers and row counts. **The last data row's field values were checked against the database row** (id, ISO timestamp, user_id, provider, model, status) and matched. A failed call exported with `cost=0` and its upstream error text intact. Next month's statement was empty (the window is half-open, so a boundary request cannot be counted twice), and an invalid month answered 400. **Permission gate**: a `viewer` role got **403** for both the per-user CSV and JSON export with the reason, their statement was scoped `own` with no `byUser` rows, and their own request export still worked. |
| - | T3-2 (test bugs, recorded) | Two, both mine and both worth stating because a check that does not check what it claims is worse than no check. (1) The first attempt compared CSV rows filtered by `key_prefix`, which is only the first 8 characters (`sk_wptes`) and therefore identical for every test key - so it summed other tests' rows and reported a cost mismatch that did not exist. (2) A second script reported "0 CSV rows found" for a row that a direct diagnostic then located in the export with matching values; the product was right and the filter was not, and I could not reproduce the zero-match, so it is recorded as unresolved rather than explained away. |
| - | T3-3 | Live, and every branch of the window: the old key worked **before** rotation (200, no header); after `graceHours: 2` the **OLD key still worked (200)** carrying `X-Waypoint-Key-Rotated: true` and `X-Waypoint-Key-Expires` naming the deadline, while the NEW key carried neither (a current credential is not warned about). **A bogus key was still 401**, so the grace path did not widen authentication. Closing the window early (`revoke`) turned the old key into **401** with the new key still 200, and a later `graceHours: 0` rotation stopped the previous credential **immediately**. `graceHours: 9999` was **400**. **Per-key usage matched direct SQL exactly** (5 requests, `cost 0.00010965`, 187 input tokens), and the three distinct prefixes recorded on those requests (2 + 2 + 1) prove the OLD prefix was attributed to the grace-window calls rather than silently logged as the new one. |
| - | T3-3 (note) | No test could have caught the original behaviour without driving it: rotating and then calling with the old key is the only way to see that it stopped working at that instant, and that is exactly what a caller would experience as an outage caused by the operation meant to prevent one. |
| - | T3-4 (SSO happy path) | The **real authorization code flow** against an OIDC provider running inside the container (discovery, JWKS with a genuine RS256 key, authorize, token). `POST /auth/oidc/start` answered with the provider's authorize URL, and the browser was sent there; that URL carried `state`, `nonce`, `code_challenge` and `code_challenge_method=S256`; the provider redirected back with a code; the gateway exchanged it, verified the signed id_token, and redirected to `/login?ticket=...`. The ticket exchanged for a session (**200**, accessToken), and `GET /auth/me` with that session returned **`sso-user@example.com`**. The **same ticket a second time answered 401** (single use). The account was created with `name: "SSO Test User"` and role **operator**, mapped from the `groups` claim via `OIDC_ROLE_MAP` - not the default - and its stored password hash begins `sso:` so no bcrypt comparison can match it. The owner's admin role was untouched. |
| - | T3-4 (negatives, each its own rejection) | Four attacks, each rejected for its **own** reason rather than a generic failure: an **unsigned token** (`alg: none`) → "jwt signature is required"; a **foreign audience** → "jwt audience invalid. expected: waypoint-test"; a **foreign issuer** → "jwt issuer invalid. expected: http://127.0.0.1:8795"; a **mismatched nonce** → "invalid_nonce". A control with a valid token signed in, so the rejections are the checks working rather than everything failing. |
| - | T3-6 (saved prompts) | Already present and working: `SavedPrompt` plus `/conversations/prompts/*` routes and the QuickChat saved-prompts submenu. Confirmed by reading them rather than assuming the roadmap item was entirely unbuilt, which is why only two of its three parts were written this round. |
| - | T3-6 (conversation search) | Verified against the live API with **both match kinds**, which is the distinction that matters. A term in a **message only**: the chat was titled `Quarterly planning`, the marker appeared only in its second message, and the search returned that chat with `matchedIn: "message"` and the snippet `"the zqwyx rollout is the risk"` - the surrounding text, not just the term. A term in the **title** returns `matchedIn: "title"` and **no** snippet, so a title match cannot show an unrelated message. Case-insensitive; an unknown term returns 0 rather than the whole list; the unfiltered list is unchanged; a search over 200 characters is refused with 400. |
| - | T3-6 (search fixture, twice wrong before it was right) | The first run reported the message path as **broken**, and it was my fixture: the messages route takes `{messages: [{role, content}]}` and my bare `{role, content}` was rejected with a **400 that I was not checking**, so no message was ever stored and the query was never exercised. The second attempt looked like it passed while proving something else again - the app **auto-titles a conversation from its first message**, so the term ended up in the title and the "message match" was a title match. The correct fixture sets a title explicitly and puts the term in a *second* message. Recorded because both wrong versions produced a plausible-looking result. |
| - | T3-6 (comparison page) | `/compare` (new page, route and sidebar entry) sends one prompt to up to four models in parallel, one column each, and is bundled in the served build alongside the search UI (`grep` of the built assets finds "Compare models" and "Search chats"). The response shape it reads was verified live against a real model: **`choices[0].message.content`, `usage.prompt_tokens`/`completion_tokens` and `model` are all present** (200, content `"ready"`, 37/13 tokens). **`provider` and `cost` are NOT in the chat response**, so the "via <provider>" line falls back to the model id and the cost line falls back to the catalog price per 1M - the page does not show the actual per-request cost of a column. Exposing those on the response, or reading them from `/tokens/requests`, is the honest next step; the limitation is visible on the page rather than silent. | **53 tests across 4 files, 53 pass / 0 fail / 134 assertions, exit code 0** via `bun run test`. `apps/api/tests/`: `policy.test.ts` (protocol error envelopes, admission paths, budgets, alias validation, rate-limit windows, tenant scoping), `billing-replay.test.ts` (CSV escaping, statement windows, audit redaction, replay stashing), `provider-mapping.test.ts` (Codex tool/message translation, prompt cache keying), `routing-plan.test.ts` (promoted from the harness). CI is `.github/workflows/ci.yml`: Bun install, `prisma generate`, `bun run lint` across all six workspaces, `bun run test`. Nothing needs a database, credential or Docker, which is what makes it usable on every change. |
| - | T3-5 (the suite found a real bug on its first run) | Writing the audit test surfaced that `diff()` only recorded removals for a **whole-record delete**: `diff({nickname, priority}, {nickname})` returned `null`, so clearing a field while changing another recorded the change and silently omitted the removal. Fixed by walking `before`'s keys that are absent from `after`, and verified **through a real route**: `PATCH /accounts/:id` renaming an account and clearing its endpoint wrote one audit row containing **both** `nickname: … -> …` and the endpoint removal. Four other initial failures were my own wrong assumptions about real signatures (the error envelope is `{status, body, headers}`, `periodWindow` returns `resetsAt` not `end`, `isBlocking` keys off `exceeded`, an empty batch file throws rather than returning `[]`) - corrected against the code, not by weakening the assertions. |
| - | T3-5 (a session-long false note corrected) | "PowerShell reports exit code 1 even when all tests pass" was recorded earlier in this work and was **wrong**: a trivial single-test file exits 0, and the faulty report came from reading the exit code of a PowerShell pipeline (`bun test … 2>&1 | Select-Object`) rather than the process. `bun test` writes its summary to stderr, which the pipeline surfaced as an error record. `bun run test` unpiped exits **0**, and CI therefore reads a truthful code. Recorded in AGENTS.md so nobody "fixes" a green suite. |
| - | T3-5 (harnesses removed) | All **57** throwaway files in `apps/api/tmp-verify/` deleted, including the fake OIDC provider, echo/hook servers and every `tN-live.ts` probe. Their value was the evidence they produced, which is recorded per feature above; keeping them would have left 57 files that cannot run without a live stack and real credentials. | The decisive check is one key, one model, two providers: a user in tenant A requesting a model ONLY tenant B's account can serve was attempted at **tenant A's provider (groq)**; after moving that same user into tenant B, the identical request reached **mistral** (tenant B's account). Tenant A also reached its own pool and the **shared** account (opencode_go), and was never served by mistral, so isolation is a filter rather than an accident of ordering. The **instance-level user was unaffected**: a real request through the admin key returned 200 via `opencode_go`, which is the regression check that matters for an existing install. Tenant CRUD: create (with a 409 on a duplicate slug), rename, and **delete that moved 1 account back to the shared pool** - verified in SQL as `tenant_id IS NULL`, and `usersMovedToShared`/`accountsMovedToShared` are reported because "delete the tenant" does NOT delete its members. |
| - | T3-4 (fixture failure caught) | My first negative run reported that **all four attacks signed in** - which is implausible, and was. Two defects in the harness: a PowerShell-mangled kill script that never parsed, so **no provider was ever restarted** and all five cases hit the same valid one; and, once the restarts worked, my provider reused one `kid`, so the gateway's legitimately-cached JWKS served a stale key and **every** case failed with "invalid signature" - including the valid one, which hides the result just as badly in the other direction. Fixed by making the kid change per start (what a real rotation does). The lesson is recorded because the intermediate state looked like a passing test both times. |

---

## Phase 0 - finish what already exists

These are columns and a model that the dashboard already exposes and nothing
reads. Finishing them is cheap and closes a live security gap.

- [x] **T0-1 `allowedConnections`** - provider allowlist enforced when the
      routing pool is built (`applyRoutingPolicyWithNative`). A pool emptied by the
      allowlist is refused with 403 `connection_not_allowed`, never silently
      widened to every provider.
- [x] **T0-2 `configManage`** - a gateway key may reach the config API only if it
      carries the flag, on top of its owner's `providers.manage` permission. The
      dashboard JWT reaches the same handlers through a second mount, so the two
      surfaces share one implementation. Verified 403/200 in both directions.
- [x] **T0-3 `autoResolve`** - prefer the model's native provider through
      `Account.priority` (the only ordering the router's rotation cannot defeat),
      with the non-native accounts kept as the fallback. Only applies when the
      surviving pool actually contains both kinds.
- [x] **T0-4 `ProviderConfig`** - per-caller `endpoint` and `customHeaders`,
      applied in `toAdapterAccount` (the only point that knows both the
      instance-wide account and the per-user override), merged by
      `withCustomHeaders` so the provider's own credential headers always win.
      CRUD at `/config` (JWT) and `/v1/config` (key with `configManage`), and a
      card on the provider detail page. Verified with an echo server: the request
      arrived at the override and both headers were on it.
- [x] **T0-5 Account health panel** - `/accounts/health` (read) and
      `/accounts/health/clear` (write), registered **before** `/:id` so Hono does
      not read "health" as an account id, plus a panel on the Health page with the
      reason, a live countdown, and "Retry now" per account. Verified against a
      real `402` from a live account.
- [x] **T0-6 Credential expiry** - `sessionExpiresAt` and `tokenExpiresAt` are
      returned by `GET /accounts` and rendered on the account card, with a warning
      under 24 hours and an explicit "expired" state.
- [x] **T0-7 Cache hit-rate card** - `totals.cacheReadTokens`,
      `cacheWriteTokens` and `cacheReadShare` on the analytics payload, and a
      fourth headline card on the dashboard. 75.4M cache-read tokens and a 49.3%
      share are visible on this instance for the first time.
- [x] **T0-8 Share the account bench across replicas** - benches and clears are
      published on `waypoint:account-bench` (a second Redis channel, best-effort,
      carrying an ABSOLUTE expiry so a late delivery cannot extend a bench), and a
      replica that receives one never shortens its own. Built on the model-catalog
      invalidation pattern but with the opposite failure trade recorded in the
      code: a missed invalidation costs a stale listing, a missed bench costs real
      upstream round trips. **Found while building T0-5, not part of the original
      list.**

## Phase 1 - remove real risk

- [x] **T1-1 Spend caps and budget alerts** - three independent scopes (per key,
      per user, instance) where the lowest wins, enforced on generation paths in
      `requireCaller`, with `warn` reported as an `X-Waypoint-Budget-Warning`
      response header and `block` answering 429 `budget_exceeded`. `budgets.ts`
      evaluates the spend, a calendar-period window (not "30 days"), and a bounded
      cache whose overshoot is documented on `/budgets` and in the UI. Per-key caps
      ride on the key CRUD, your own cap is `PUT /budgets/me`, the instance cap is
      `PUT /system/budget` behind `settings.manage`, and the Dashboard has a
      **Budgets** section with a burn-down bar per scope and an inline editor.
      **Alert delivery (webhook/email) is T1-2** - this item records the breach and
      shows it; T1-2 carries it off the box.
- [x] **T1-2 Webhooks / alerting** - a `Webhook` model, an HMAC-signed JSON POST per
      delivery (one attempt, no retry ladder, **never** auto-disabled), and five
      event types wired at the place that knows about each: `request.refused` at the
      single `refuse()` helper every policy denial now goes through,
      `request.failed` in `logRequest` (the one function every failed request
      passes, whatever protocol it arrived on), `account.quarantined` in
      `quarantineAccount`, `budget.threshold` at the cap check, and
      `credential.expiring` from a sweep whose interval `0` disables. Storms are
      throttled by a per-key dedupe window, `lastStatus`/`lastError`/`failureCount`
      are surfaced per row, and the delivery counters are on `/healthz`. CRUD plus
      a **Test** button at `/webhooks` (needs `settings.manage`), and a Webhooks
      page in the sidebar. Verified with a receiver inside the container: all five
      events arrived with valid HMAC signatures.
- [x] **T1-3 Routing configuration** - `strategy` and `maxRetries` are real settings
      in `system_settings` (`GET|PUT /system/routing`, write needs `settings.manage`),
      and the two strategies that only existed as names now work: `cost_optimized`
      orders by the model's synced list price and `latency_optimized` by measured
      successful latency per provider over 24h. All of them are expressed as
      `Account.priority` levels so the router's rotation cannot defeat them, and
      `autoResolve` is applied as the outermost level so a caller's native-provider
      preference outranks a cent of price difference. Settings has a **Routing** tab
      showing the strategy, what it does, the retry budget and the priorities
      currently in force (moved there from the Providers page, which is about which
      providers exist rather than which one pays). The account dialog's priority field was
      corrected to match the storage (`0` allowed, "lower first"), and the
      `PATCH /accounts/:id` defects that made it unusable were fixed.
- [x] **T1-4 Per-user quotas** - `User.rateLimits` (the request limit that follows
      the account rather than the credential) plus the `User.budget` from T1-1, both
      enforced in `requireCaller` alongside the per-key limits. `PUT /budgets/me`
      now takes `{budget?, rateLimits?}` where an omitted field means "unchanged"
      and `null` means "clear", and an operator sets someone else's with
      `PATCH /users/:id/quota` (`users.manage`). `GET /users` gained `quota` and
      `monthUsage` (one grouped query, not one per user) and the Users page gained
      a quota column and an edit dialog.
      **Efficiency, not just features:** `requireCaller` now reads the caller's row
      ONCE for the per-user limit, the per-user cap and the role's permissions,
      where it previously read it twice; the budget check takes the key and user
      budgets from the rows authentication already fetched, so it costs a query only
      when a cap exists and its spend cache is cold.
- [x] **T1-5 Audit log** - an `AuditLog` row per configuration change with actor,
      actor email (denormalised, so deleting a user does not erase their history),
      target, action, field-level diff, how the actor reached the API, client IP and
      a `coarse` flag. Wired at the mutating handlers for keys (create/update/delete
      /rotate), accounts (create/edit/delete/enable/disable/clear-bench), roles and
      users (quota, role assignment, deletion), routing, budgets (instance and
      personal) and webhooks and provider overrides via the guarantee below.
      `auditMutations()` is registered ONCE on the app, in front of every route, and
      writes a coarse entry for any mutation a handler did not describe - so a router
      added later cannot be silent. Read-only `GET /audit` with keyset pagination
      plus `GET /audit/facets`, and an **Audit log** page in the sidebar. There is no
      write or delete route: a log an operator can edit through the API is not
      evidence.

## Phase 2 - capability gaps that block clients

- [CUT] **T2-1 `POST /v1/embeddings`** - OpenAI's request and response shape
      (`float` and `base64`, a string or an array of strings, `dimensions`), routed
      through the SAME pool, connection allowlist and routing plan as chat, so an
      operator's strategy and a key's restrictions apply here too. Adapters gained an
      optional `embed` (OpenAI, Mistral, Google Gemini), the pool is capability-filtered
      to providers that implement it, and `GET /v1/embeddings/models` advertises which
      models can be embedded - necessary because the chat catalog deliberately filters
      embedding models out. Embeddings are inside the generation policy (concurrency,
      budgets, rate limits) and are written to the `requests` table with
      `outcome: embedding`, so cost analytics include them. UI: an **Embeddings**
      page that runs a real embedding through the gateway (one input per line) and
      shows the dimensions, a vector preview and the token count. **CUT:** built and
      verified, then removed as out of scope for a personal gateway - see "Scope cut:
      embeddings, batches and the invoice" at the end of this file.
- [x] **T2-2 Model aliases** - `{alias, target, provider?, description?, enabled}`
      in `system_settings`, resolved in the provider service so every surface gets it, with the model REPLACED so routing, pricing and the request
      log all see the real id. A provider pin is a pool filter with no fallback.
      Validation refuses chains and shadowed ids (400, with the reason) while an
      unknown target is only a warning. `GET|PUT /system/aliases` plus a
      `check` endpoint, and aliases are appended to `/v1/models` as
      `owned_by: "waypoint"` so clients can discover them. `allowedModels` accepts
      either the alias name or its target. UI: a **Model aliases** card on the Models
      page (add/edit/remove, target autocomplete from the catalog, provider pin).
- [x] **T2-3 Streaming** for `gemini`, `xiaomi_mimo`, `deepseek_web` - all three
      gained `stream()`, so **every adapter now streams** and the buffered fallback is
      unreachable for the providers that exist. Gemini uses `generateContentStream`
      (mapping `thought: true` parts to `reasoning` and complete `functionCall` parts
      to `tool_call`) and honours the `ProviderConfig` endpoint as the SDK's per-model
      `baseUrl`; Xiaomi reuses the shared OpenAI chunk translator; `deepseek_web`
      streams SSE when the provider sends it and emits the whole body as one `text`
      event when the provider ignores `stream: true`, and it now honours the endpoint
      override it used to hardcode past. This was the original symptom of the
      engagement: a "streamed" request arriving as one lump after a full generation.
- [x] **T2-4 Codex tool calls** - the one adapter with no tool support, so a
      Codex-routed agent could not use tools at all. Now: tool definitions are sent in
      the **flat** Responses shape (the nested Chat Completions form arrives as a
      nameless tool and fails silently), `tool_choice` is mapped, a `tool` message
      becomes `function_call_output` and the assistant's calls are replayed as
      `function_call` items so the loop can close, `function_call` output items are
      parsed into `toolCalls` on the buffered path, and the streaming path emits
      `tool_call` frames carrying the name plus argument deltas. `finishReason`
      reports `tool_calls` on both paths. The adapter also honours the
      `ProviderConfig` endpoint, which it used to ignore.
- [CUT] **T2-5 Batch API** - `POST /v1/files` (multipart or raw JSONL, `purpose: batch`
      only, validated and size-capped), `GET /v1/files/:id` and `/content`,
      `POST /v1/batches`, `GET /v1/batches`, `GET /v1/batches/:id`,
      `POST /v1/batches/:id/cancel`, plus `GET /v1/batches/:id/items` for the
      per-item reasons OpenAI does not expose - "3 of 40 failed" is not actionable
      without them. Every item runs through `providerService.chat`, so routing,
      fallback, pricing, the account bench and the `requests` table all apply to
      batch traffic exactly as to live traffic. Files live in Postgres so a rebuild
      cannot invalidate an in-flight batch, and the worker resumes on boot. A key's
      model restriction is enforced at submit time, because a batch never passes
      through the per-request check. Cancelling finalises, so finished work is still
      delivered. UI: a **Batches** page (paste JSONL or use a sample, watch progress,
      download results and errors, see why items failed, cancel). **CUT:** built and
      verified, then removed as out of scope for a personal gateway - see "Scope cut:
      embeddings, batches and the invoice" at the end of this file.
- [x] **T2-6 Prompt / semantic cache** - an identical deterministic request is
      answered without calling a provider. Exact matching is always on; the semantic
      layer is opt-in via `CACHE_SEMANTIC_THRESHOLD`, because "close enough" is a
      judgement about the caller's workload. Only an explicit `temperature: 0`
      request is ever stored or served, and an empty answer never is. Cached answers
      are logged as `cache_hit` with zero tokens and zero cost, and can be replayed to
      a streaming caller (`ttftMs: 0`, which keeps that distinct from the buffered
      fallback where `ttftMs` is null). LRU-capped, TTL'd and swept on a timer, with
      `GET /cache`, `DELETE /cache` and `POST /cache/sweep`. UI: a **Prompt cache**
      card on the Dashboard (cached answers, hits, estimated saving, semantic hits,
      the top entries, and a Clear cache button). **The semantic layer was CUT** with
      embeddings, leaving exact matching - see "Scope cut: embeddings, batches and the
      invoice" at the end of this file.

## Phase 3 - operational maturity

- [x] **T3-1 Request replay** - the normalised request is stored in a separate
      `request_bodies` table (bounded, images replaced by a named placeholder, and
      nothing at all for a `noLog` key), so a logged call can be re-run from the
      request drawer, optionally against a different model. Runs with the REPLAYER's
      authority, so it cannot spend another credential's allowance; the destination is
      re-resolved through current routing, because the point is "what happens now".
      `POST /requests/:id/replay` and `GET /requests/:id/replayable`, both scoped to
      the caller. Failed requests are replayable too - that is the case the feature
      exists for. UI: a **Replay** control in the request detail panel with an
      optional model field and the answer shown inline, including a note when
      attachments could not be stored.
- [x] **T3-2 Usage export and invoice view** - `GET /tokens/export` streams CSV (or
      returns JSON) for one request row each, or pre-aggregated by model, provider, day
      or user; keyset-paginated in batches of 1000 so a year costs the same memory as a
      day. `GET /tokens/invoice?month=YYYY-MM` is the monthly statement: totals,
      breakdowns by model/provider/user/day, the instance cap's context, and the
      caveats a bill needs - the `unpriced` count, failed requests as zero-cost, cache
      tokens listed separately - plus `GET /tokens/invoice/months` for the picker. The
      window is half-open in server time, the same frame the caps use. `usage.view` for
      your own usage, `usage.viewAll` for the instance, and that gate covers the
      per-user breakdown and the whole-instance export rather than only hiding names.
      UI: an **Invoice** page with a month picker, the statement, a daily bar chart and
      export buttons. **The invoice view was CUT** and the export is kept - see
      "Scope cut: embeddings, batches and the invoice" at the end of this file.
- [x] **T3-3 Key rotation with a grace window + per-key usage** - rotating issues a
      new secret and keeps the outgoing digest valid for a window (default 24h,
      `graceHours: 0` for an immediate cut-over, one previous generation at a time).
      A request on the old credential is answered with `X-Waypoint-Key-Rotated` and
      `X-Waypoint-Key-Expires`, and the request row records the OLD prefix so a
      rolled-out credential is visible in the log. `POST /v1/gateway-keys/:id/grace`
      closes the window early (clearing the digest too, because revoking an expiry
      without revoking the credential would not revoke it) or extends it.
      `GET /v1/gateway-keys/usage` reports per-key requests, tokens, cost, failures
      and last use for a window, including keys with no traffic, gated by
      `usage.viewAll` for the instance view. UI: the Gateway Keys table shows each
      key's use in the window beside last-used, badges a live grace window, and the
      rotation toast states whether the old key still works and until when.
- [x] **T3-4a SSO / OIDC** - authorization code flow with PKCE against any OIDC
      provider, configured by env (`OIDC_ISSUER`, `OIDC_CLIENT_ID`,
      `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`, scopes, button label, role claim and
      mapping, default role, auto-create, allowed domains/groups). Discovery and JWKS
      are cached; the id_token is verified for signature, issuer, audience, `azp`,
      expiry and nonce; roles come from a claim mapping restricted to roles that
      exist; an existing account is reused by email and the owner's role is never
      demoted. The state row and the single-use login ticket live in the database so
      the flow survives landing on a different replica, and both are swept on a timer
      because an unswept row is a replay window rather than storage. UI: a **Sign in
      with SSO** button (naming the provider host) on the login page, which exchanges
      the ticket for a session and reports provider errors in plain words.
- [x] **T3-4b Multi-tenancy** - a `Tenant` is a named pool of provider accounts.
      `Account.tenantId = null` means **shared** (reachable by everyone) and
      `User.tenantId = null` means an **instance-level operator** (may reach every
      account) - both are the existing behaviour, so an install that adds no tenant
      routes exactly as before. A caller with a tenant sees that tenant's accounts
      plus the shared pool, enforced by one `tenantScope` helper on the buffered and
      streaming account queries. Membership lives on the user, so
      re-assigning someone moves every credential they hold at once. CRUD at
      `/tenants` (create with a duplicate-slug 409, rename, delete that moves members
      back to the shared pool rather than deleting them) plus user and account
      assignment, all audited. UI: a **Tenants** card on the Users page that lists the
      pools and the two defaults in words, creates and deletes them, and moves users
      and accounts between them.
- [x] **T3-5 Tests and CI** - a permanent suite at `apps/api/tests/` run by
      `bun run test` (65 tests, Bun's own runner, no new dependency) covering the pure
      logic that this project got wrong at least once: protocol error envelopes per
      protocol, the admission paths, budget parsing and windows, alias validation,
      rate-limit windows, tenant scoping, CSV escaping, statement windows, audit
      redaction and field removal, replay stashing, and the Codex
      and prompt-cache shape mappings. **The tests must not need a database, a
      credential or Docker** - that is the constraint that keeps them running on every
      change, and it is why the live verification lives above in this file instead.
      CI (`.github/workflows/ci.yml`) installs with Bun, generates the Prisma client,
      typechecks all six workspaces and runs the suite. The 57 throwaway harnesses
      from the live rounds are deleted; their evidence is the log above.
- [x] **T3-6 Playground upgrades** - **saved prompts** already existed
      (`SavedPrompt`, `/conversations/prompts/*`, the QuickChat submenu).
      **Conversation search** is new: server-side `?search=` on `GET /conversations`,
      matching titles OR message content case-insensitively (server-side because the list
      is capped at 200 recent chats, so a browser filter would fail exactly on the old
      thread searching exists for), returning `matchedIn` and a snippet for message
      matches so a result explains why it matched. The sidebar gains a search field and
      shows results as a **flat** list, since re-grouping a search hit by folder and date
      buries it in the structure the user is escaping. **Model comparison** is new:
      `/compare` sends one prompt to up to four models in parallel, one column each, with
      latency and token counts per column, and says on the page that every column is a
      separate billed request.

## Instance settings (values in the database, not in code)

Nothing operational should require editing a file and rebuilding an image. Every tunable is
now declared **once** in `apps/api/src/services/instance-settings.ts` with a type, a default,
a bound and a description; the value is read from `system_settings`, so it is visible and
editable from the dashboard, and the API and the UI are both generated from that registry -
a new setting appears in both without touching either. The dashboard lays the settings out as
tabs built from the registry's own `group` field (Routing pinned first, the rest alphabetical,
one card per setting), so a setting added under a new group cannot end up unreachable behind a
tab list somebody wrote by hand. A duration is also reported back in the unit it is written in
rather than in milliseconds: a rejected `auth.accessTokenTtl` says "Must be at most 30d" and its
field reads "1h to 30d" (with a stored `120000` shown as "2m"), because a bound a reader has to
divide by 86.4 million before it means anything is a bound they will not check.

**Precedence:** a stored row wins. With no row the declared default applies, and where a
setting already had an environment variable, that variable seeds the default - so a
deployment configured by env keeps working and the database becomes the place to change it.

**Reads are synchronous.** The table is loaded once into an in-memory snapshot (at boot, on
every write, and on a timer for rows changed by another replica), because `jwt.sign` takes
`expiresIn` on the spot and a policy check should not become `async` for a number. The cost
of a stale snapshot is a change taking a few seconds to take effect.

**What deliberately stays in code**, because "everything in the database" is not the same as
"nothing in code": protocol and format facts (the MCP protocol version, the models.dev URL,
OAuth endpoints), algorithmic constants (the opaque-token unit scale, the cache-key
separator - changing them changes the meaning of stored data), and **secrets** (`JWT_SECRET`,
provider credentials: a signing secret in a settings table would be a downgrade, and
credentials already live encrypted on `Account`).

**14 settings** across 9 groups: session lifetimes, account quarantine, routing latency memory,
gateway concurrency and body size, web-search timeout and results, webhook replay window,
three OIDC cache and ticket lifetimes, the price-refresh interval, and the audit queue depth.

**Declared == wired.** Every setting in the registry is read by the code that used to hardcode
it - checked by grepping the read sites against the declarations, because a settings form with
fields that do nothing is the same "decorative control" problem as a switch with no reader.
`routing.maxRetries` was declared in the first pass and then **removed**: the value it would
replace bounds what the routing config may *ask for*, which is a validation invariant rather
than a runtime preference, so exposing it would let an operator raise the limit that stops a
misconfiguration fanning one request across every account.

**Verified against the running stack:** the registry is served (14 settings, 9 groups, each
with its bound and whether a row is overriding it); a stored value is honoured - the access
token a session is issued goes **86400s (default) → 7200s (`2h`) → 10800s (`3h`) → 5400s
(`90m`, the same setting in another unit) → 86400s after Reset**; `system_settings` holds the
row while it is set and loses it on Reset; four bad values are each refused with the bound
they missed (`0ms` "at least 3600000", `900d` "at most 2592000000", an unknown key, and a
negative body size); and **a change takes effect with no restart** - with the default 25MB
limit a 1.5MB body reaches the router, after storing `gateway.maxBodyMb = 1` the *same* body
is refused **413 "Request body is 2 MB, over the 1 MB limit."**, and after Reset it is
accepted again. 9 unit tests cover the duration parser, the bounds rule and the registry's own
consistency.

**A bug the tests caught before it shipped:** the registry declared duration bounds in the
*display* unit (hours, days) while validation compared *milliseconds*, so the default `24h`
was rejected for exceeding a maximum of `720` and **both session lifetimes were unsettable**.
The invariant that caught it - "every declared default passes its own validation" - is now a
test, because the default path is the state every fresh install starts in.

## Bug fixes after the roadmap

| # | Symptom | Root cause | Fix and evidence |
|---|---|---|---|
| 6 | **The Embeddings page offered models that could not work.** Its dropdown listed **6** embedding models while only `mistral-embed` could be served on this install; the others answered `400 status code (no body)` | `embeddingModels()` advertised every embedding model the *price catalog* knows for an embed-capable provider, without checking that an **active account** exists for that provider. A model with no account behind it fell through to whatever other account happened to be embed-capable, whose upstream rejected the id - so the client got a bare upstream 400 that names nothing, for a model the gateway itself had advertised. | The list is filtered to providers with an active account, and `embed()` tries the provider the catalog names for that model **first** - ordering, not filtering, so a proxy account that serves it anyway keeps working. When a requested model is not served, the upstream message is kept and the gateway's context appended. Verified: the list went **6 models → `mistral-embed` only**; `mistral-embed` returns **200, 1-2 vectors × 1024 dims** with real token counts; and an unserved id now reads `400 status code (no body). This gateway does not serve \`text-embedding-3-small\`; available: mistral-embed.` |

| # | Symptom | Root cause | Fix and evidence |
|---|---|---|---|
| 1 | **Benched accounts read `HTTP 401`** on every load of `/health`, while the rest of that page worked | `BenchedAccounts` used a bare `fetch("/api/accounts/health")`, which sends **no credentials**. Every other dashboard call goes through the shared axios instance, whose request interceptor attaches `Authorization: Bearer <token>` from the Redux store. The only other thing that page fetches is `/api/health`, which is **public** (`app.get("/health")` in `index.ts`, outside the authed routers), so the page looked mostly fine and only this card failed. The Clear/Retry buttons were broken the same way. | Both calls now use the axios instance, and a failed clear is **reported** rather than swallowed (the old code ignored it, so a button that did nothing looked like one that had worked). Verified: `/accounts/health` answers **401 with no credentials** and **200 `{"benched":[]}` with a token**; the rebuilt bundle contains the new code; and the card was driven **in the browser through a real login**, where `/health` renders "None. Every active account is being tried." with no 401. |
| 2 | A latent verification gap, found while fixing 1 | T1-1's live verification drove `/accounts/health` **directly with a token**, so a missing browser-side header was invisible to every check: typecheck, tests and the bundle all passed while the card was broken for every user. | New `apps/web/tests/api-credentials.test.ts`: any `fetch("/api/...")` in `apps/web/src` outside an allowlist of genuinely public endpoints fails the suite. **Falsified on purpose** - reintroducing the exact bug makes it fail, removing it makes it pass. It also asserts the interceptor is the single place the token is attached. |
| 3 | A false alarm worth recording (no code change) | While reproducing bug 1 through the browser I injected a session into `localStorage` by hand. The page then cleared itself, the persisted token became `"null"`, and every request 401'd - which looked like a **second** bug, a hard-reload race between the first query and redux-persist rehydration. It is not: `main.tsx` wraps the whole app in **`PersistGate`**, so rendering (and every query) waits for rehydration, and a real session cannot race it. The wipe came from the 401 that my hand-built session provoked, which the axios interceptor turns into `clearAuth()`. | Reproduced the same page with a **real login** (temporary user, since `/register` is closed once a user exists and there is no admin user-create route), where the card renders correctly - which is both the proof for bug 1 and the disproof of the phantom race. The temporary user was deleted; `users` is back to 1. |
| 4 | **`Benched accounts` still read `HTTP 401` after the first fix** — reported by the user from `localhost:3000/health` | Two separate causes, and the first fix only addressed one. **(a)** `/health` is declared **outside `ProtectedRoute`** in `App.tsx`, so it renders with **no session at all** - it is a public status page, which is right, but the Benched card needs auth, so an anonymous visitor got a raw HTTP error where "sign in" was the answer. **(b) There was no way to renew a session.** `generateTokens` issued a 7-day `refreshToken` and reported `expiresIn: 86400`, but **nothing could consume it**: `authRoutes` had only `/register` and `/login`. After 24h the access token simply died, every authenticated call 401'd, and the UI stayed "logged in" - a zombie state whose only authenticated call on this page is that card. | **(a)** The card now distinguishes 401 from a failure and offers the fix: "Sign in to see benched accounts. Go to sign in". **(b)** `POST /auth/refresh` implemented, plus a **single-flight** renew-and-retry in the axios interceptor: one shared renewal for concurrent 401s, a retry of the original request with the new token, and `clearAuth()` only when renewal genuinely fails. `refreshTokenUserId` **requires the `type: "refresh"` claim** - both tokens are signed with the same secret, so without it any leaked access token could mint a fresh 24h session indefinitely. Verified: refresh token → 200 with a new pair; **access token → 401**; foreign secret → 401; expired → 401; missing → 400; the renewed token works on `/auth/me` (200); and **in the browser**, a session whose access token was replaced with an expired one loaded the card successfully and the stored token **rotated to a fresh one silently**. |
| 5 | A bug in fix (b), caught only by the browser test | The renewal posted to `${axios.defaults.baseURL}/auth/refresh`. `baseURL` is set on the `api` **instance**, not on the global axios object, so it was `undefined`, the POST went to `/auth/refresh`, nginx did not proxy that path, the SPA fallback answered with `index.html`, and every renewal failed **silently** with the user logged out - the fix appeared to do nothing. | `api.defaults.baseURL`. Worth recording because the code typechecked, the endpoint tested green from the shell, and only driving it in a browser showed the failure.

## Scope cut: embeddings, batches and the invoice

This gateway is a **personal** one: a single operator routing their own traffic. Three
features were designed for a shared, multi-user deployment and were removed rather than
left to rot, because unused surface is still surface to keep working. Nothing else in the
gateway changed.

| Removed | What went | What stayed, and why |
|---|---|---|
| Embeddings (T2-1) | `POST /v1/embeddings`, `GET /v1/embeddings/models`, the Embeddings page, `Adapter.embed` on the OpenAI, Mistral and Gemini adapters, `EmbedRequest`/`EmbedResponse`, `embeddings-compat.ts`, `providerService.embed()` | The provider capability filter (`isChatModel`) still keeps embedding-only models out of the routable list, so a catalogue full of `mistral-embed-*` is unaffected |
| Batch API (T2-5) | `/v1/files`, `/v1/batches*`, the boot worker, the `BatchFile`/`BatchJob`/`BatchItem` tables, the `batch.completed`/`batch.failed` webhook events, the Batches page | The `requests` row shape and the routing path are untouched, so nothing that reads usage had to change |
| Invoice (T3-2, half) | `buildInvoice()` and `GET /tokens/invoice`, `GET /tokens/invoice/months`, the Invoice page | `GET /tokens/export` (CSV and JSON, streamed, keyset-paginated) is KEPT: same service, and it is the reason `services/billing.ts` still exists |
| Semantic prompt cache (T2-6, half) | `CACHE_SEMANTIC_THRESHOLD`, `CACHE_EMBED_MODEL`, `cosineSimilarity()` and the semantic scan, `PromptCacheEntry.embedding` and `.semanticHits`, the semantic counters on the dashboard card | Exact-match caching survived this cut for a while - one row per `sha256` of the normalised request, `temperature: 0` only - and was then removed too: it fired zero times in a month (see the 2026-12-05 round) |

Two consequences worth recording:

1. **The tables are gone from `schema.prisma`, not merely unused.** This stack has no
   committed migrations (the directory is gitignored) and `apps/api/docker-entrypoint.sh`
   runs `prisma db push --accept-data-loss` on start, so the next container start **drops**
   `batch_files`, `batch_jobs`, `batch_items`, plus `prompt_cache_entries.embedding` and
   `prompt_cache_entries.semantic_hits`. Any in-flight batch is discarded by design.
2. **`GatewayKey.allowedModels` is no longer set on the request context.** `c.set("allowedModels", …)`
   existed for the batch submit path, which validated every line against the key's model
   restriction. The field itself is untouched and still enforced for live traffic in
   `requireCaller` (`allowedModelList(identity.allowedModels)`, `middleware/protocol-auth.ts:584`),
   so a narrowed key is not affected by this cut.

Also removed with them: the `Adapter.embed` member on the `ProviderAdapter` interface, the
`Embed` section of `packages/types/src/index.ts`, the two `CACHE_*` variables in
`docker-compose.yml`, the embeddings/batch entries in `apps/api/tests/policy.test.ts`, and
the whole `batch input validation` block in `apps/api/tests/billing-replay.test.ts`.

Verified: `bun run lint` reports 0 errors in all six workspaces and `bun run test` is green,
then both images are rebuilt and the gateway is driven through the running stack. The
evidence bar at the top of this file applies to a removal too: the check is that the
surfaces are **gone**, not that the tree compiles. |

## UI pass: sections, not cards

Six pages were built one card at a time and it showed: a page printed its own name one
line below the app header that already prints it, a table sat in a Card that drew a second
frame around the frame the table already draws, four figures meant to be read together
were four separate cards, a page whose whole content was one form was one large card, and
one page rendered a Card *per row*. The named pages were rebuilt around four rules, and
the rules are the part worth keeping.

| Rule | Why |
|---|---|
| A page never prints its own name | `apps/web/src/components/Layout.tsx` renders the page title from `routeNames`, so a page-level `<h1>`/`<h2>` repeats it immediately below |
| A page is a stack of `Section`s | A section supplies heading, description and meta without drawing a box, so a page has exactly as many frames as it has things to separate |
| One frame per thing | `DataTable` draws its own border, so `Card > Table` is double-framed; a page's main object owns its space instead of sitting in a box |
| Numbers read together share one `StatStrip`, and a permanent caveat is a `SectionNote` | N cards put N frames between comparable figures; a footnote in a Card reads as something to act on, and an alert reads as something wrong |

| Page | Was | Is |
|---|---|---|
| Dashboard | four gradient `StatCard`s, seven bare `<h3>` headings, the unpriced-request caveat as a stray paragraph | one `StatStrip` of four, a `Section` + `SectionHeader` per block, the caveat as a `SectionNote` |
| Compare | one Card holding the prompt, a `max-h-48` cloud of all 91 model chips and the Run button | `Prompt` and `Models` sections: a textarea, a searchable picker with removable chips capped at 4, answers in a 2-column grid |
| Models | Cards stacked below the table (aliases, and a boxed `Item` for one pricing footnote) | `Catalogue` section owning the viewport height, then `AliasesSection` and the pricing `SectionNote`, which scroll with the page |
| Users | Card "Users" wrapping the table, Card "Roles" showing every role with all 17 permission badges at once | `Members` section with the table directly, `Roles` section of compact rows with per-role counts, badges clustered and labelled inside the editor |
| Webhooks | its own page padding inside the app padding, a duplicated `<h2>`, a Card for a four-number strip, a Card per webhook, a Card empty state, raw `<input type="checkbox">` | `Destinations` section, one `StatStrip`, one bordered list with a row per destination, `Empty` for the empty and failed states, the UI `Checkbox` |
| Audit log | its own page padding, a duplicated `<h2>`, a raw `<select>`, one Card per entry | the target filter in the header, one bordered list of entries, changed fields as a definition list, `Empty` for the empty state |

New shared pieces: `apps/web/src/components/section.tsx` (`Section`, `SectionHeader`,
`SectionNote`), `apps/web/src/components/stat-strip.tsx` (`StatStrip`, `Stat`), and
`apps/web/src/components/aliases-section.tsx` (replacing `aliases-card.tsx`, deleted).
`prompt-cache-card.tsx` and `budgets-section.tsx` were reshaped onto the same kit so their
host pages no longer have to space them. `Layout.tsx` also gained the missing
`"/users": "Users"` route name, so that page's header stopped falling back to the product
name.

One bug the pass surfaced: the Audit target filter bound base-ui's `onValueChange` straight
to a `useState<string>` setter. base-ui's signature is `(value: string | null, details) =>
void`, so `tsc` rejected it (`Type 'Dispatch<SetStateAction<string>>' is not assignable`) -
fixed with `onValueChange={(value) => setTargetType(value ?? "all")}`. Every future
`Select`/`Combobox` bound to a plain string needs that `?? fallback`.

Verified: `bun run --filter @waypoint/web lint` exits 0 and `bun run --filter @waypoint/web
build` exits 0, the built bundle was published into `waypoint-web-1`, and the rewritten
pages were driven in the browser. Dashboard, Users and Models were rendered and read
directly; Webhooks, Audit log and Compare were checked in the DOM (no page-level padding,
no duplicated heading, no native `<select>`, and zero Cards on the Audit page against 64
entry rows).

## Round: the account page, notification history, About, key tabs, separate numbers

One request, ten parts: tabs in the create-API-key dialog, a real circular avatar, an Account
page (name, email, user id, 2FA, session log), billing removed, a history of every toast,
Support replaced by "About Waypoint" (version, author, repository, generated module list,
credits, the models used, commit count), model cards grouped by the owning company with
lobehub mono icons, every number in its own card, and the Compare picker on the shared
DataTable plus the library ScrollArea.

Removed: the Billing row in the profile menu (`nav-user.tsx`) was the only billing surface in
the web app. There is no Billing page, `/tokens/export` (the usage export) stays, so
`apps/api/src/routes/billing.ts` keeps its job and only that menu row went.

Notification history (`apps/web/src/lib/notify.ts`): every `toast.*` call in the app now goes
through this module, which records the message and then calls sonner, so the popup and the
trail cannot drift apart. All 22 files that imported sonner directly were repointed at it
(`grep 'from "sonner"'` now matches only `lib/notify.ts` and `components/ui/sonner.tsx`). It
is an external store, not React state, because a toast is often fired from a mutation
callback after the caller unmounted, and it persists to `waypoint-notifications`. An
identical level+message inside 3s folds into the newest row with a count instead of burying
the rest; `loading` is deliberately not recorded, because a spinner is a state and not an
event; opening the panel marks everything read. The bell (`notification-center.tsx`) lives in
the header and the profile menu's Notifications row opens the same panel, which is why the
panel's open flag lives in the same module.

Avatar: `user-avatar.tsx` replaced the placeholder `CN` inside a `rounded-lg` container with a
single circle whose initials come from the name (email local part as fallback) over a hue
derived from the same seed, so two accounts never look alike by accident. The sidebar brand
row and the profile menu share it.

Account: the API half is `apps/api/src/routes/account.ts` (mounted at `/account`) with
`services/totp.ts` (HMAC-SHA1 TOTP, 30s step, one-step window, timing-safe compare, backup
codes) and `services/sessions.ts` (a row per login, touched at most every 5 minutes, swept
every 6h and pruned to the newest 50 with `auth.sessionRetention`, default 90d). `login`
takes an optional `code`, answers 401 `TWO_FACTOR_REQUIRED` or `TWO_FACTOR_MISCONFIGURED`,
consumes a backup code when the answer is not six digits, and `refresh` re-checks the session
row so a revoked session cannot mint a new access token. The web half is
`apps/web/src/pages/Account.tsx` in four sections; the profile form is seeded once per account
so a background refetch cannot overwrite half-typed edits, and `EMAIL_TAKEN` is shown under
the email field rather than as a toast. The session list keeps revoked rows, because the
record of a revoked session is the point of the list. Design call worth keeping: when
`currentIsTracked` is false the bulk "Revoke other sessions" action is hidden, since the API
excludes only the caller's own id and there is none - the action would revoke every row
rather than "the others", so per-row revoke stays and the note says why. Revoking the row you
are using signs you out (`clearAuth()` + `/login`) instead of leaving a zombie tab whose every
request 401s.

About Waypoint: `apps/web/vite.config.ts` gained a `waypoint:about-manifest` plugin that
collects version, author, repository and the commit count/sha from git, walks the root plus
`apps/*` and `packages/*` manifests for the module list, and exposes the result as the
`__WAYPOINT_ABOUT__` define (typed by `about-manifest.d.ts`, so a fresh clone typechecks with
no generated file). The module list is generated, never hardcoded. Icons come from
`@lobehub/icons` (5.22.0); the models are grouped by owning company, and only Muse has no
icon in the package, so those two rows use a neutral sparkle.

API-key tabs: the dialog was `grid-rows-[auto_minmax(0,1fr)_auto]` with a single in-flow
child, so `max-h-[85vh] overflow-hidden` clipped the footer instead of scrolling it. It is
now a flex column clamped by the max-height, with the scroller as `flex-1 min-h-0` and the
footer as a sibling outside it. The four tabs are semantic, three fields each: basics,
access, limits, advanced. The payload and the permission gating are untouched.

Numbers: `apps/web/src/components/stat-strip.tsx` renders each `Stat` as its own card
(`rounded-xl border bg-card`) in a `grid-cols-2 sm:grid-cols-{2,3,4}` with `gap-4`, replacing
the shared-frame strip whose 1px `gap-px` dividers put one border between two numbers.
Dashboard, prompt cache and webhooks all use it (the webhook hints moved from `title`
tooltips to visible text).

Compare: the hand-rolled `<button>` picker became the shared `DataTable` (sortable model and
price columns, provider badge, a checkbox column). It must NOT be wrapped in another
`ScrollArea`: every base-ui scroll-area viewport carries an inline `overflow: scroll`, so an
outer viewport would capture the table's sticky header and never scroll itself. The shared
table already renders the library ScrollArea around its own sticky header, which is where
"use the scrollarea from the library" is satisfied.

Verified: `bun run lint` exits 0 in all six workspaces, `bun test apps/api/tests` is 66 pass /
0 fail, and `bun run --filter @waypoint/web build` exits 0. The api image was rebuilt and the
container recreated, so the entrypoint's `prisma db push` created the `sessions` table and
the 2FA columns. Live API: `GET /account` and `GET /account/sessions` answered 200 and a full
2FA round trip ran against the running API (enable returned ten `xxxxx-xxxxx` backup codes, a
wrong code returned 400 `CODE_INVALID`, disable returned `{enabled:false}`, and the account
was left exactly as it started). Browser: the Account page rendered all four sections and
three seeded session rows, revoking one showed the confirm dialog and fired the "Session
revoked" toast, the bell then carried one unread item and cleared on open, the About dialog
showed 1.0.0 / 49 commits / 5d0057c / the company-grouped model cards, the key dialog opened
on Basics with its footer inside a 519px viewport and every tab's three fields present,
Compare showed a real table with 10 rows, and Dashboard, prompt cache and webhooks each
rendered separate number cards (`document.querySelectorAll(".gap-px").length === 0`). The
three rows seeded in the live `sessions` table for that pass were deleted afterwards.

## Round: every list shows its rows, the last native selects, budgets on Settings, a composer that fits

Four things, one theme: a control or a list that only works at one width or one size is a bug.

**Compare showed ten of 91 models.** `DataTable` registers the pagination feature on every table
(`appFeatures`), whose default page size is ten, so a caller that omits `pagination` still gets ten
rows sliced out of the data while no pager is drawn to reach the rest. Compare's picker omitted it
and so displayed ten of the 91 models `/v1/models` returns. It now passes `pagination` and
`initialPageSize={25}` like every other table, and the misleading comment at
`apps/web/src/components/data-table.tsx` (which claimed the state was tied to the flag, so "no
pager, no slicing") now records the real behaviour. The proper fix is to register
`rowPaginationFeature` conditionally; noted in the same comment as follow-up, since passing the
props makes every current page correct.

**Budgets moved to Settings.** A cap is a setting even though it limits requests, so
`BudgetsSection` lost its own `<h3>` and its import left `apps/web/src/pages/Dashboard.tsx`; the
Settings page appends a pinned last tab, `Budgets`, hosting it (the tab list comes from the
server's setting groups, and a cap is a row in a budget table rather than a key/value setting, so
it is pinned rather than derived). The editor keeps working through `label[for]` because the `id`
sits on the Select root, which Base UI forwards to the trigger.

**No native `<select>` remains.** The last six were the three in the budget editor (period, action
and request window) and the six in Users and the tenants card; all now use the shadcn Select, with
`items` on the root so the closed trigger can print its label and `onValueChange={(v) => set(v ??
fallback)}` because Base UI hands back `string | null`. `SelectValue` needs that `items` map: a
`value=""` option has no label to show and must become a `placeholder` instead. What is left
native is one `type="datetime-local"` input (no date-picker dependency exists) and the `<option>`
elements inside an alias target's `<datalist>` - a suggestion list, not a select.

**The chat composer at a narrow column.** Every child of the composer's `InputGroupAddon` was a
fixed width or `shrink-0`, so a narrow chat column made the right-aligned row wider than its
group and the overflow came out on the LEFT: that is the clipped "Tools" in the report. The form
is now its own query container (`@container/composer`, because the same window gives a ~440px or
~680px column depending on the history panel), the control row is `flex-wrap`, the two pickers
hold `flex-1` with a `min-w-28` floor so they truncate to a readable width before the row wraps,
attach and Send stay in one `shrink-0` group so Send is never squeezed, and the secondary labels
(counter, "Tools", "Search", "Send") drop by container width. The commands "+" moved inside the
frame's own right padding, under Send. The history panel and the conversation-settings grid got
the same container treatment.

Verified: `bun run --filter @waypoint/web lint` exits 0 and `bun run --filter @waypoint/web build`
exits 0, the bundle was published into `waypoint-web-1` by copy (rebuilding the web image on this
machine OOM-kills the running stack, so that route stays off), and every fix was checked in the
browser: Compare renders 25 rows with a "Page 1 of 4" pager and a "Rows per page" control, the
Settings Budgets tab shows the section with `nativeSelects: 0` and three real listboxes,
`/users` reports `nativeSelects: 0` against five base-ui comboboxes, and at an 820px window the
composer wraps to a second row with nothing clipped, the Tools chip and both pickers fully inside
the frame and the "+" trigger inside the composer's right edge.

## Round: a Quota card that fits, a Refresh button that carries its own spinner, and a QR in the 2FA setup

**The refresh spinner moved inside the button.** `apps/web/src/pages/Quota.tsx` rendered a
separate `<RefreshCw className="size-4 animate-spin" />` beside the Refresh button, so the page
grew and shifted every time it refetched. The button's own icon now spins
(`className={`size-3.5 ${isFetching ? "animate-spin" : ""}`}`), so the control keeps its size and
the motion is attached to the thing being clicked.

**Why the provider quota cards were cut off on the right.** Not clipping: overflow. At a 1280px
window the cards had room, so nothing showed; at 1024 (`@container/main` clientWidth 728) they
were 332px wide with `scrollWidth` 351 and 388, and at 640 they were 296px against the same 351
and 388. The two offending rows were the card header (`div.flex.items-center.gap-3`, where the
account title ran to 375px inside a 332px box) and `div.ms-auto.flex.shrink-0.items-center.gap-2`
holding the Live badge and the copy button (width = excerpt + 4 + 36 + 12 + 77). Computed
`overflow` was `visible` everywhere, so the `shrink-0` controls simply drew past the card edge
instead of being clipped by it. `CardHeader` is now `gap-3` around a
`flex min-w-0 items-start gap-3` row (tile, a `min-w-0 flex-1` title block that can truncate, and
a `shrink-0` status Badge) plus, only when `status === "ok"`, a second `justify-end` row for an
outline `size="xs"` "Copy quota snapshot" button. The `plan` string is short on purpose:
`apps/api/src/services/quota.ts:388` builds `ChatGPT ${planType}` from an inferred tier because
the provider gateway never sends a marketing plan name, so the fix is layout, not a longer label.

**Colors instead of pure monochrome.** New `apps/web/src/components/provider-icon.tsx` derives a
stable hue from the provider slug (`(hash * 31 + charCodeAt) % 360`, then `(hash * 47) % 360`) and
uses it twice: `ProviderIcon` for the logo (still inverted in dark mode, with an initials fallback
on `oklch(0.42 0.07 ${hue})`), and `ProviderTile` for the card's leading square, which sits on
`color-mix(in oklab, oklch(0.48 0.09 ${hue}) 22%, transparent)` so provider cards are
distinguishable at a glance without breaking the monochrome theme.

**A QR code for the 2FA setup.** The setup step printed the setup key and the `otpauth://` link as
text and left scanning to the user. The encoder already existed but was broken in five ways, all
found by decoding its own output with jsQR rather than trusting it: version 1 was given an
alignment pattern; the second copy of the 15-bit format word was walked in the wrong bit order;
data and error codewords were interleaved in one pass instead of all-data-then-all-error; versions
7 and up never wrote their 18-bit version information at all; and the 30 format-strip positions
were only marked reserved by `drawFormat`, so a caller that pinned a mask (the test harness) let
the data stream run straight through them and every later module sat one bit late. Fixed, plus the
dead `candidate`/`scratch` suppressions in the mask-selection loop replaced with a real
place-score-restore. The rendered code is a real symbol: a sweep of every payload length from 1 to
213 bytes (the version-10 level-M ceiling) decodes, and all eight masks decode at versions 4 to 10.
`apps/web/src/pages/Account.tsx` now renders `<QrCode value={setupData.otpauthUrl} size={160} />`
beside the setup key and the link, inside a `flex flex-wrap items-start gap-4` row.

Verified: `bun run lint` exits 0 for all six workspaces, `bun test apps/api/tests` and
`bun test apps/web/tests` (including the new `apps/web/tests/qr-code.test.ts`, which decodes the
encoder's output with jsQR) exit 0, and `bun run --filter @waypoint/web build` exits 0. The bundle
was published into `waypoint-web-1` by copy as usual. In the browser the setup card renders a
45x45 `viewBox` SVG as a single `<path>` of 447 runs and no per-module rects; rebuilding the module
grid from that path and decoding it returned the exact `otpauth://totp/Waypoint%3Auser%40example.com`
link the card prints, the card reported `scrollWidth === clientWidth` at both 640px and 520px
windows, and the live database row the test used was restored to its prior state.

## Round: /console and /chat are two shells, one sidebar each

Chat stopped being a console page and became a top-level route. The routing is now
two sibling branches: `/console/*` renders `ConsoleLayout` (the app nav sidebar),
and `/chat` renders `Layout` (the conversation sidebar). Everything that used to
live at a bare path still resolves: `/providers`, `/compare`, `/models`, `/quota`,
`/mcp`, `/users`, `/webhooks`, `/audit`, `/settings`, `/settings/keys` and
`/account` each redirect into `/console/...` with `replace`, and bare `/` and any
unknown path land on `/console`. That last one matters beyond bookmarks: `Login`,
`Setup` and `PostLoginRedirect` all call `navigate("/")`, and `/` is now a redirect
rather than a route, so every post-login path still lands on the dashboard.

The reason the split needed more than a `<Route>` move is that the two shells do
not just swap a page: the SIDEBAR changes kind. The console's sidebar is
navigation; chat's is the conversation list (search, folders, pins, recents) that
used to be a `ResizablePanelGroup` inside the page. So `AppSidebar` lost its Chat
row - a nav link into another shell would swap the sidebar out from under the
reader - and a new `chat-sidebar.tsx` renders `ChatHistory` inside a `Sidebar`
with a logo link back to `/console`. That row and the "Chat" row under it were both
dropped later: with the history directly beneath it, two rows above the list that
only say "Waypoint" and "Chat" were dead weight above the thing you came for.

The page and the sidebar had to talk without a shared parent, because one comes
from the layout and the other from the router. `lib/conversation-selection.ts` is
that seam: a module-level external store read through `useSyncExternalStore`,
exposing `{ activeId, revision, open }`. Two details are load-bearing. The
snapshot is REPLACED on every write, never mutated, because `useSyncExternalStore`
compares by identity and would never re-render. And it carries a `revision`
counter, because "New conversation" and "nothing selected yet" are both
`id: null` - without the counter the second New click would be indistinguishable
from the state it is already in, and the page's effect deliberately skips its
first run so a reload does not wipe the conversation restored from localStorage.

`QuickChat` lost the resizable panel group, its two persistence callbacks and the
`ChatHistory` render, and the `/history` slash command now drives the real
sidebar through `useSidebar().toggleSidebar()`.

Verified in the browser on the published bundle: `/chat` renders the Chat shell
with `nav a` count 0 and the conversation search present; `/console` renders the
Dashboard with its twelve nav links and no Chat row; `/providers` and `/` both
land on `/console` with `replace`. Selecting a recents row in the sidebar loaded
that transcript into the page and wrote its id to localStorage; the sidebar's
"New" button cleared the draft, nulled the id and returned the page to its empty
state; the header trigger collapsed and re-expanded the sidebar and wrote
`sidebar_state=false`. At 390px the sidebar resolves into a fixed sheet with the
search intact and `bodyScrollWidth === 390`.

## Round: one typeface in the transcript, citations that resolve, and a chat sidebar that reads as designed

Four items from one report, all in the chat surface.

**One typeface.** `apps/web/src/pages/QuickChat.tsx` set the thought body in the UI
font and every tool-call label and payload in `font-mono`, so one turn read as two
documents. The `Tool Call <dot> name` label lost `font-mono`, and the two payload
`<pre>` elements kept their element (they hold JSON and raw tool output, which must
not reflow) but gained `font-sans`: Tailwind's preflight sets `code, kbd, samp, pre`
to the mono family, so dropping the class alone was not enough. `ThoughtMarker` and
`ToolCallMarker` both render through `Collapsible`, with a `button type="button"`
trigger carrying `aria-expanded` and the body behind `hidden={!open}`, so every
marker is closed when a transcript loads.

**Citations.** Assistant prose arrives as `[1][2][3][4]` with no link definitions;
the URLs live in the same message's `segments` JSON, on its `web_search` tool
results, whose payload is a numbered source list. The transcript parses that list
once per turn, builds an `index -> candidates` map (a turn can call `web_search`
more than once and each result numbers from `[1]`, so one number can name several
URLs) and replaces each bare token with a chip. Hovering a chip opens a preview
card with the source's monogram, host, title, path, any other URL that shares its
number, and `Copy link` / `Open`. The trailing "Cite the sources you use as [1],
[2]..." instruction line is not a source and is skipped.

**The chat sidebar.** `apps/web/src/components/chat-history.tsx` grew one
treatment per concern: `SECTION_HEADER_CLASS` (sticky, 28px, `bg-sidebar/95` with a
backdrop blur, and `bg-sidebar` rather than `bg-background` because these headers
sit ON the sidebar surface), `SECTION_LABEL_CLASS`, `META_CLASS` (one class for a
header's count and a row's date, so the two end at the same x) and
`MENU_BUTTON_CLASS`. Folders, Pinned, "Recents" and the date buckets all render
through one `SectionHeader`; a nested header stacks at `top-7 z-10` under the
`top-0 z-20` section header so two sticky headers never paint over each other; the
rows are `h-8` with `rounded-md px-2` and the open conversation filled; the toolbar
is a "New chat" button whose label hides below `14rem` of sidebar width plus a
quiet "New folder" icon button; and the list kept one scroller with the sticky
headers rather than a scroller per section.

**Back to Console.** `apps/web/src/components/chat-sidebar.tsx` renders
`NavSecondary` inside `<SidebarContent className="mt-auto">` with one item, `Back to
Console` (`ArrowLeftIcon`, `/console`), above `<SidebarFooter><NavUser/></SidebarFooter>`,
reusing the console sidebar's own idiom (the `navSecondary` slot in
`apps/web/src/components/app-sidebar.tsx`).

Verified on the published bundle at `/chat`, opened on the live Linus Tech Tips
answer: all four marker rows report `aria-expanded=false` on load; the four marker
labels and both expanded tool payloads compute to `Inter Variable` at 12px; the
answer renders nine chips, all carrying real hrefs, with the literal `[n]` count in
prose at 0 and the remaining ten inside the raw tool payload where they are the
search-result text; the hover card opened at 320x173 with `Copy link` and `Open`
and listed a rival `reddit.com` URL under "ALSO NUMBERED 1 IN THIS TURN"; the chat
sidebar carries exactly one navigable link, `Back to Console`, whose bottom edge
sits at 892px in a 900px viewport. No horizontal overflow at 1280 (the history
root, its scroller and `body` all report 0), at 900 (sidebar 288px, all 0) or at
640 (the sidebar resolves to the sheet, `bodyScrollWidth === 640`).

## Round: the sidebar's foot crosses shells, and API Keys moves into the profile menu

The console sidebar's secondary group sat on the shell boundary. `navSecondary` in
`apps/web/src/components/app-sidebar.tsx` is now `Chat` (to `/chat`) above `About
Waypoint`, and the `API Keys` row is gone: the account's own credentials belong in
the account's menu, so the item moved into `NavUser` beside Account, still gated on
`keys.view` (hidden rather than disabled when the permission is absent) and still
routing to `/console/settings/keys`. `NavUser` reads `useMe()` for that check, the
same source the sidebar uses.

`NavSecondary` also swapped its raw `<a href>` for a react-router `Link`, like the
main nav: the group now crosses shells, and an anchor would have reloaded the whole
app on the way to `/chat`.

Verified on the published bundle: at `/console` the sidebar's tail is `Settings`,
then `Chat` (`href="/chat"`), then the `About Waypoint` dialog button, with no API
Keys row; the profile menu reads `Account`, `API Keys`, `Notifications`, `Log out`
in both shells; clicking Chat with `window.__wpMarker` set beforehand left the
marker alive, so the shell switch is client-side, landing on `Chat - Waypoint` with
its own single `Back to Console` link intact; and clicking API Keys from the chat
shell landed on `/console/settings/keys` with the title `API Keys - Waypoint` and
an `API Keys` heading.


## Round: citation chips you can actually aim at

The citation chips were invisible and their hover was a no-op. A reply bubble is
painted `--muted`, and in the dark theme `--muted`, `--accent` and `--secondary` all
resolve to `oklch(0.269 0 0)`, so the chip's `bg-muted` fill disappeared into the
bubble and `hover:bg-accent` painted that same colour again. Only the digits were
left, and a run like `[1][2][3][4]` read as one string of numbers rather than four
separate targets.

The chip is now a rounded square in a gray LIGHTER than its surface.
`CITATION_CHIP_CLASS` in `apps/web/src/components/link-preview.tsx` is
`inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-sm
bg-foreground/10 px-1 text-[11px] font-medium tabular-nums text-muted-foreground`,
with `mx-[3px]`, `align-super` and `hover:bg-foreground/20` applied at the markdown
call site in `apps/web/src/components/markdown.tsx`. A 10px radius on an 18px box
would have read as a pill, so `rounded-sm` (6px) keeps it a square; the 3px side
margins put 6px between neighbours, which is what makes one chip distinguishable
from the next. The hover card's own badge uses the same constant, so a number looks
the same inline and inside the preview.

Measured on the published bundle: each chip is 18x18 at `border-radius: 6px`,
resting `oklab(0.985 0 0 / 0.1)` and `oklab(0.985 0 0 / 0.2)` while hovered, with 9
chips in the transcript and 6px between neighbours; the card's badge is 18x18 at the
same radius and background. A run of chips still wraps at the end of a line, which is
unchanged from before: the chips are inline text, not a block.





## Round: a human check above the login button, self-hosted

The login form had no gate at all, so `POST /auth/login` would spend a bcrypt
cost-12 comparison for any caller who could reach the port. Cap (trycap.dev) is a
proof-of-work check rather than an image puzzle, and it is self-hosted here: the
`cap` compose service plus its own `cap-redis`, no third party and no per-check cost.

The pieces, in the order a request meets them:

- `apps/web/src/components/captcha.tsx` wraps the `cap-widget` custom element. The
  import is dynamic and guarded by `customElements.get`, because `cap.min.js` touches
  `window`/`navigator`/`customElements` at module scope and registers the element as a
  side effect of loading.
- `apps/api/src/services/captcha.ts` is the only thing that talks to Cap, and only to
  ask one question: is this a token Cap minted and has not spent?
- `GET /auth/captcha` (public) tells the page whether to render the widget and with
  which site key. The SECRET is never returned, and no code path can return it.
- `POST /login` verifies the token BEFORE comparing the password, which is the point:
  an unverified caller cannot buy CPU.

**The site key is part of the widget's endpoint path, and getting that wrong is a 500
that reads as an outage.** Cap mounts its challenge at `/<siteKey>/challenge`, and the
widget appends `challenge` to whatever prefix it is given. `/cap/` alone therefore asks
Cap for `POST /challenge`, which does not exist; the widget reported
`challenge_parse_error` and the browser saw `500 Internal Server Error`. The endpoint is
now `/cap/<siteKey>/`, built from the key rather than restated, so the two cannot drift.

**A 200 that this client cannot read is an outage, not a refusal.** Cap answers 200 only
to mean yes, and every refusal carries a 4xx (400 malformed, 403 expired, 404 unknown or
already spent). So `interpretSiteverify` maps 4xx to `invalid` and everything else -
including a 200 without `success: true` - to `unavailable`. Calling that `invalid` would
tell the user to solve the widget again, which is the one action guaranteed to keep
failing, and would hide an infrastructure fault behind a message about their browser.
A `bun test` case pins each of those mappings.

**Failing closed is the documented tradeoff.** While Cap is unreachable, `POST /login`
answers 503 `CAPTCHA_UNAVAILABLE` and nobody can sign in, including the operator who
would fix it. Recovery does not need this API: `docker compose restart cap`, or unset
`CAP_SITE_KEY`/`CAP_SECRET_KEY` and restart the api, which turns the check off. Both keys
must be set for the check to be on at all, so a half-configured captcha is not a locked
door.

**A rejected login was being retried, and the captcha is what exposed it.** With a wrong
password the toast said "That verification did not pass" instead of "Invalid
credentials", and the network log showed why: the 401 interceptor renewed the session
(there was none) and replayed the POST, and the replay carried the same Cap token the
first attempt had already spent. The retry was always wrong - a 401 from a credential
check means "these credentials are bad", never "this session aged out" - so
`isCredentialCheck()` in `apps/web/src/lib/api.ts` now excludes `/auth/login` and
`/auth/register` from renewal. `apps/web/tests/login-retry.test.ts` pins the classifier,
including the narrowness that matters: `/admin/login-attempts` must not match.

**The widget fetches its WASM at runtime, and the default is a public CDN.** On a login
page that would mean a third party sees every sign-in attempt and that the form stops
working wherever jsdelivr is blocked. So `ENABLE_ASSETS_SERVER=true` with pinned
`WIDGET_VERSION`/`WASM_VERSION`, nginx proxies `/cap/`, and `window.CAP_CUSTOM_WASM_URL` /
`CAP_CUSTOM_HASHWX_URL` are set BEFORE the dynamic import (the module prefetches at module
scope, so after is too late).

**`location ^~ /cap/` needs the `^~`.** A regex location outranks a plain prefix, so
`/cap/assets/widget.js` matched the static-asset block at the bottom of `nginx.conf`, found
nothing on disk, and answered 404 without ever reaching Cap. It was invisible while only
the two WASM files were fetched, because neither matches that regex - which is not a
property to rely on. Verified after the fix: `widget.js` 50634, `cap_wasm.js` 3726,
`floating.js` 1869, `hashwx.wasm` 12541, `cap_wasm_bg.wasm` 22608, all 200 with the right
content type.

The descriptive line under the widget ("A one-time check that costs your browser a
moment of work") was removed: the widget already says "Verify you are human" in its own
label, so the sentence restated the control and pushed the button further from the thing
it submits. Nothing replaced it, and the `FieldDescription` import went with it.

**The widget is themed, not left as a white box.** It ships
`--cap-background:#fdfdfd` with no `prefers-color-scheme`, so the wrapper passes
`[--cap-background:var(--card)]`, `[--cap-border-color:var(--border)]`,
`[--cap-color:var(--foreground)]`, `[--cap-checkbox-background:var(--muted)]` and
`[--cap-font:var(--font-sans)]`. Measured in the built app: background
`oklch(0.205 0 0)`, border `oklch(1 0 0 / 0.1)`, colour `oklch(0.985 0 0)`, 14px radius,
Inter - the same tokens as every input on the page.

**The widget spans the field column, and the width is a percentage rather than a
breakpoint pair.** The form is `max-w-sm` inside the page's `p-6`/`md:p-10`, so its own
width already carries every breakpoint; restating them in the widget would be a second
copy of a number that already changes with the viewport. Two properties are needed and
only one is obvious: the host needs `flex w-full` because the widget's own
`:host{display:inline-block}` shrink-wraps it, and `--cap-widget-width` has to be
overridden to `100%` because the inner box is `width: var(--cap-widget-width, 260px)` -
a full-width host around a 260px box is a widget that is wide but looks centred and
narrow. `flex` rather than `block` because an `inline-block` child of a block box sits on
a text baseline and leaves the descender space below it: measured as a 64px host around a
58px box, i.e. 6px of dead area that read as an uneven gap before the button.

Measured on the built stack (`localhost:3000`, real Cap, real Postgres):

| Check | Result |
|---|---|
| widget width tracks the inputs | email/password/widget/button all 384px at 1440, all 342px at 390, all 272px at 320 |
| host box equals the widget box | 58px tall at every width (no baseline dead space) |
| gap before the button | 20px, the same `FieldGroup` gap as every other field |
| widget position | directly above the Login button, as asked |
| DOM order | `email`, `password`, `cap-widget`, `submit` |
| solve time | ~8.7s for `hashwx` at the default difficulty |
| hidden field | `input[name=cap-token]` populated by the widget itself |
| no token | `400 CAPTCHA_REQUIRED`, and the form says so before sending |
| spent token, second use | `400 CAPTCHA_FAILED` |
| wrong password, solved | `401`, toast `Invalid credentials`, ONE login request, widget reset to "Verify you are human" |
| correct password, solved | `/console` in 303ms |
| Cap stopped | `503 CAPTCHA_UNAVAILABLE`; widget reports `challenge_parse_error` under itself |
| token reset after failure | `token === null`, label back to "Verify you are human", hidden field emptied |
| click anywhere in the box | solving starts from the far right of a 384px box, not only the old 260px centre |
| keyboard | the trigger is `tabindex=0`, `role=button`, `aria-label="Click to verify you're a human"` |

The reset is not cosmetic: a Cap token is deleted by `getdel` on first verification, so
resubmitting one is answered "Token not found". The form therefore clears the widget in
`onSettled` after every attempt that reached the API, and the user solves again - which is
the honest flow, because the retry genuinely needs a fresh token.

## Round: the two legal links open a real document, in a dialog or a drawer

The login page ended with the block's line `By clicking continue, you agree to our Terms of
Service and Privacy Policy.`, and both links were `href="#"`. That is the worst of the three
possible states: the copy asserts an agreement, and pressing the thing it names does
nothing. There were no `/terms` or `/privacy` routes, and the words appeared exactly once in
the whole repo - in that sentence.

**One component, two shells.** `components/ui/responsive-dialog.tsx` picks `Dialog` or
`Drawer` from `useIsMobile()` (the existing `matchMedia` hook, `max-width: 767px`) and
exposes the same part names either way. The alternative - one styled `Panel` covering both -
was rejected because it would have to drop the drawer's swipe handle, its snap points and
its backdrop-dismiss gesture, which is most of the reason to render a drawer at all. The
switch is per part, not per style.

**The body is the only scroll container, and it needs `min-h-0` in both shells.** A dialog
is a grid, so its middle row has to be declared `minmax(0, 1fr)` to be allowed to shrink
below its content; a drawer's content is already `flex flex-col` with `min-h-0`. A flex
child defaults to `min-height: auto` and refuses to shrink below its content, so without it
the document grows past the viewport and pushes the footer off the bottom instead of the
text scrolling. Measured on the built stack: dialog body `scrollHeight 1155` against
`clientHeight 608`, drawer body scrolls to 400 with `window.scrollY` still 0 and the footer
still inside the viewport.

**The content prop surface is narrowed on purpose.** `DialogPrimitive.Popup.Props` and
`DrawerPrimitive.Popup.Props` are different types, so a `...props` pass-through would have
to pick one and lie about the other, or silently drop props on one branch. A component
whose entire job is to be the same thing in two shells cannot do either, so it takes
`className` and `children` only.

**The documents are written from this codebase, not from a template.** A privacy notice
that describes a different product is worse than none: it tells the reader something false
about where their prompts go. Every claim is backed by a table or a route here - the
`requests` columns, `Request.gatewayKeyPrefix`, `User.twoFactorSecret` being returned by
exactly one endpoint, `Conversation.folderId` being `onDelete: SetNull`, the Cap widget
being served from this origin with `CAP_CUSTOM_WASM_URL` rather than a CDN, and the OIDC
ticket exchange. The parts that are configuration-dependent say so instead of guessing.

**The links are buttons, not anchors.** `href="#"` would navigate and put a `#` in the URL
for a document that opens in place; a `<button type="button">` cannot submit the surrounding
form (the footer sits outside it, but the type is what guarantees that if it ever moves) and
is reachable by keyboard as itself. Verified: focus lands on the button, Enter opens the
document, `location.pathname` stays `/login`.

Measured on the built stack (`localhost:3000`):

| Check | Result |
|---|---|
| 1440 wide, Terms | `Dialog`, 512x765 centred, title `Terms of Service`, 5 sections, body scrolls |
| 1440 wide, Privacy | `Dialog`, title `Privacy Policy`, 5 sections |
| 768 wide | `Dialog` |
| 767 wide | `Drawer`, full width, 804px tall (`calc(100dvh-6rem)`), swipe handle present |
| 390x844 | `Drawer`, top 96, 748 tall, body scrolls, footer visible |
| heading alignment | dialog: heading and title both at x=480; drawer: both at x=16 |
| close | footer `Close` and the dialog's own corner `X` both unmount it |
| Escape | closes; `body.overflow` returns to `visible` |
| after close | no `[data-slot=dialog-content]` / `[data-slot=drawer-popup]` left mounted |
| em dashes in the built bundle | only KaTeX's `\textemdash` mapping table, not UI copy |

**The subtitles are gone, and the vertical padding moved into the body.** Both documents
carried a one-line description under the title ("How this gateway may be used, and what it
does and does not promise" / "What is recorded when you sign in and when you make a
request"). The title already says which document this is, and the first section heading
already says what it covers, so the line only pushed the content down. With it removed the
gap between the title and the first heading would have collapsed to the header's own
`gap-2`, so the body took the space instead: `py-6` on the scroll container, which is the
element that actually owns that gap in both shells (`DrawerHeader` ends at `pb-0`, so the
drawer had no other source of it).

Measured after the change: dialog title bottom to first heading 40px (24px body padding plus
the dialog's own 16px), last paragraph to footer 40px; drawer 24px and 24px, which is its
only vertical space. The body still scrolls in both, and the footer stays inside the
viewport at 390x844 with `window.scrollY` at 0.

**The padding was on the wrong element.** `py-6` sat on the scroller itself, and padding on a
scroll container is CONTENT: it scrolls away. Measured before the fix - the first heading
started 40px below the title at rest, but after one scroll to the bottom it sat at `-420`
relative to the scroller's own top, i.e. flush under the title, and the last paragraph's gap
to the footer was `-519` at rest (it was simply past the fold). The paragraphs had space
around them only while the document was not being read.

The structure is now two elements:

```
<div className="flex min-h-0 flex-1 flex-col px-4 py-6 md:px-0">   <- the component part
  <div className="min-h-0 flex-1 overflow-y-auto">                 <- the scroll viewport
    <LegalBody />
  </div>
</div>
```

The outer one is the flex item that occupies the middle row of the dialog grid (or the
middle of the drawer's column), and it carries the padding. That makes the padding
structural: the scroller's viewport is inset by it, so the text cannot reach either edge at
any scroll position. `min-h-0 flex-1` moved to both, because the outer box now has to
shrink to the row before the inner one can be bounded by it.

Measured after the fix, both shells: group `padding-top/bottom 24px`, scroller `0px`,
`overflow-y: auto`. At the top the first heading's top equals the scroller's top (`140`
dialog, `173` drawer), and at the bottom the last paragraph's bottom equals the scroller's
bottom (`728` dialog, `772` drawer) with a constant 40px / 24px to the footer - the same
numbers in both positions, which is the point.

## Round: the legal text and the login footer become instance content

The terms, the privacy policy and the "By clicking continue" sentence were constants in
`legal-dialog.tsx` and `login-form.tsx`. They are now rows in `system_settings`, edited from
a Legal tab on the settings page, with the shipped text kept as a template.

**Why a text format instead of HTML or a JSON tree.** What is stored is plain text with
`##` headings:

```
## What this service is

Waypoint is a self-hosted gateway ...

It does not train models ...
```

A line starting with `##` opens a section, a blank line ends a paragraph, and consecutive
lines are JOINED into one paragraph. That last rule is not cosmetic: a policy pasted from a
document arrives hard-wrapped at 80 columns, and honouring those breaks would put a line
break in the middle of a sentence on a phone. HTML would need sanitising and a preview to
edit; a JSON tree of headings and paragraphs is not editable in a textarea at all. Plain
text is validatable here (`parseSections`, `validateDocument`) and is what the operator
already has.

**The raw body is stored, the sections are parsed on read.** A later fix to the parser
therefore reaches text that was written before it, and the editor hands back exactly what was
typed rather than a re-serialisation that might not round-trip.

**Two markers, both required.** The footer keeps `{terms}` and `{privacy}` where the links
belong, so the sentence can be rewritten, reordered or translated while both documents stay
clickable. Validation insists on both: a footer naming only one leaves the other document
with no way to be opened from the login page, which means the operator has written a policy
nobody can read. Each link's label is that document's own title, so renaming a document
renames the link with no second edit.

**Three separate rows, three separate saves.** `legal.terms`, `legal.privacy` and
`legal.footer` are independent, and each card saves on its own. One form for all three would
have to decide what to do when the terms are valid and the footer is not, and the honest
answer (save neither) makes a working document un-editable because an unrelated one is
momentarily wrong. Reset deletes the row, which is what makes the document fall back to the
template; the admin view returns the template alongside the stored text so the page can offer
"insert template" without holding a copy of the prose.

**`GET /legal` is a separate mount, not a path under `/settings`.** It has to be readable by
someone who is not signed in, and mounting it inside a router that applies `authMiddleware`
would have made it 401 for exactly the audience it exists for. The admin half is
`/settings/legal`, mounted before `/settings` so the specific prefix wins.

Measured on the built stack:

| Check | Result |
|---|---|
| `GET /api/legal` | 200, 5 + 5 sections, default footer |
| `GET /api/settings/legal` unauthenticated | 401 |
| PUT a body with no heading | `400`, `fields.body = 'Start with a section heading, for example "## What this service is".'` |
| PUT a footer without `{privacy}` | `400`, `fields.text = "Include {privacy} where the link goes; without it that document cannot be opened from this page."` |
| PUT `/settings/legal/cookies` | 404, "There is no legal document called "cookies"." |
| PUT terms, then `GET /api/legal` | `source=stored`, 2 parsed sections, title `House Rules` |
| DELETE, then `GET /api/legal` | back to `source=default` and the template body (2328 chars) |
| Audit | `update legal.terms`, `update legal.footer`, `reset legal.terms`, `reset legal.footer` |
| Login footer, edited | "By continuing you accept the [Privacy Policy] and the [Instance Rules]." - markers reordered, labels taken from the titles |
| Settings tab | three cards, badges `customized` / `template` / `customized`, values preloaded |
| Footer validation in the UI | inline `Include {privacy} where the link goes; ...` next to the textarea |
| Drawer at 390x844 | fetched document renders, 5 headings, group padding 24px, scroller `overflow-y: auto` |

**Two defects found while verifying, both fixed.**

`Cache-Control: public, max-age=60` on `/legal` made a saved edit invisible: the operator
saved new text, reloaded the login page, and read the old sentence, because Chrome had the
previous response and no way to know it changed. It is now `no-store`; three primary-key
lookups are cheaper than a class of "my edit did not apply" bug, and the client dedupes the
request for the session with its own query cache.

`cap-redis` ran with `--save "" --appendonly no`, on the reasoning that everything Cap keeps
there is a challenge that expires in minutes. That was wrong: Cap also stores its SITE KEYS
in that database (`key:<siteKey>` and the `keys` set), and a site key is long-lived
configuration. Recreating the container wiped the key, and every sign-in began failing with
`POST /cap/<siteKey>/challenge` 404 and `{"error":"Invalid site key or secret"}` - a login
page that breaks on `docker compose up`. It now runs with `--appendonly yes --appendfsync
everysec` on a `cap_redis_data` volume; verified by restarting `cap-redis` and re-requesting
a challenge (200) with the key still in `keys`.

**The body padding is drawer-only, and the dialog was double-padded.** The structural
padding described above was applied to both shells through `px-4 py-6 md:px-0`, which was
wrong for the dialog: `DialogContent` already pads all four sides (`p-4`) and its footer
bleeds back out with `-mx-4 -mb-4`, so the group added a second 24px on top of the dialog's
own 16px and pushed the first heading further from the title than the grid asked for. The
drawer's content is flush to its edges (header `p-4 pb-0`, footer `p-4 pt-0`), so it is the
shell that has to supply the body padding itself.

`LegalBodyFrame` now branches on `useResponsiveDialog()` rather than a `md:` prefix, so the
padding follows the shell that ACTUALLY rendered instead of a second copy of the breakpoint:

```tsx
const { isMobile } = useResponsiveDialog()
<div className={cn("flex min-h-0 flex-1 flex-col", isMobile && "px-4 py-6")}>
  <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
</div>
```

`useResponsiveDialog` was exported from `ui/responsive-dialog.tsx` for this. `useIsMobile()`
would have answered the same today, but it would be a second copy of the rule: change the
shell's condition and the caller's padding silently stops matching the thing it pads for.

Measured on the built stack after the change:

| | dialog (1440) | drawer (390) |
|---|---|---|
| group padding | `0px / 0px / 0px` | `24px / 24px / 16px` |
| scroller padding | `0px` | `0px` |
| title bottom to first heading | 16px (the dialog's own `gap-4`) | 24px |
| heading left vs title left | 480 / 480 | 16 / 16 |
| last paragraph at max scroll | 752 = scroller bottom 752, 16px to footer | 772 = scroller bottom 772, 24px to footer |
| footer visible | yes | yes, `window.scrollY` 0 |

The drawer keeps the property the padding exists for: the numbers are identical at both
scroll extremes, so the text cannot reach either edge. `bun run test` → 149 pass / 0 fail.

## Round: the placeholder pair is GitHub and Google

The login block ships an Apple/Google pair of provider buttons that this instance cannot
honour, and pressing one says so. Apple was the wrong placeholder to keep: nothing in this
codebase can ever authenticate with it, while GitHub is the identity half of the provider
set the gateway already integrates (`github_copilot` mints its token from a GitHub one), so
the button now names a provider an operator could plausibly wire up.

The mark comes from `brand-marks.tsx` (`GithubMark`) rather than a new inline `<svg>`. That
component already draws it in `currentColor`, so it follows the button's text colour in both
themes, and a second copy of the path here would be the one that goes stale the next time
the icon is touched.

Measured on the built stack: label `Continue with GitHub`, mark 16x16 inheriting
`oklch(0.985 0 0)` (the same colour as the label), one `<path>`, both buttons 184x32 with a
16px gap at 1440 and stacked full-width (384px) at 390, and the refusal toast reads
"GitHub sign-in is not configured on this instance." The shipped bundle contains no
"Continue with Apple" and one "Continue with GitHub". `bun run test` → 149 pass / 0 fail.

## Round: the Bun version stopped drifting between CI and the container

The API image was built `FROM oven/bun:1`, a floating minor tag. It had silently moved to
**1.4.4** while `.bun-version` (and therefore CI, and the host) pinned **1.4.0** - so the
runtime that executed the code and the runtime that typechecked and tested it were two
different Bun versions, with no file saying so. That is the same failure shape as
`WIDGET_VERSION: latest` on Cap, which was pinned for the same reason: a rebuild at a
different time changes the runtime without a commit.

Both Dockerfiles now pin `oven/bun:1.4.4` and `.bun-version` says `1.4.4`, so one version
runs everywhere. The pin went UP rather than down deliberately: the running stack has been
verified on 1.4.4 (Prisma, Hono, streaming, Cap, the legal endpoints), and moving the
container to 1.4.0 would have invalidated that evidence for no functional gain. A comment in
`apps/api/Dockerfile` records that the image tag and `.bun-version` are the same decision
written twice and must move together.

`bun install --frozen-lockfile` succeeds under both versions, so the lockfile was not a
factor either way.

Verified: `docker compose build api` then `--force-recreate` (the container was still running
the previous image id, so a plain `up -d` had not picked the new one up - worth knowing:
compose compares the service config, and the image tag did not change). After the recreate
the container's image id matches `waypoint-api:latest`, `bun --version` inside is `1.4.4`,
the image label `org.opencontainers.image.version` is `1.4.4`, `/api/legal` answers 200 and
`/api/auth/captcha` still reports site key `22ef54e637`. `bun run test` → 149 pass / 0 fail.

The host still runs 1.4.0 (`bun --version` on the machine, not in a container); that is the
developer's own runtime, not the project's pin, and it is the one thing left to align if
local runs should match CI exactly.

## Round: every long-lived container now restarts itself

The stack had restart policies on the WRONG services. `cap`, `cap-redis`, `searxng`, `oauth`,
`worker` and `pgbouncer` were `unless-stopped`, while `postgres`, `redis`, `api` and `web` had
none at all - so a Docker daemon restart (host reboot, a Docker Desktop update) brought the
optional services back and left the database, the cache, the gateway and the UI down until
someone ran `docker compose up -d` by hand. That is exactly backwards.

All nine long-lived services are now `unless-stopped`. `migrate` stays `restart: "no"` on
purpose: it is a one-shot that applies the schema and exits, and a restart policy on it would
loop it. `web` also gained the healthcheck it never had (`wget --spider http://127.0.0.1/`),
so `docker compose ps` reports it and anything that ever needs to wait on it can.

`unless-stopped` rather than `always`, deliberately: it survives a crash, a reboot and a
daemon restart, but it does NOT resurrect a container that was stopped on purpose
(`docker compose stop`). `always` would fight you every time you meant to stop something.
One word changes it if that is what is wanted.

Verified by restarting the whole engine (`docker desktop restart`) with no compose command
afterwards: all nine containers came back on their own and reported healthy within about a
minute, `waypoint-migrate-1` stayed `Exited (0)` as it should, `/api/healthz` 200,
`/api/legal` 200, `/api/auth/captcha` still reporting site key `22ef54e637`, the login page
rendering with its footer and captcha widget, and `select count(*) from users` still 2.

**Two false negatives worth recording, because both look like the policy failing.**
`docker kill` does NOT test this: it marks the container as manually stopped, and
`unless-stopped` skips exactly those - the first run of this check reported "killed -> exited"
for api, web and redis on containers whose policy was correct. `docker exec <c> kill -9 1`
does not test it either: PID 1 in a namespace ignores signals raised inside that namespace,
so the container keeps running and nothing is restarted. The only honest test is restarting
the daemon, or killing the container process from the host.

What is still outside compose's control: Docker Desktop itself must be running. Its restart
policy applies once the daemon is up, so "start Docker Desktop at login" is the one setting
that decides whether a reboot brings the stack back at all.

## Round: the legal document scrolls on the shadcn ScrollArea

The terms and privacy body was a plain `overflow-y-auto` div, so it carried the browser's own
scrollbar and none of the app's scrolling behaviour. It is now the shadcn `ScrollArea`
(`@base-ui/react/scroll-area`), the same component the sidebar, the request drawer and the
gateway-keys pane already use: one overlay bar, hover-only, keyboard reachable.

**The frame had to become a grid, and that is the whole bug.** `ScrollArea`'s viewport is
`size-full`, i.e. `height: 100%`, and a percentage height only resolves against a DEFINITE one.
The frame was `flex flex-col` with the scroller as `flex-1`, and a flex item's flexed height is
not definite for its children: measured in the drawer shell, the viewport came out at the
content's **1147px** while the row was **599px**, so the drawer's own `overflow-hidden` clipped
the document and there was nothing to scroll. A `1fr` grid track IS definite, so the frame is
`grid grid-rows-[minmax(0,1fr)]` and the viewport resolves in both shells. Two other fixes were
tried and both failed the same way: `height: 100%` on the root (resolved to the content's
1147px) and an absolutely positioned viewport (the frame collapsed to its padding, 48px).

Measured on the built stack (`localhost:3000`):

| Check | Result |
|---|---|
| drawer 500x844, Terms | viewport `clientHeight 599` / `scrollHeight 1147`, scrolls |
| dialog 1280x900, Terms | `clientHeight 638` / `scrollHeight 1147`, `Close` still inside the viewport |
| dialog 1280x900, Privacy | `clientHeight 638` / `scrollHeight 1307`, 5 sections |
| scrollbar | `[data-slot=scroll-area-scrollbar]` 10px wide at the root's right edge, thumb 354px tall at `scrollTop 200` |
| gutter | viewport right edge 869, root right edge 881: 12px, so the thumb never lies on the text |
| native bar | `scrollbarWidth: none` on the viewport (Base UI injects the rule), so there is exactly one bar |
| horizontal | no horizontal scrollbar: the track is mounted but Base UI hides it with no `overflow-x` |
| keyboard | viewport `tabIndex 0`; `PageDown` reaches the end (`scrollTop 508.8`, last paragraph fully visible) |

**`pr-3` is the thumb's gutter, not a margin.** Base UI positions its scrollbar absolutely
against the root's inline end, and the dialog's own `p-4` sits underneath it, so a flush
viewport would put the thumb on the last few pixels of every line. 12px clears the 10px track
and leaves the bar riding in the dialog's padding, where it belongs.

**Paragraphs got `break-words`.** An unbroken URL in operator-written policy text would
otherwise draw an overlay horizontal bar across the last line. The old native bar could not do
that because it took layout space instead of covering the text.

## Round: the legal tab is a list of documents, not two hardcoded ones

The Legal tab could only ever hold two documents. `legal.terms` and `legal.privacy` were
separate `system_settings` rows, each with its own card, its own route branch and its own
fixed slot in the footer sentence, so a third policy (cookies, an SLA, an imprint) had nowhere
to go and no way to be linked from the login page. The number of policies was a constant in
four files.

It is now a LIST. One row, `legal.documents`, holds an array of
`{ id, title, body, link, logo }`, and everything downstream iterates it: the public
`GET /legal` returns `documents[]`, the login footer renders one link per marker, and the
settings page renders one card per document with "Add document" above them.

**The footer marker is the document's key.** `{terms}` and `{privacy}` are no longer special;
`{cookies}` works because a document with id `cookies` exists. That is what makes the marker
syntax survive a document the operator invents, and it is why `footerParts` needs no list of
known documents.

**A document can be text, a link, a logo, or any combination.** The three things an operator
actually has are a paragraph they wrote, a page that already exists elsewhere, and a mark a
brand or logo service issued them. So:

| The document has | The footer marker renders as | The popup shows |
|---|---|---|
| text | a button | the logo (if any), the title, the sections |
| a link, no text | an anchor to that URL (`target=_blank`) | never opens |
| a link and text | a button | the logo, the sections, and an "Open page" action |
| a logo only | a button | the logo and the title |

The body is therefore OPTIONAL, which is the one validation rule that changed shape: a
document with no text, no link and no logo is rejected ("Add the text, a link, or a logo"),
and a document with any one of them is accepted.

**URLs are allow-listed, not sanitised.** `link` and `logo` end up in an `href` and an
`img src` on the unauthenticated login page, so only `https?://…` and a site-relative `/path`
pass. `javascript:` and `data:` are refused by the validator rather than escaped at render
time, because an allow-list is the only version of that check a future scheme cannot slip past.

**Adding a document appends its marker; deleting one strips it.** The old rule was that the
footer had to name both documents, because a document nobody links to cannot be opened from
the login page. That rule generalised: `validateFooter` now compares the markers against the
document list in BOTH directions, and the write path keeps the invariant true by itself, so
adding a document is one click instead of "add it, then remember to edit the sentence". The
strip is not a plain replace: removing `{terms}` from "our {terms} and {privacy}." leaves
"our and {privacy}." unless the conjunction goes with it, so the removal rules take the list
punctuation that joined the marker.

**The old rows are still read.** An instance that has been running since the pair version has
`legal.terms` / `legal.privacy` in `system_settings`; `documentsFrom` reads them per document
and falls back to the template for whichever one is missing, so customised text is not
silently replaced by the shipped text on upgrade. The first write of the array deletes them,
because from then on they are stale copies. A stored array is authoritative even when EMPTY,
or deleting the last document would resurrect the template pair.

**Reset is only offered where there is something to reset to.** `terms` and `privacy` keep
their shipped text and get a Reset button; a document the operator added has no template, so
it gets Delete and `POST /documents/:id/reset` answers 404 for it.

Verified on the built stack (`localhost:3000`, images rebuilt for this round), driving the
real HTTP surface with a session and the real page with a browser:

| Check | Result |
|---|---|
| `GET /api/legal` | `documents` array of 2, each `{id,title,sections,link,logo}`, footer text |
| `GET /api/settings/legal` unauthenticated | 401 |
| `PUT /documents/cookies` (link + logo, no text) | 200, document in the list, `link` and `logo` kept |
| footer after that create | `…our {terms} and {privacy}, {cookies}.` (marker appended before the full stop) |
| `GET /api/legal` for it | `sections: []`, `link` and `logo` set, so the footer renders an anchor |
| `PUT /documents/terms` with `javascript:alert(1)` | 400, `fields.link` = "Use an https:// URL…" |
| `PUT /footer` missing `{cookies}` | 400, `fields.text` names `{cookies}` |
| `PUT /footer` containing `{nope}` | 400, names the unknown marker |
| `PUT /footer` naming all three | 200, stored verbatim |
| `PUT /order` `["cookies","terms","privacy"]` | 200, order applied |
| `POST /documents/cookies/reset` | 404 (no template) |
| `POST /documents/terms/reset` | 200, `customized: false`, shipped body back |
| `DELETE /documents/cookies` | 200, document gone, `{cookies}` stripped from the footer |
| `DELETE` a second time | 404 |
| settings page, Legal tab | three cards: Terms `template {terms}`, Privacy `template {privacy}`, Login footer `template` |
| Add document (key `cookies`, link + logo) | card appears as `custom {cookies}`, footer flips to `customized` and gains the marker |
| login page, anonymous | "Cookie Policy" renders as `<a href="https://example.com/cookies">`, not a dialog button |
| Delete through the UI | card gone, footer back to `…our {terms} and {privacy}.` |
| login page, Terms | dialog opens with the title and 5 sections |
| page errors during the whole run | one 404, the deliberately-bogus logo URL in the preview |

## Round: the phone composer gives the keyboard its space back

**Tools, Search and the model picker collapse while composing on a phone.** The composer's
control row already wraps at a narrow column, but a phone with the on-screen keyboard open is a
different problem: the row wraps into the very space the keyboard just claimed, two or three
lines deep, with the box you are typing in squeezed above it. `QuickChat` now tracks whether the
textarea holds focus (`onFocus`/`onBlur` on `InputGroupTextarea`; focus is not observable from
CSS) and derives `composerCompact = composerFocused || input.trim().length > 0`. While that is
true the Tools button, the Search button and the model picker carry `max-md:hidden`, so the row
is one line: the provider picker (who you are talking to), attach and Send.

The text-staged half of the condition is deliberate: dismissing the keyboard mid-message must
not hand the room back while the message is still being written. The three controls return as
soon as the box is empty AND unfocused, so a phone can still change the model or opt into tools
between messages. Desktop never sees any of this (`max-md` fires below 768px, the same line the
sidebar's `useIsMobile` draws).

The model picker also moved its floor/cap onto a wrapper div (`min-w-28 max-w-44 flex-1`, the
input now `w-full`) - the shape the provider picker already used - because a conditional
`max-md:hidden` needs one element that owns the flex-item role; hiding the input alone would
leave the row reserving space for nothing.

Verified on the built stack (`localhost:3000`, bundle published into `waypoint-web-1` by copy,
since rebuilding the web image on this machine OOM-kills the running stack), driving the real
page with Playwright Chromium under a minted token for the existing `test_user_1` fixture (HS256,
instance `JWT_SECRET`, claims `{userId}`, injected into `persist:waypoint-auth`):

| State | Tools | Search | Model | Provider | Send |
|---|---|---|---|---|---|
| mobile 390px, idle, box empty | visible | visible | visible | visible | visible |
| mobile, focused, box empty | hidden | hidden | hidden | visible | visible |
| mobile, typing | hidden | hidden | hidden | visible | visible |
| mobile, blurred, text staged | hidden | hidden | hidden | visible | visible |
| mobile, blurred, box cleared | visible | visible | visible | visible | visible |
| desktop 1280px, typing | visible | visible | visible | visible | visible |

`bun --filter @waypoint/web lint` and `bun --filter @waypoint/web build` exit 0, and no console
errors were logged during the browser run.

## Round: the chat transcript rebuilt from ai-elements

**The message, its thinking and its tool rows now come from the ai-elements composition
patterns instead of three hand-rolled marker components.** The registry's ai-elements pages
(`message`, `reasoning`, `tool`, `sources`, `chain-of-thought`) are compositions over three base
pieces, so the page installed those once (`bunx shadcn@latest add trace message code-block`) and
built the same shapes from them:

| Old (deleted) | New |
|---|---|
| `ThoughtMarker` | `ThoughtRow`: `TraceCollapsible` + `TraceLine`, status `running` while the stream is live, title flips `Thinking…` to `Thought`, description carries the duration |
| `ToolCallMarker` | `ToolRow`: `TraceLine` per call (`running` while pending, `error` on failure), arguments pretty-printed in a `CodeBlock`, result truncated at 4000 chars |
| citation footnote lines | `SourcesRow`: the `Sources` pattern, `[n] title` links under the answer |
| per-message hand-built flex | `Message` + `MessageAvatar` + `MessageHeader`/`MessageFooter` (provider label, model badge, the `time · tok · s · tok/s` line with TTFT in the title) |

Every non-text segment of one assistant turn renders inside a single `Trace` (the
chain-of-thought shape), text after it, then sources.

**The user's message is a muted Bubble; the assistant answer is plain text.** That is the
ai-elements Message pattern's own composition (`Bubble align="end" variant="muted"` for the
user, bare content plus a `MessageFooter` for the assistant), and the first pass got it wrong:
it kept both sides in bubbles, so the page looked unchanged. The bubble is now the only surface
either side gets, and the reply reads as the conversation rather than a quotation. Avatars are
kept for both sides as `Avatar` (the component's own example), with the provider logo as
`AvatarImage` and a glyph fallback; the footer carries the stats line and a Copy action that
copies the turn's answer text.

Two registry frictions handled: the CLI re-imported `cn` from the `cn` package in `button.tsx`
(normalized back to `@/lib/utils`, dependency dropped), and `BubbleContent` standalone has no
background of its own (variant colors come from the `Bubble` parent), so a first pass that
dropped the wrapper had to paint the colors by hand - which is what made the redesign invisible
until the wrapper came back.

**Live-turn verification needed a working provider, and every real credential on this instance
was dead** (groq 403, opencode_zen 402 funds, opencode_go 403 subscription, codex 401
re-authorize, mistral exhausted) - all upstream state, none of it this change. So the turn was
verified against a local mock OpenAI-compatible server: a python SSE stub on the host
(`127.0.0.1:3987`, `reasoning_content` chunks then content deltas then a usage chunk), exposed
to the api container as a temporary `xiaomi_mimo` account whose `endpoint` override pointed at
`host.docker.internal:3987/v1`, named by a temporary `model_prices` row (inserted under the
models.dev id `xiaomi` - the catalog reads the mapped id, not the Waypoint id; the row under
`xiaomi_mimo` alone named nothing and the sync stored 0). Account, price rows and the server
were removed after the run.

Playwright drove the published bundle:

| Check | Result |
|---|---|
| streamed assistant text | `elements check ok`, arrives as deltas |
| reasoning trace | one `Trace` with the `Thought` row |
| footer | `5:12 PM · 20 tok · 0.0s · 320.0 tok/s` (mock usage 12+8 tokens) |
| user row | `Bubble` with `data-variant="muted"`, `data-align="end"`, `Avatar` with icon fallback |
| assistant row | no `Bubble` at all, plain text, `Avatar` with the provider logo image |
| footer actions | stats line plus a Copy button; the user row has no footer |
| message alignment | `data-align` `end`/`start` on user/assistant |
| mobile 390px | idle shows provider+model+Tools+Search; focused and typing hide Tools/Search/model; blur restores |
| console | no errors |

`bun run lint` (all workspaces) and `@waypoint/web build` exit 0; bundle published into
`waypoint-web-1` by copy. The redesign was re-verified end to end (14/14 checks) against the
mock provider with the Python toggle on: the turn completes, the user bubble is muted, the
assistant answer is plain text under its trace, and the footer carries stats and Copy.

## Round: a python sandbox the model can use, and cannot escape

**QuickChat gained a third tool toggle: Python.** It rides the tool loop exactly like
`web_search` — a gateway-owned built-in, request-opt-in (`python: true`), no `mcp.invoke`
permission. That last point is deliberate: the containment is the sandbox container, not a role
check, and a request that never sends the field never gets the tool. A sandbox that is down
answers the model with a tool RESULT ("the python sandbox container is unreachable") instead of
failing the turn, the same choice search made.

**The container is the boundary, and it is layered.** `docker/sandbox-python/` holds a
stdlib-only runner (`runner.py`, no pip, no apt — every package in that image is a package
model-authored code could reach) and the compose service applies the rest:

| Layer | Setting | What it stops |
|---|---|---|
| Network | `sandbox-internal` network, `internal: true` | No egress and no sibling services: the sandbox reaches the api and nothing else. Postgres, Redis, provider accounts and the internet are not routable from it. |
| Filesystem | `read_only: true` + tmpfs `/tmp` (64MB, noexec, nosuid) | Writes outside the per-run workdir fail; the workdir is created per `/run` and removed after. |
| Privileges | `cap_drop: ALL`, `no-new-privileges`, uid 10001 | No capability, no setuid path, non-root identity inherited by the script. |
| Resources | 256MB RAM, 0.5 CPU, 96 pids | A runaway script cannot starve the stack. |
| Per run | rlimits CPU/AS/FSIZE/NPROC + SIGKILL of the whole process group at the deadline | A script that sleeps, forks or allocates its way out is killed rather than waited on. |

The runner clamps every request: code <= 128KB, body <= 160KB, timeout 0.5s..30s (default 10s),
stdout/stderr each capped at 16KB with a truncation marker. `python3 -I` (isolated mode) means
`PYTHONPATH` and environment variables cannot change what the script imports.

**The api is the only bridge.** `apps/api/src/services/python-sandbox.ts` posts to
`PYTHON_SANDBOX_URL` (compose default `http://sandbox-python:3988`), which resolves only on the
internal network the api shares with the sandbox. `mcp-agent.ts` dispatches the `python` tool
before `executeMcpTool` and keeps its calls out of the client-forwarded set, and `provider.ts`
appends `PYTHON_TOOL` to the request's tool surface only when `python: true`.

Verified on the running stack. Direct probes through the real api-to-sandbox path:

| Probe | Result |
|---|---|
| `print(2**12)` | `{"ok":true,"exitCode":0,"stdout":"4096\n","durationMs":16}` |
| `urllib.request.urlopen("http://example.com")` | `blocked: URLError` (no egress) |
| `open("/etc/escape-proof","w")` | `blocked: OSError` (read-only rootfs) |
| `time.sleep(60)` with a 5s budget | `{"ok":false,"exitCode":null}` — killed at the deadline |

End-to-end through the tool loop, with a stateful mock provider (round 1 asks the gateway to run
`print(2 ** 12)`, round 2 echoes the tool result), 9/9 checks: the Python toggle is visible and
turns on, the answer is `Sandbox said: 4096`, the ToolRow renders in a Trace with the script
visible in its CodeBlock, the footer reports usage summed across both rounds (`42 tok`,
33+9), the raw SSE tail carries the usage frame and `[DONE]`, and no page errors. The temp
account, its `model_prices` rows and the mock server were removed after the run.

**Operational note for this machine.** The api container runs the compiled `dist/`, so an api
change is published by `bun run --filter @waypoint/api build` then copying the changed
`dist/**` files in; `docker compose up -d api` is still required once after a compose edit
(env vars and networks), because `docker restart` does not apply compose changes, and it
recreates the container from the image — so copy the dist files AFTER it, then restart.
`docker compose config --quiet` exits 0 and `sandbox-python` reports healthy.

## Round: message actions under every answer, and the avatar back at the start

**The assistant footer grew the five actions a chat reply is expected to carry**: Copy, Like,
Dislike, Regenerate and Share. Copy and Share are honest about their reach - Share uses the Web
Share API where it exists and falls back to the clipboard, because this dashboard has no public
conversation URL to hand out and inventing one would promise a link that 404s. Like and Dislike
are session-local: the gateway has no feedback table, and a switch that silently writes nowhere
would be worse than one that visibly remembers the click for this visit.

**Regenerate re-runs the turn instead of pretending to type it.** The streaming body moved out
of `handleSubmit` into `runTurn({ text, files, fileSummaries, history, assistantOnly })`, so the
submit path and the regenerate path share one implementation and differ only in where `history`
and `text` come from. Regenerate drops everything from the prompt onward, re-streams the answer,
and persists the new answer ALONE (`assistantOnly`) - re-posting the user message would file the
same question twice in the saved conversation. Attachments are not re-sent: their extracted text
is not retained by design.

**The avatar moved back to the start of the row.** `MessageAvatar` defaults to `self-end` and
lifts itself 2rem when a footer exists, which parked the avatar next to the stats line and left
the provider name floating alone. `self-start` (plus cancelling the footer lift) restores the
old layout: avatar, provider name and model badge as one row at the top, content below.

Verified on the published bundle with the mock provider (14/14): avatar `align-self: flex-start`,
header shows `Xiaomi MiMo` + the `Mock Model` badge, all five buttons present, Like toggles
`aria-pressed` and Dislike takes over from it, Share writes the answer to the clipboard (no Web
Share in headless), Regenerate replaces the turn without duplicating it (2 messages before and
after), and no console errors. Fixture account, price rows and mock server removed afterwards.

## Round: the transcript gets out of the way - bare logo, aligned headers, a jump rail

**The model logo is the logo.** Wrapping it in an `Avatar` put a ring and a muted disc around a
mark that already is the identity, so the assistant row now renders the provider image bare in
the same 32px slot (a plain `AI` glyph when the catalog has no logo). The user's avatar keeps
its `Avatar` container, because there the fallback IS a glyph.

**Headers align with what they label.** `MessageHeader`'s default `px-3` indented the provider
name 12px right of the answer text and pulled "You" 12px left of the bubble's right edge - the
two "shifted" edges. `px-0` puts the provider name at the answer's x and "You" at the bubble's
right edge (measured: header 352 vs text 352; You 1208 vs bubble 1208).

**"Show more" is gone; the answer always renders in full.** The clamp existed to keep old
replies short, but it hid the thing people scroll back for. The cost is paid by memoization
instead: `TextBubble` and `AssistantTurn` are `React.memo`, and a settled turn keeps its object
identity (the streaming commit replaces only the turn being written), so a long transcript does
not re-parse every settled answer on each delta.

**A jump rail on the right edge.** One tick per user message; clicking one calls the scroller's
own `scrollToMessage(id, { behavior: "smooth" })`, so the scroller keeps its bookkeeping
(auto-scroll, previous-item peek) instead of a raw `scrollIntoView` fighting it. Hidden below two
user messages - a rail with one tick is decoration.

**Stats moved above the action buttons.** The footer is now a column: the `time · tok · s ·
tok/s` line is a caption for the turn, the five buttons are controls, and stacking them stops
the two from sharing one row.

Verified on the published bundle with the mock provider (9/9): assistant row has no
`[data-slot=avatar]` and one `img`; header/text and You/bubble edges match within 1px; no "Show
more" anywhere; the rail renders four ticks for four questions and the first tick scrolled the
viewport 1217 -> 0; the stats line sits above the Copy button; no console errors. Fixture
account, price rows and mock server removed afterwards.

## Round: the jump rail becomes a scroll-spy with previews

**The rail now shows where you are.** Each tick reads the scroller's own
`currentAnchorId` (items carry `scrollAnchor` for user messages), so the tick for the message
the viewport sits under is painted `bg-foreground` and taller - near-white in the dark theme,
which is the "white" the rail was missing. Verified: after jumping to the first message its tick
reports `aria-current="true"`, the others do not, the active bar measures 16px and computes to
`oklch(0.985 0 0)`.

**Ticks are thumb-sized on a phone.** The visible bar stays 4px wide, but the hit area around it
is 36px tall on touch and 24px on a pointer device, so a thumb can actually land on it.

**Hovering a tick grows the bar and previews the message.** The bar animates from 6px to 16px
(`transition-all duration-200`) and a `HoverCard` (base-ui PreviewCard, the shadcn component for
rich hover previews) opens to the left with the user's message text, clamped to six lines. The
trigger is the tick's own button through the `render` prop, so click-to-jump and hover-to-preview
are the same element.

Verified on the published bundle (9/9): four ticks for four questions, scroll-spy highlight
follows the jump, active bar height/colour, hover growth to 16px, HoverCard opens with the
message text, mobile tick measures 20x36, no console errors. Fixture cleaned up afterwards.

## Round: one scroller, and it is the transcript

**The chat shell no longer wraps the page in a `ScrollArea`.** `Layout.tsx` is the chat-only shell,
and it put the page inside a page-level scroll container. Even when that container never
overflowed it painted a scrollbar track, and on a short window it could move the composer instead
of the transcript. It is gone: the page now fills the inset exactly (`flex-1 min-h-0`, padding
inside), so the chat root's `h-full` resolves against a definite height and the message list is
the only scroller on the page.

**The shell height follows the dynamic viewport.** `SidebarInset` was `100svh` (the smallest,
keyboard-closed height), which left the composer sitting under the on-screen keyboard on a
phone. It is `100dvh` now, so the layout shrinks with the keyboard and the composer stays
visible above it. The 1rem inset margin is kept.

The sidebar was already correct and stays so: `SidebarContent` is `min-h-0 flex-1
overflow-hidden` and the history has its own scroller, so a long conversation list cannot push
the console link or the user row off the bottom (measured: sidebar height equals the viewport at
every size).

Verified on the published bundle at four viewports (16/16): 390x844 mobile, 1280x500, 1024x768
and 1280x800. At each one the document and body do not scroll (`scrollHeight == clientHeight`),
there is no page-level scroll area, the message list is the scroller (`scrollHeight >
clientHeight`), and the composer's bottom edge stays inside the viewport. Fixture cleaned up
afterwards.

## Round: the chat sidebar foot is two rows, not seven

**The five per-tab shortcut rows are gone.** The chat sidebar carried "Assistant" plus one row
per settings tab (Memory, Quick answers, Knowledge, Skills, Scheduled tasks) plus "Back to
Console" - seven rows at the foot of the column, roughly 160px, all of it taken from the
conversation history, which is the only thing this sidebar exists to show. Those five rows
duplicated the panel's OWN tab bar: every destination was already one click away inside the
dialog the first row opens. The foot is now "Assistant" and "Back to Console"; the panel's tabs
are the navigation and the row is the door.

Alternatives considered and rejected: a popover submenu on the Assistant row (a second click for
destinations the dialog already lists), a horizontal icon strip (still a row, still duplicates
the tab bar) and moving the entries into the user menu (discoverable only if you already know
what "Assistant" means). One row plus the dialog's tabs is the smallest surface that keeps every
destination reachable.

Verified on the published bundle (6/6): none of the five removed titles appear anywhere in the
sidebar, "Assistant" and "Back to Console" are present, the history scroller now occupies 486px
of the 800px column (61%), and the Assistant row still opens the panel with its six tabs.

## Round: search becomes a dialog with three scopes, and Settings moves into the user menu

**The sidebar foot is one row now.** "Assistant" was renamed "Settings" and moved into the user
menu below Notifications - it is an account-level surface, and the sidebar foot is chrome for
the conversation list. `Back to Console` is the only foot row left.

**Search moved into the sidebar header as a glyph beside "Waypoint".** The field at the foot of
the history column competed with the list for height and could only search one scope at a time.
The glyph opens a `ResponsiveDialog`: a centred dialog on a desktop, a bottom drawer on a
phone, with `snapPoints={[0.5, 0.92]}` so the sheet can rest at half height while typing and be
pulled up to read results. `ResponsiveDialog` gained an optional `snapPoints` prop for the
drawer branch; the dialog branch ignores it.

**Three scopes, one row shape.** `GET /conversations/search?q=&scope=chats|messages|documents`
is registered BEFORE `/:id` (Hono dispatches to the first pattern, so a later `/search` would
be read as a conversation id). Each scope is bounded at 20 rows:
- `chats` - conversation titles.
- `messages` - conversations with a matching message; the FIRST match in each thread plus the
  surrounding snippet, so a row says why it matched.
- `documents` - knowledge entries. The body column is AES-256-GCM ciphertext, so `contains`
  cannot run in SQL; the user's own entries are bounded (200) and matched after decryption, the
  same shape the prompt builder uses.
A result row is the requested shape: kind icon, title, the matching line beneath it, and the
date on the right (time for today, short date otherwise).

**Client side, built for "no matter how many".** Results are cached per `(scope, query)` for
five minutes in memory AND in `sessionStorage` (40 entries max, dropped silently if the quota
refuses), so retyping a query or reopening the dialog costs no round trip - verified: the same
query twice produced ONE network call. Requests are debounced 200ms and stale responses are
dropped by sequence number, so a fast typist never sees an older answer overwrite a newer one.
Loading renders shadcn `Skeleton` rows (five), and a Clear button appears only while the field
has text.

Verified on the published bundle. Desktop (19/19): the glyph sits right of the brand (brand
16+224, glyph at 244), no search field remains in the history column, the dialog opens, the
filter group reads Chats/Messages/Documents and sits ABOVE the input, skeletons render while a
delayed request is in flight, results carry an icon and a date, the messages scope returns the
matching line, Clear empties the field, the cache lands in sessionStorage and a repeat query is
served from it, and Settings appears in the user menu directly below Notifications and opens the
panel. Mobile (5/5): the drawer opens from the sheet-scoped glyph, carries `data-snap-points`,
shows the swipe handle, renders the filters and returns results. No console errors.

## Round: the scope filter is a ToggleGroup, and All is the default

**The filter was a `ButtonGroup`; the docs draw the line the other way.** A `ButtonGroup` groups
buttons that PERFORM an action; a `ToggleGroup` groups buttons that TOGGLE A STATE. The scope
filter is a state (which corpus is being searched), so it is now a single-select `ToggleGroup`
with `spacing={0}` and `variant="outline"`, which joins the segments into one segmented control.
The group is labelled `aria-label="Search scope"` as the docs recommend, and clicking the active
segment does NOT clear the selection - the `onValueChange` guard ignores an empty array, so a
scope is always chosen.

**All is the first item and the default.** `scope=all` searches conversations by title OR
message (with the matching line as the snippet) plus knowledge documents, merges the two sides
and orders by date, so the newest hit is first regardless of corpus. Each side is bounded
separately before the merge, or one corpus with thousands of matches would crowd the other out.

Verified on the published bundle (7/7): the control is a `ToggleGroup`, the items read
All/Chats/Messages/Documents, All is pressed on open (`aria-pressed` true, the others false),
clicking the active segment keeps it pressed, selecting Messages leaves exactly one pressed, and
results still render through the ToggleGroup-driven scope. API: `scope=all` for "deployment"
returned the knowledge document, and for "rail" returned the matching message row. No console
errors.

## Round: rail offset, real identity, and the assistant surfaces move into chat

**The jump rail no longer sits on the text or the scrollbar.** It moved from `end-1` to `end-3`
(clear of the ~10px scrollbar) and the transcript content reserves `pe-9` (36px) on the right,
so a message's text stops before the rail instead of running under it. Measured on a four-turn
conversation: content padding-right 36px, rail at x=1220 against a message column ending at
1212.

**The user's own row is the real account.** The transcript used a generic `User` glyph and the
literal word "You"; it now renders `UserAvatar` (the same component the sidebar and profile menu
use, initials coloured per identity) and the account's name from `/auth/me`. Verified: "Test
Admin" and the "TA" initials in the user row.

**Provider name and model badge breathe.** `MessageHeader` gained `gap-1.5`; measured 6px
between the name and the badge.

**Scheduled tasks and Skills moved into chat**, one row below New chat/New folder, same design
(ghost, half width, glyph plus label). They open the assistant panel on the `tasks` / `skills`
tab - the panel already owns those surfaces, so the buttons are doors rather than a second
implementation. Verified: the row sits below New chat (112 > 72) and the panel opens with the
tasks tab selected.

**The console sidebar's Assistant group is gone** (Personalization, Skills, Scheduled tasks).
Their console routes still exist for bookmarks; they are simply no longer advertised, because
they are things you reach for while working in a conversation. Verified: no Personalization,
Assistant or Skills text in the console nav.

**The user row is a skeleton while `/auth/me` is in flight.** A placeholder name is a claim
about who is signed in; three `Skeleton` shapes (avatar, name, email) hold the row instead, and
the real name replaces them when the query lands. Verified at first paint (3 skeletons), then
"Test Admin".

## Round: Scheduled tasks and Skills are full nav rows, not a split toolbar

**Each surface got its own line and the console's own row design.** They were two half-width
ghost buttons sharing one row; they are now a `SidebarMenu` block with one `SidebarMenuButton`
per entry - icon plus label, full width, stacked - which is exactly how the console sidebar
rendered them before the Assistant group was removed. The chat column reads as the same product
instead of inventing a compact variant for itself.

Verified on the published bundle (10/10): both rows exist, each sits on its own line (tasks
y=112 h=32, skills y=144), both are full width (264px) at the same x (12), each is a
`SidebarMenuButton` carrying an icon and a label span, and clicking Scheduled tasks opens the
assistant panel with the tasks tab selected.

## Round: tasks and skills become chat pages, and the settings panel gets a real scroll

**Scheduled tasks and Skills are pages, not panel tabs.** `/chat/tasks` and `/chat/skills` render
the console's own page components inside the chat shell, and the two sidebar rows navigate there
instead of opening a dialog. The console routes are gone (the legacy `/tasks` and `/skills`
redirects point at the chat paths), and the panel's `skills`/`tasks` tabs and their components
were deleted rather than left dead: the tab store now types only the four settings tabs, so a
caller cannot ask for a surface that no longer lives there.

**Search closes the sidebar on a phone.** The search dialog is a sibling of the `Sidebar`, not a
child: on mobile the sidebar is a Sheet, and closing the sheet unmounts its subtree - a dialog
mounted inside it was destroyed by the very click that opened it. `openSearch` calls
`setOpenMobile(false)` (the mobile state, not the desktop `open`) and then opens the dialog.
Verified: the sheet's `data-open` is gone and the drawer is present.

**The panel's tab strip is hand-built.** The registry `TabsList` used `flex-none` items, so they
kept their own widths and left a ragged gap on a wide dialog, and on a phone they wrapped out of
the strip. The replacement is a `role="tablist"` with `flex-1 min-w-fit` items - equal shares
when there is room, never narrower than the label - inside `overflow-x-auto`, which scrolls the
strip inside itself instead of spilling past the dialog. Verified: four tabs at 179px each on a
1280px window; on a 390px phone the strip measures 326px inside a 358px dialog.

**The body scrolls for real.** `DialogContent` is now `grid-rows-[auto_minmax(0,1fr)]`, so the
header is the auto row and the tabbed body takes the rest and may shrink; the body is a
`ScrollArea` (`min-h-0 flex-1`). Before, every grid row sized to its content, the body grew past
the dialog's max height, and `overflow-hidden` cut the list off with no way to reach the rest.
Verified in a 500px-tall window: viewport client 281px against scroll 738px.

**The footer is gone**, with its "Personalization mirrors the console. Tasks live at Scheduled
tasks." note, the "Open Scheduled tasks" button and the border above them.

## Round: the composer is the ai-elements Prompt Input

**The composer now follows the Prompt Input composition** (InputGroup + InputGroupTextarea +
InputGroupAddon, with Attachment for staged files):

- The textarea carries the docs' `p-3`.
- **Attach** is a circular `outline` `icon-sm` button with a plus glyph (`aria-label="Attach
  files"`), replacing the paperclip text button.
- **Send** is a circular `default` `icon-sm` button with an arrow-up glyph, replacing the
  labelled Send button. The label is gone because the glyph is the convention and the row is
  tight; `aria-label` keeps it named.
- **Staged files are `Attachment` cards** (media, title, size, remove action) inside an
  `AttachmentGroup`, instead of hand-rolled bordered spans. The `attachment` component was
  installed for this; the CLI re-imported `cn` from the `cn` package in `button.tsx` and
  `attachment.tsx`, both normalized back to `@/lib/utils`.
- The gateway-specific controls (Tools, Search, Python, provider and model pickers, the
  character counter) stay in the addon row: the Prompt Input is the shell, and those are this
  product's own affordances.

Verified on the published bundle (11/11): textarea padding computes to 12px, the attach button
is circular with a border and a glyph, Send is circular, a staged file renders as one
`Attachment` showing "notes.txt | 11 B" with a remove action that clears it, and the composer
still submits (the user row appears). No console errors.

## Round: the "+" menu moves inside the composer, and the row below it goes away

**The plus button is now at the bottom-left INSIDE the prompt input**, not in a separate row
under it. The `DropdownMenu` moved into the `InputGroupAddon` as an `InputGroupButton`
(`icon-sm`, `outline`, `rounded-full`, `aria-label="More actions"`), the menu opens upward
(`side="top"`) because the trigger sits at the bottom edge, and the `mt-1 flex justify-end`
row that used to hold it - a full-width strip with a small button at the right and empty space
across the rest - is deleted.

The attach action moved into that menu as its first item ("Attach files"), so removing the
standalone attach button cost no capability.

The old comment claimed a `DropdownMenu` inside `InputGroupAddon` crashed the React root with
"Base UI error #31". That diagnosis was wrong: #31 is `MenuGroupContext is missing`, thrown by a
`DropdownMenuLabel` outside a `DropdownMenuGroup` - which the menu now always wraps. The menu
opens from inside the addon with no console or page errors.

Verified on the published bundle (8/8): the addon holds exactly `["More actions", "Send"]`, no
row exists below the composer, the menu opens from the composer and upward, it carries "Attach
files", Model and Tools, and the page keeps rendering with no console errors after opening it.

## Round: the mobile composer sits 8px from the bottom edge

The chat shell left 32px under the composer on a phone: a 16px strip because `SidebarInset` was
`h-[calc(100dvh-1rem)]` even on mobile (where the inset has no margin to account for), plus the
wrapper's `pb-4`. Both are now mobile-aware: the inset is `h-[100dvh] md:h-[calc(100dvh-1rem)]`
and the page wrapper is `pb-2 lg:pb-4`. Desktop keeps its 1rem inset margin and 16px pad, so the
card-in-shell look survives there.

Measured at 390x844: the composer's bottom edge moved from 32px above the viewport edge to 8px.
At 1280x800 the desktop classes are byte-identical to before, so nothing moved there.

## Round: a Tools popup, and a context ring in the composer

**Tools moved into their own popup.** MCP tools, web search and Python were a group inside the
"+" menu; they are now an oval trigger beside the "+" (same outline/rounded design, widened for
its label: a wrench glyph plus "Tools") opening a menu with the three checkboxes. The "+" menu
keeps attach, model and commands.

**A context ring with the token count.** The composer shows a 20px ring (stroke-dasharray arc on
a muted track) and the total context tokens used to its right, pinned before Send by `ms-auto`.
`used` is the sum of every turn's reported total tokens in the conversation; `limit` is the
model's own context window from the catalog (`limit.context`, falling back to
`context_length`), fetched alongside the model names. The title spells both out: "232 of
1,000,000 context tokens used".

**Colour by ratio against that maximum**: green under half, amber past half, red past 80%, so
the warning arrives while there is still room to act on it.

Verified on the published bundle: the addon holds `["More actions", "Tools", "Send"]`, the Tools
trigger carries its label, its popup lists the three tools, the ring renders two circles with a
coloured arc and a count beside it, and opening a saved conversation shows 232 tokens with the
arc drawn against the model's 1M window (dasharray `0.0117 50.27`) and the title naming the
limit. No console errors.

## Round: the ring caption is a percentage, and Tools is a real oval

**The context ring now shows a percentage, not a token count.** `<1%` while the conversation is
tiny, `23%` once it is not, and `-` when the model reports no window (a percentage of an unknown
maximum would be a lie). The title still carries the absolute numbers - "232 of 1,000,000 context
tokens used" - because a percentage alone cannot tell you how much room is left in real terms.

**The Tools trigger is an oval.** It used `size="icon-sm"`, a square size whose fixed width
clipped the "Tools" label; it is `size="sm"` now, so the button sizes to its icon plus label
(measured 73x32) with the same outline/rounded design as the "+" beside it.

## Round: Tools is a menu on a desktop and a drawer on a phone

**The Tools control is responsive.** `ToolsMenu` branches on `useIsMobile()`: a pointer device
gets the anchored `DropdownMenu` it had, and touch gets a `Drawer` with
`snapPoints={[0.4, 0.7]}` - a menu anchored to a button at the very bottom edge of a phone
screen opens over the on-screen keyboard and is awkward to reach, while a bottom sheet is where
the thumb already is.

The drawer's rows are icon + label + hint + `Switch`, not menu checkboxes: a checkbox row is a
menu part, and a drawer is not a menu. Both shells share one `rows` array, so the three
capabilities and their handlers cannot drift apart between them.

Verified on the published bundle (8/8): desktop opens a menu with the three tools and no drawer;
mobile opens a drawer carrying `data-snap-points`, a "Tools" title, three `role="switch"` rows,
and flipping Web search writes `waypoint.quickchat.search=true`.

## Round: the Tools drawer gets its handle and card rows

**The swipe handle is back.** `DrawerContent` renders `DrawerSwipeHandle` only when the root is
given `showSwipeHandle`, and the Tools drawer was missing it - a sheet with snap points and no
grab affordance looks like it cannot be pulled. `showSwipeHandle` is set now (verified: one
`[data-slot="drawer-swipe-handle"]`).

**The description is gone.** The sheet is a control panel, not a document; the title names it and
the rows explain themselves.

**Each capability is its own card.** One bordered (`1px`), rounded (`14px`) card per row with a
`10px` vertical gap, an icon in a muted 36px tile so the three rows share a left edge regardless
of glyph width, and the switch on the right. A drawer row inside a sheet reads as a list item; a
card reads as a switch a thumb can hit.

## Round: the Tools drawer's spacing and card surface

**The gap under the title is now the same as everywhere else.** `DrawerHeader` ends with `pb-0`
and the cards had no top padding, so the first card touched the title. The cards container is
`pt-4`, matching the header's own 16px padding: measured 16px between the title's bottom and the
first card, the same as the side padding.

**The cards use `bg-muted`, not `bg-card`.** In this theme `--card` and `--popover` are the SAME
value (`0.205` in dark), so a card painted `bg-card` inside a sheet is invisible - which is why
the docs' drawer examples use the muted surface for content inside a drawer. Measured: card
`oklch(0.269)` against the sheet's `oklch(0.205)`, a visibly lighter tile; the light theme's
`0.97` muted still separates from a white sheet.

## Round: the drawer's tool icons are sized for the card, not the menu

Icons in the Tools rows were stored as ELEMENTS at `size-3.5`, so the drawer inherited a 14px
glyph meant for a menu row beside 12px text. The rows now store the icon COMPONENT and each
shell sizes it: 14px in the dropdown row, 20px inside a 40px tile in the drawer card. The tile
is `bg-background` rather than `bg-muted` - on a `bg-muted` card a muted tile is the same colour
as its parent and disappears. Measured: 20x20 glyph, 40px tile, tile background differs from the
card.

## Round: room under the drawer's last card, and a tighter phone gutter

**The Tools drawer reserves space below its last card.** The cards list is `pb-10` (40px) and
`overflow-y-auto` with `min-h-0 flex-1`: on a tall phone the sheet already leaves ~51px under the
last card, but on a shorter screen the content was taller than the sheet's visible area and the
last card ran into the window edge. Now the list scrolls instead of clipping, and the padding
guarantees the gap.

**The phone gutter is 8px, matching the bottom.** The chat page wrapper was `px-4` (16px each
side); it is `px-2` on mobile and keeps `lg:px-6` on desktop, and the transcript's right reserve
for the jump rail dropped from 36px to 32px (`pe-8 lg:pe-9`) - still clear of the 20px rail that
spans 12..32px. Measured: the composer sits 8px from each edge on a 390px screen.

## Round: the Tools drawer hugs its content, so the bottom padding finally shows

**The snap points were the reason the padding was invisible.** With `snapPoints`, the drawer's
CSS forces `--drawer-content-height: 100dvh`: the sheet is always a full viewport tall and is
translated up by the snap offset, so its bottom edge lives OFF-SCREEN and the content's
`padding-bottom` is never visible. Worse, on a 667px-tall phone the content (title + three cards)
is taller than the 40% snap's visible area, so the last card ended 20px BELOW the viewport -
measured `lastBottom 687` against `vh 667`.

The Tools drawer is now an auto-height sheet (`showSwipeHandle`, no `snapPoints`): it hugs its
content, its rounded bottom edge sits on the window bottom, and the cards' `pb-10` gives a
visible 40px below the last card. Verified at 390x667 and 390x844: gap 40px on both, popup bottom
equals the viewport height, swipe handle present.

Snap points stay on the SEARCH drawer, where the content is variable and a full-height sheet is
the point. For a three-row control panel they bought nothing and cost the bottom edge.

## Round: the jump rail hugs the phone edge

The rail sat 12px in from the scroller's right edge on every screen, and the transcript reserved
36px for it. On a 390px phone that is a tenth of the width spent on a 4px bar. The rail is
`end-1 lg:end-3` now and the content reserves `pe-6 lg:pe-9`: 4px + 24px on a phone (the rail's
20px hit area fits exactly inside the reserve), unchanged 12px + 36px on desktop, where there is
room and the scrollbar is not an overlay.

Measured relative to the scroller: mobile rail 4px from the edge with 24px reserved, desktop
12px with 36px. The text still ends where the rail begins, so nothing overlaps.

## Round: the model picker is its own popover/drawer, with thinking levels

**The model selector left the "+" menu.** Provider tabs, a two-column grid of model cards and a
segmented thinking control do not fit in a menu, so `ModelMenu` is its own control beside Tools:
a `Popover` on a desktop, an auto-height `Drawer` (swipe handle) on a phone. Its trigger is the
provider logo plus the selected model's name, truncated.

Inside: **provider tabs** (one button per connected provider, `role="tab"`), **model cards two per
row** (`grid-cols-2`, each card the display name over its context window, selected state on a
primary tint), and **thinking levels** as a second segmented control.

**The levels come from models.dev, not from a hard-coded list.** The models payload now carries
`reasoning` and `reasoning_options` (lifted from each `ModelPrice.config`), and the composer turns
the `effort` values into buttons: DeepSeek V4.1 Flash publishes `low / high / max`, so it gets
Default + three levels; a model that publishes none gets no control at all.

**The level is wired end to end**, not a decorative switch: `reasoning_effort` travels from the
composer through the chat route into the OpenAI-compatible adapter (`reasoning_effort` in the
body) and the Codex adapter (`reasoning.effort`). Verified by intercepting the request: the body
carries `reasoning_effort: "high"` after choosing High.

Verified on the published bundle: the composer addon holds `["More actions", "Model", "Tools",
"Send"]`, the trigger reads "DeepSeek V4.1 Flash", the desktop popover shows 9 provider tabs, 20
model cards at 144px each in a two-column grid, and four thinking levels (Default / Low / High /
Max) for a reasoning model; choosing High persists `waypoint.quickchat.thinking="high"`. Mobile:
the drawer opens with the same tabs, cards, levels and swipe handle.

## Round: provider buttons, compact windows, capability icons

**Providers are individual buttons now**, not a segmented strip: five to ten separate
destinations are not one mutually-exclusive scale, and a wrapped row of `Button`s (each with the
provider's logo, `secondary` when selected, `outline` otherwise) reads that way at any width.

**Context windows are formatted**: `formatWindow` prints `1M` for 1,000,000 and `128k` for
128,000, so a card's second line is a size rather than a seven-digit number.

**Capability icons** come from models.dev's `modalities.input` (now carried by the models
payload): text, image, audio, video and pdf each get a glyph beside the window, with the full
list in the `title`. DeepSeek V4.1 Flash shows text + image.

Verified on the published bundle (6/6): no provider tablist, the provider renders as a button
with its logo, the DeepSeek card reads "1M", two capability icons render, and the thinking levels
are still there.

## Round: the composer's triggers fit a phone

**Tools is icon-only on a phone.** The oval with its "Tools" label cost ~50px of a 390px row;
the drawer trigger now carries just the wrench there and keeps the label on a pointer device.

**Tools sits to the LEFT of Model** in the addon, so the row reads "+ , Tools, Model, ... ring,
Send" on both shells.

**The mobile model trigger is compact**: the family prefix is dropped and the thinking level is
appended in bold, so "DeepSeek V4.1 Flash" at level High reads **V4.1 Flash High**. A one-word
name is left alone rather than becoming empty, and the desktop trigger keeps the full name.

Verified on the published bundle (7/7): both shells order the addon +, Tools, Model, Send; the
desktop Tools keeps its label while the mobile one renders no text; the mobile model button reads
"V4.1 Flash High" with no "DeepSeek" prefix and the level in a `font-semibold` span.

## Round: the "+" becomes attach tiles, and commands move to the composer

**Tools is a circle on a phone.** The icon-only variant still carried `size="sm"`, whose padding
made it an oval; the mobile trigger is `icon-sm` now (measured 32x32) and the desktop one keeps
`sm` with its label.

**The model trigger says "Default" when no level is chosen**, so it always reads
"V4.1 Flash Default" or "V4.1 Flash High" - never a name with an unexplained gap.

**The "+" menu is three attach tiles and a prompts card.** Gallery, Camera and File are square
cards with the icon above its label, and saved prompts sit in their own bordered card below them
with the save action inside it. One hidden input serves all three: `accept` and `capture` are set
on the element just before the click, so Gallery opens an image picker, Camera asks for the
camera, and File accepts everything the gateway ingests. The old menu's dividers and the commands
group are gone.

**The "+" is responsive like Model and Tools**: a popover on a desktop, an auto-height drawer
with a swipe handle on a phone.

**Slash commands moved to the composer.** They appear in a popup above the input only while the
text starts with "/", anchored `inset-x-0` to the form so it matches the composer's width exactly
(measured 936 vs 936) and grows with it; clicking one inserts `/name ` and refocuses the field.
The popup disappears the moment the text no longer starts with "/".

Verified on the published bundle (14/14): the plus popover holds the three tiles and the prompts
card and no commands; the slash popup lists help/new/clear, matches the composer width, inserts
on click and hides when cleared; mobile shows a 32x32 circle for Tools, "V4.1 Flash Default", and
a plus drawer with the tiles.

## Round: the attach and tool icons are the icons, not tiles

The Gallery / Camera / File tiles and the Tools drawer cards wrapped each glyph in a muted
`size-9` / `size-10` square. Both wrappers are gone: the icon itself is the visual, sized 24px
(`size-6`) and coloured `text-muted-foreground`. Measured: the plus tile's glyph is 24x24 and its
parent is the plain `text-muted-foreground` span, with no background or border of its own.

## Round: the context ring opens a panel with the prompt breakdown

**The composer's ring is now a button.** Clicking it opens the context panel: a popover on a
desktop, a drawer (swipe handle) on a phone, like the other composer controls.

**The panel** shows, in order:
- a card with the **percentage of the context window** and a 48px ring in the same green / amber
  / red tone as the composer;
- the **predicted prompt**, split by source: "System Prompt 8.5K · Tools 26K · Messages 667K";
- a section header and **three stat cards** - Total input, Output, Cache hit - each with the value
  on top (formatted k / M / B / %) and its label below.

**The two numbers the client cannot compute come from the gateway.** `GET /v1/chat/context`
counts the personalization system prompt (`personalPrompt` for this caller) and the tool
definitions the request will advertise (`?tools=web_search,python&mcp=1` mirrors the composer's
toggles) with the same `TokenCounter` the adapters use. The message figure is the transcript's own
sum. The usage frames now also carry `cache_read_input_tokens`, so the cache-hit card is a real
ratio rather than a placeholder.

Verified on the published bundle (11/11): the popover opens on desktop with the percentage card,
two-circle ring, the three-part breakdown, the section header and exactly three cards labelled
Total input / Output / Cache hit; the drawer opens on mobile with the same content and a handle.
With web search enabled the Tools figure reads 79 tokens, so the toggle reaches the count.

## Round: provider switching is instant, with a fade and skeletons

**The delay was a refetch per switch.** Every provider click re-ran the models request and the
list sat on stale or empty content until it landed. Models are now cached per provider in a ref:
a switch back applies the cached payload in the same frame, and opening the menu prefetches every
connected provider once, so most switches are warm before the first click.

**First visits show skeletons**, six muted cards with two shimmering lines each, instead of an
empty grid or the previous provider's models.

**The grid animates**: `key={provider}` plus `animate-in fade-in-0 slide-in-from-bottom-1
duration-200`, so a switch reads as a change rather than a freeze.

Verified on the published bundle (4/4): the popover opens, the grid carries the animation classes,
switching to Groq renders its 12 cards immediately, and the switch issues NO request (5 model
requests before and after - the prefetch had already warmed it).

## Round: the model panel resizes smoothly instead of snapping

**CSS could not do this alone.** The panel's body is `height: auto`, and `auto` to `auto` is not a
value change, so `interpolate-size: allow-keywords` had nothing to interpolate - the popover
jumped from 847px to 385px in one frame. The body is now measured: `useLayoutEffect` pins the old
height, forces a reflow, then releases it to the new one with `height 300ms
cubic-bezier(0.22,1,0.36,1)`, clearing the inline styles on `transitionend`.

Measured across an opencode_zen -> Groq switch: 771 -> 540 -> 436 -> 385 over ~200ms, instead of
771 -> 385 in one frame.

## Round: selecting a chat leaves /chat/tasks and /chat/skills

The conversation selection is a shared store that the CHAT page reads, but `/chat/tasks` and
`/chat/skills` render their own pages: clicking a thread there changed the store and nothing
else, so the row highlighted and the page stayed put - which reads as being stuck. `ChatSidebar`
now navigates to `/chat` whenever a conversation is selected or "New chat" is pressed, so the
store change and the page change happen together.

Verified on the published bundle (5/5): from `/chat/tasks` a conversation click lands on `/chat`
with the thread rendered (8 messages); from `/chat/skills`, New chat lands on `/chat` with the
empty state.

## Round: assistant settings are pages, listed like the console's sections

**The dialog is gone.** Instructions, Memory, Quick answers and Knowledge were four tabs inside
one modal; a modal is the wrong shell for surfaces you edit at length, so each tab is a route:
`/chat/settings/instructions`, `/memory`, `/quick-answers`, `/knowledge` (`/chat/settings`
redirects to instructions). The four panel components are unchanged - the same components the
dialog rendered, exported and given a page each.

**The chat sidebar lists them the console way**: `NavMain` with a group label ("Assistant") over
icon-and-label rows, marking the current page from the pathname (`aria-current="page"`), exactly
the component the console sidebar uses for its own sections.

**Everything that opened the dialog now navigates**: the user menu's Settings goes to
`/chat/settings/instructions`, and a document result in search goes to
`/chat/settings/knowledge`.

Verified on the published bundle (12/12): the sidebar shows the Assistant section with all four
rows; each route renders its own heading and no dialog; the active row follows the route (Memory
lit on `/chat/settings/memory`); the user-menu Settings lands on the instructions page.

## Round: settings has its own sidebar, not a section of the chat one

The four settings pages were rows inside the conversation column, which made it read as two
sidebars stacked - the same complaint the console's Assistant group got. `/chat/settings/*` now
renders `SettingsSidebar` instead of `ChatSidebar`: brand header, a labelled "Assistant" group of
icon-and-label rows (`NavMain`, the console's own component), and "Back to chat" at the foot. The
conversation list is nowhere on it, and the header page name is "Settings".

Verified on the published bundle (8/8): the chat sidebar has no settings rows and keeps the
conversation list; the settings sidebar lists all four pages under the Assistant label, has no
conversation list, offers "Back to chat", names the page "Settings" in the header, and lights
Memory on `/chat/settings/memory`.

## Round: on a phone the settings pages carry their own navigation

Settings has a column on a desktop and NONE on a phone: the layout renders `SettingsSidebar` only
when `!isMobile`, and the header's sidebar trigger is hidden there too, because a sheet that only
repeats four links costs a tap and covers the content it was opened to reach.

The pages are subpages instead: a back-to-chat arrow, a "Settings" label, and the four sections
as chips that scroll sideways when they do not fit, with the current one filled. The desktop page
keeps just the heading (the sidebar is its navigation), so the two shells do not both draw a
switcher.

Verified on the published bundle (8/8): on a 390px phone there is no sidebar and no trigger, the
back link and four chips are present, the Memory chip is filled on `/chat/settings/memory`, and
the heading reads "Memory"; on a 1280px window the settings sidebar is present and no chips are
drawn.

## Round: the phone's settings back button lives in the header

The in-page back row cost a line of vertical space on a screen that has little. On a phone's
settings page the header's left control is now a back button (where the sidebar trigger would
be - there is no sidebar to open), and the page starts directly with the section chips. The
trigger is gone from that route entirely.

Verified on the published bundle (5/5): the header carries a "Back to chat" button and no sidebar
trigger; the page has no back link of its own; the four chips remain; the button lands on
`/chat`.

## Round: tool rows start collapsed, with display names

Every tool row was `defaultOpen`, so a turn that called three tools pushed the answer down the
page before you read it. They are collapsed now - the row still shows its state (spinner while
running, green/red dot after) and opens on click.

The title is a display name, not the wire id: `web_search` reads **Web Search**, `python` reads
**Python**, and an MCP tool `mcp__github__create_issue` reads **Github · Create Issue** (server,
then tool). Anything unrecognised is title-cased from its identifier rather than shown raw.

Verified on the published bundle (3/3): a saved conversation renders four tool rows, the first is
closed on load, and its title reads "Python".

## Round: usage, the provider page, quota and health - all four read the same wire

Three pages were blank or empty and one was quietly wrong, and every one of them was a shape
mismatch rather than a missing feature. `/console/providers/groq` unmounted the React root with
`n.map is not a function` because `GET /providers/:p/models` answered `{success, data:{data…}}`
- `ok()` wraps its argument, and the handler had already wrapped it. The same double wrap made
the model **sync** look silent, made a failing **test** read as a pass, and made the Codex dialog
say "Connected. The account is ready." on the first poll, before any sign-in. `/console` was
empty because `GET /tokens/analytics` hand-wrote `{range, since, models}` while the dashboard
reads `totals`, `series`, `byModel` and `byUser`; `/quota` said "No account has a readable meter
yet" over five accounts because it answered a bare array where the page reads
`{accounts, usage, meteredProviders}`; `/health` blanked because `services.api` had no `history`.

The analytics answer is now produced by `wp-admin`'s own domain model rather than by SQL written
into the route, which also fixed a disclosure bug: the port answered **every user's** rows to any
viewer, and now scopes totals, series, by-model and the request page to the caller, with
`include=users` behind `usage.viewAll` (403 rather than a silently narrower answer, as the
TypeScript does).

Verified live (all measured through nginx on the running stack, admin JWT):

- `POST /providers/groq/models/sync` -> 200 `{success:true, data:[7 ids], skippedModels:[4],
  priceSnapshot:{syncedAt}, message:"Synced 7 models"}`; `GET /providers/groq/models` -> 200 with
  `data` = 7 **ids** and `details` = 7 objects carrying `name`, `limit.context`, `pricing`.
  The page prints "7 models available" and "GPT OSS 120B 131K ctx 66K out".
- `GET /tokens/analytics?range=days` -> `totals:{cost, requests:10, tokens:225, cacheReadTokens,
  cacheWriteTokens, cacheReadShare, unpriced}`, `series:[{bucket:"2026-11-05T00:00:00+00:00", …}]`;
  `range=total` -> one point `{bucket:"Total"}` with `requests:1083`, `cost:2.2328`,
  `cacheReadShare:0.4923`; `include=users` adds `byUser:[{id, user:"Win", email, lastUsed, …}]`.
  The dashboard cards read Cost $0.0001 / Requests 10 / Tokens 225 and its three tables render
  6 / 2 / 10 rows.
- `GET /tokens/requests?range=days&page=1&pageSize=5` -> `{items:[5 of total 10], page, pageSize}`
  with the camelCase item fields the table reads (`inputTokens`, `ttftMs`, `tokensPerSecond`,
  `gatewayKeyPrefix`, `statusCode`).
- `GET /quota` -> `{accounts:[5 cards, each with fetchedAt], usage:[13 provider rows seeded at
  zero], meteredProviders:["github_copilot","codex","opencode_go"]}`; the page's usage table shows
  1,154 requests / $2.23 / 35 unpriced across Anthropic..Xiaomi MiMo. "No account has a readable
  meter" is now **correct**: two accounts 401 and three providers publish no meter.
- `GET /health` -> both histories are 90 entries, oldest first, with `"unknown"` for days that
  have no sample; the page reads 100.00% uptime and two "Operational" rows.
- Whole site swept, not just the reported pages: 20 routes loaded in a same-origin iframe (every
  console page, `/chat`, `/health`, `/login`, `/setup`), root non-empty on all 20, no `NaN`,
  `undefined`, `Invalid Date` or `$NaN` in any rendered text; 43 page-read endpoints answer 200;
  a scan for `body.data.data` over 68 captured responses finds none; and a real generation was
  run through the gateway both buffered (`finish_reason:"stop"`, content `"pong"`, billed 78
  prompt / 48 completion to `groq`) and streamed (40 SSE frames).

`docs/rust-port-findings.md` gained **F12** for the envelope class, which is a different mistake
from F11's wrong-field-inside-the-envelope: the fix is `respond::raw` (a flat answer, no wrapper)
plus a test that the two shapes differ, and every route whose page reads `data.<field>` off its
own POST now uses it.
## Round: a write with no body is not a 415

`useConversations.ts:137` creates a chat with `api.post("/conversations")` - no second
argument, so axios sends no body and no `Content-Type` - and the Rust gateway answered
`415 Unsupported Media Type`. The browser reported "Failed to load resource: the server
responded with a status of 415" and a toast read "Answer not saved to history": the reply
streamed fine and then could not be attached to a conversation that was never created.

axum selects the `Json<T>` extractor by the `Content-Type` header, so all 44 dashboard write
handlers refused a request that declares no media type, before any handler code ran - which is
why none of them logged it. The TypeScript never had this shape of failure: every handler reads
`c.req.json().catch(() => ({}))`, so an absent body is an empty object and the handler's own
validation answers 400 naming the field.

`middleware::json_body::fill_absent_json` is one layer in front of the router, not 44 extractor
edits, for the same reason `auditMutations()` is one layer: register it once and a writer added
later cannot be missing it. It acts only on a `POST`/`PUT`/`PATCH` with no `Content-Type`, no
`Transfer-Encoding` and no `Content-Length` (or one that is exactly `0`), substitutes `{}` with
matching headers, and never reads the body of any other request, so SSE and a 25MB upload are
untouched.

Verified live on the running stack (6 new tests, one of which is the counter-experiment: the same
request without the layer is still 415):

- `POST /conversations` with no body and no `Content-Type`, through nginx -> **201** with a real
  conversation (`"title":"New chat"`); with a JSON body -> 201 and the title respected.
- The real browser path, driven in the page: "New chat", then one message. The api log shows
  `POST /conversations -> 201`, `POST /v1/chat/completions -> 200`,
  `POST /conversations/{id}/messages -> 201`, and **zero 415s** in the whole window. The sidebar
  shows the conversation with 2 messages.
- `cargo test --workspace` 1,126 passed / 0 failed / 1 ignored; clippy clean;
  `bun run check:crates` 524 files / 84,744 lines / 0 failures.

`docs/rust-port-findings.md` gained **F13**: "a write with no body is not a 415". The lesson is
about which failures a type system can see - `Json<Value>` is right for "a JSON object" and
wrong for "the body a browser sends when it sends nothing", and the two differ by a header the
client never sets.
---

## Round: MCP reachable, and the image runs a package runner - 2026-12-04

Reported as two lines: `shadcn/ui: could not start bunx: No such file or directory (os error 2)`
and `mcp not working now`. They turned out to be one product problem with two causes, plus a
third that had been invisible since the port went in.

**The public MCP endpoint was never mounted.** `POST /mcp/<slug>` answered **405** through nginx
and direct to `:3001`. Nothing was missing from `crates/wp-features/src/mcp/endpoint.rs` - the
whole contract was there with five tests: `Accept` checked before the slug (406), 200 JSON for a
request, 202 with no body for a notification, 405 for `GET`, 404 for an unknown or disabled
slug, 502 for an upstream failure. What was missing was four lines of mounting: `wp-api`
registered only the dashboard's `/mcp`, `/mcp/check-all`, `/mcp/{id}` and `/mcp/{id}/probe`, so
axum matched nothing and answered the status the spec reserves for `GET`. The mount is
`routes/public/mcp_gateway.rs` plus one route in `routes/public/mod.rs`; the path parameter must
be spelled `{id}` because the admin router already owns that segment, and the slug lookup is
synchronous so the route table's decision does not depend on a database round trip.

**The runtime could not spawn a package runner.** `mcp_servers.command` is `bunx` for both
registrations, because the TypeScript image was Bun and supplied it for free. The
`debian:bookworm-slim` runtime had no interpreter, so every `stdio` server died at probe time.
`crates/Dockerfile` now copies the Node 22 runtime from `node:22-bookworm-slim` (not apt:
bookworm ships Node 18 and `shadcn@latest` declares 20 or newer) and installs a two-line `bunx`
shim in front of `npx`, so the stored command keeps meaning what the operator wrote.

**`/app/packages` did not exist**, which is where the registered `filesystem` server points. A
compose bind mount was tried first and Docker Desktop refused it outright (`the path ... is not
shared from the host`), so the directory is copied into the image instead - the gateway never
reads it.

Verified live on the running stack, all three containers rebuilt and healthy:

- `POST /mcp/shadcn-ui` `initialize` -> 200 with the registered server's own `serverInfo`
  (`{"name":"shadcn","version":"1.0.0"}`); `tools/list` -> its seven tools.
- a notification -> **202 with a zero-length body**; `GET` -> 405 with the no-stream message;
  an unknown slug -> 404 naming it.
- `tools/call list_directory /app/packages` on `filesystem` -> `[DIR] adapters, types, utils`.
- Both probes: `shadcn/ui ok=True tools=7`, `Filesystem ok=True tools=14`. The api log for the
  window read `200 x3, 202 x1, 404 x1, 405 x1` - the six probes and nothing else.
- `cargo test --workspace` 1,130 passed / 0 failed / 1 ignored; clippy clean;
  `bun run check:crates` 526 files / 84,964 lines / 0 failures.

`docs/rust-port-findings.md` gained **F14** (a contract with five tests and no route - the second
instance of the class that also hid the agent tool loop) and **D12** (Node in the Rust image, and
why a `bunx` shim beats a data migration). `docs/rust-deploy.md` gained "The image is not
Node-free, on purpose" and a section on verifying the public endpoint, which no browser will
ever exercise.
**Follow-up in the same round: a stdio spawn that skipped the handshake and closed stdin.** The
public endpoint answered `POST /mcp/shadcn-ui tools/call` with `502 MCP server "shadcn/ui" exited
(code 0)` while `tools/list` on the same server worked. Two defects in the spawner, both invisible
to the fake-spawner tests: `stdin` was shut the instant the line was written (so a server that
answers after its own registry fetch read the EOF first and exited 0 with no reply), and the caller's
message was the only line the server ever saw - no `initialize`, which the spec makes the first
message of a session. `SpawnRequest` gained `handshake`; the spawner writes the handshake then the
message, holds stdin open, reads stdout until the requested `id` arrives, and only then kills. A
notification gets 250ms of grace instead of a full ceiling of silence.

Verified live: `initialize` 200 with the server's own `serverInfo`, `tools/list` 7 tools,
notification 202 with a zero-length body, `GET` 405, unknown slug 404, `tools/call
list_directory /app/packages` -> `[DIR] adapters, types, utils`, `tools/call
search_items_in_registries` -> **33 items from @shadcn**, and the model-driven path answers
"Total count: 33. First item: button." `cargo test --workspace` 1,131 passed / 0 failed / 1 ignored;
clippy clean; `bun run check:crates` 527 files / 85,125 lines / 0 failures. Splitting
`mcp/stdio.rs` into `stdio/mod.rs` + `stdio/tests.rs` and extracting `await_answer` out of
`TokioSpawner::run` were both forced by the gates, not chosen.
**Round: every provider with a models.dev entry takes its list from there.** `opencode_zen` and
`opencode_go` declare `DiscoveryKind::Custom` with `models_url: None`, so the sync answered
`NO_CATALOGUE` and told the operator to type model ids by hand - a dead end presented as
documentation. `crates/wp-api/src/routes/admin/providers/ask.rs` now falls back to
`wp_admin::pricing::catalogue_ids` for exactly that error, keyed by the same billing id the price
snapshot already uses, and says so in the envelope (`source: "models.dev"`) instead of reporting a
sync that reads as if the provider had answered. **Only `NO_CATALOGUE` falls back** - a refused
credential stays a 502, because answering a third-party list after a refused credential turns a
broken account into a green sync, and the Test button deliberately never uses the fallback for the
same reason. This removes a dead end rather than adding a second source of truth: `filter_sync_models`
keeps only ids the price snapshot can name, and that snapshot *is* the models.dev payload, so an id
models.dev does not list could never have survived a sync anyway.

Verified on the running stack: `POST /providers/opencode_go/models/sync` -> `Synced 47 models from
models.dev` (`source: "models.dev"`, `fetched: 47`, `skippedModels: []`), `opencode_zen` 20 -> 146,
`/api/models` 93 -> **230 rows**, and the provider page reads "47 models available" with names and
context windows. `deepseek_web` keeps `NO_CATALOGUE` because it has no models.dev entry either, and
its message now names both absences instead of one. `cargo test --workspace` 1,135 passed / 0 failed /
1 ignored; clippy clean; `bun run check:crates` 529 files / 85,358 lines / 0 failures.

Also in this round: the last standing console 404. `apps/web/index.html` asked for `/vite.svg` while
`apps/web/public` does not exist, so every page load logged a 404 that had nothing to do with the app.
It is now an inline data-URI icon (no new file, no new request); the `web` image was rebuilt and the
Models page loads with **zero** failing resources.
## Round: a phone screenshot, six fixes, one of them a real bug

Verified on the running stack (api on `waypoint-api-rust:latest`, web rebuilt, all four containers healthy).

**KaTeX.** `[ \frac{d}{dx}(6x^6)=36x^5 ]` rendered as literal text because nothing in the pipeline knew LaTeX. Added `remark-math` + `rehype-katex` + the stylesheet, plus `apps/web/src/lib/math.ts` rewriting `\[ ... \]` and `\( ... \)` into dollars (markdown eats the backslash; fenced code is left alone so a LaTeX sample still reads as source). Live: one `.katex` node, one `.katex-display`, `annotation` = the original expression, and the display box scrolls instead of widening the transcript.

**Thinking levels.** Seven options ("none" through "max") in a single flex row left `max` outside the drawer on a phone with no way to scroll to it. The row is now a grid of at most four columns. Live with codex GPT-5.6 Luna: 7 tabs, 2 rows, every tab inside the viewport.

**Range tabs.** The control is the shadcn `ToggleGroup` (`variant="outline"`, `spacing={0}`, single-select), the same construction `chat-search.tsx` uses for its scope filters, not a hand-rolled tab row. Four segments measure 213px; the page-title row already holds the menu button, the title and the bell, so the group portals into the header from `sm` up and sits above the first section below it. Both copies drive the same state.

**Notifications moved to the server.** `notifications` table (Prisma model + `crates/wp-db/src/models/notification.rs`), four routes in `crates/wp-api/src/routes/admin/notifications.rs`: list with `unread`, record (folds an identical message inside 3s by incrementing `count`, keeps the newest 100), mark-all-read, clear. Every statement binds `user_id` from the token, so a device signs in and sees the same bell. The client no longer keeps a local list: `notify.ts` posts and invalidates the query, and drops the old `waypoint-notifications` key once on load so a stale browser copy cannot be mistaken for the source of truth.
- **A signed-out toast writes nothing.** `pushNotification` returns before the request when there is no access token, so the failed-login case that used to land in the bell no longer does. Verified: an isolated browser context with no session produced zero `/notifications` requests and zero 401s on that path.
- Live: record 201, repeat 201 `{folded:true}` same id `count:2`, unknown level stored as `info`, missing message 400, read `{marked:4}`, clear `{deleted:4}`, list `{items:[],unread:0}`. A real toast in the browser ("Routing settings saved") turned the bell into `Notifications, 1 unread`, the panel showed the sentence with "just now", and opening it cleared the badge.

**Copy pass.** 26 sentences that explained the product to its own operator cut to one line each, including the four routing strategy descriptions (which ran to four lines and are now "Spread requests across capable accounts in turn, ignoring priority." and three peers).

Gates: `cargo test --workspace` 1,145 passed, clippy clean with `-D warnings`, `bun run check:crates` 532 files / 85,768 lines / 0 failures, `tsc --noEmit` clean, `bun run test` 188 pass, `check:budget` 0 fail.

## Round: two documents, three shadcn primitives, and a health page that knows the difference

**Code blocks.** The chat transcript rendered tool payloads and fenced markdown in a hand-rolled `pre`,
so nothing highlighted, nothing copied, and a long JSON result was an unscrollable wall. The shadcn
`code-block` primitive is installed (`apps/web/src/components/ui/code-block.tsx`) and wired to
`lib/highlighter.tsx`: shiki core with `createJavaScriptRegexEngine` (the WASM engine adds ~1MB to
the bundle for grammar matching a regex engine already does) and one dynamic import per language
(bash, css, diff, html, javascript, json, jsx, markdown, python, sql, tsx, typescript, yaml), so the
first paint of the console still ships no grammars. `components/markdown.tsx` renders every fenced
block through it (language label, copy button), and `pages/QuickChat.tsx` uses it for both halves of a
tool call: the arguments as a wrapped `font-sans` block, the result under a `Result` title with a copy
button.

**Empty.** `ui/empty.tsx` is now the only empty state in the app: 20 call sites, including the ones
inside a sidebar surface, which is where a page-shaped `div` used to look wrong. The bell panel
(`notification-center.tsx`), the assistant settings drawer (`EmptySurface` over memories, skills and
quick answers), the shared `data-table`, the recent-requests table, the routing card, the prompt-cache
card, the aliases section, the tenants card, the token chart, and the Audit, Account, MCP,
ProviderDetail, Personalization, GatewayKey, Quota, Skills, Tasks, Users and Webhooks pages. It is
`flex-1` so it fills a bounded pane instead of floating in the middle of one.

**Range tabs.** The dashboard's usage range was a `ToggleGroup`, which can be cleared by clicking the
active segment. That is a state the analytics endpoint has no answer for (the old component carried a
guard against it). It is now `Tabs` from `@base-ui/react/tabs` via `ui/tabs.tsx`: a controlled
`TabsList` with no `TabsContent`, because the page owns the range and all three consumers (stat strip,
chart, usage tables) read it from there. Four mutually exclusive windows over one dataset are exactly
what a tab strip means, and reselecting the active tab is a no-op by construction. The same primitive
backs Settings, GatewayKeys, Personalization and the assistant settings panel.

**Compare is gone.** `apps/web/src/pages/Compare.tsx` deleted, its route and its app-sidebar entry
removed. The two doc comments that still described it (the pagination note in `data-table.tsx` and the
container-query note in `section.tsx`) were rewritten, because a comment that names a page nobody can
open reads as documentation and is not.

**Chat and console are two documents.** `index.html` loads `src/console.tsx` -> `console-app.tsx`; the
new `chat.html` loads `src/chat.tsx` -> `chat-app.tsx`; `boot.tsx` holds what both entries share
(providers, `PersistGate`). This is a build input, not a route: `vite.config.ts` lists both documents
in `rollupOptions.input`, or the build emits one entry and both pages download the same code. nginx
serves `chat.html` from `location = /chat` and `location /chat/`; the Vite dev server rewrites `/chat`
to `/chat.html`, because the SPA fallback answers `index.html`, boots the console bundle, and hands a
path it does not serve to its catch-all - one redirect into an endless reload. `page-documents.test.ts`
fails the suite if either document starts loading the other's bundle, if a vite input or an nginx block
disappears, or if the two shells start importing each other's pages.

**Health reports Console and Chat.** `/health` answered `api` and `database`, so a broken dashboard
document was invisible while the gateway was fine. It now answers four services, each with its own
90-day history: `console` and `chat` are probed over HTTP against `WEB_ORIGIN` and matched on their
`<title>` marker, because nginx answers a missing `chat.html` with `index.html` and a page that renders
the wrong bundle is indistinguishable from a healthy one by status code. An unanswered probe is
`unknown`, never `down`: an unset `WEB_ORIGIN` says nothing about the page. The page probes ride the
existing 5-minute sample, so a page check costs one request per interval rather than one per page load,
and between samples the stored status is replayed. `is_healthy()` still means api + database only; a
broken dashboard is not a gateway outage. Both implementations moved: `apps/api/src/routes/health.ts`
(extracted from `index.ts`, 537 -> 381 lines) and the Rust port (`wiring/page_probe.rs`,
`wiring/health_history.rs` with two new columns, `routes/health.rs` with a pure `services()` so the
shape is testable without a database, `startup/config.rs` gained `web_origin`).

The Prisma schema and `crates/wp-db/migrations/0001_init.sql` both gained `console_status` and
`chat_status`. The live database could not take `prisma db push` (the schema engine exits `EPERM`), so
the two columns were added to the running `health_checks` table by hand (34,015 rows, both
`text NOT NULL DEFAULT 'unknown'`); the column default is what backfills the history that predates
them.

**The probe origin is port 80, not 3000.** `WEB_ORIGIN` defaulted to `http://web:3000` and both
services recorded `unknown` for every sample: `3000` is the host-side publication (`"3000:80"`),
while nginx listens on `80` inside the network, so the connection was refused and `probePage()`
correctly reported that it could not answer. Verified by running the same fetch from inside the api
container (`ECONNREFUSED`, 0-5ms) and then against `web:80` (`200`, marker matched, 8ms). The default
is now `http://web:80` in `apps/api/src/routes/health.ts`, `docker-compose.yml` and the Rust port's
`wiring/page_probe::DEFAULT_ORIGIN`, with the reason written down at each site. Live check after the
rebuild: `/api/health` reports `api ok`, `database ok`, `console ok`, `chat ok` at 14:45:46Z.

Gates: `cargo test --workspace` 1,159 passed / 0 failed / 1 ignored, clippy clean with `-D warnings`,
`bun run check:crates` 536 files / 86,135 lines / 0 failures, `bun run check:budget` 160 files / 35
allowlisted / 0 fail / 21 warn, `tsc --noEmit` clean in all six workspaces, `bun run test` 193 pass /
0 fail / 18 files.

The images were **not** rebuilt in this round (Docker was unreachable from the session that made these
edits), so nothing here is visible yet: `docker compose up -d --build web api` is the step that makes
it real.

## Round: console and chat are two containers, not two documents in one

The earlier split gave each shell its own document and its own bundle, but both were served by one
nginx process, so a chat change meant restarting the container that also serves the login form and
every `/api` call. They are now **two containers from one image**, differing only in `command`:

| Service | Config | Publishes | Serves |
|---|---|---|---|
| `web` | `nginx/console.conf` | `3000:80` | `index.html`, every proxy, `/chat` forwarded to `web-chat` |
| `web-chat` | `nginx/chat.conf` | `expose: 80` only | `chat.html` for every path |

**One image, because the output is one build.** The dist is identical, so the hashed `/assets` names
are the same and either container can serve them; `image: waypoint-web` on both services means
compose builds once and "which chat build is running" has exactly one answer. nginx chooses a config
with `-c`, which takes a whole **main** config, so `apps/web/nginx/` now holds two main configs plus
the parts they share: `common.conf` (http-level: mime, sendfile, gzip, `resolver 127.0.0.11`),
`api.conf` (every proxied surface, included by `console.conf` only), `console.conf`, `chat.conf`.

**The console is the only origin.** It keeps `/api`, `/v1`, `/v1beta`, `/mcp` and `/cap` and forwards
`/chat` and `/chat/*` to `$chat_upstream = http://web-chat:80` **with the URI unchanged**, so
`chat.conf` needs no knowledge of the prefix: its root location is
`try_files $uri $uri/ /chat.html`. `chat.conf` carries **no `proxy_pass` at all** - a browser session
is one origin, so a second proxy path would be an unexercised route with its own timeouts and its own
502 whenever only one container was up, and publishing its port would invite loading the chat
document from an origin whose `/api` does not exist (a 404 per request instead of an error).

**The Dockerfile now fails the build on a broken config** (`nginx -t` on both, in the runner stage)
and deletes `conf.d/default.conf`, so a container started without a command override fails to start
instead of answering 200 with a blank page.

Verified on the rebuilt stack:

- Both containers up: `waypoint-web-1` (healthy, `0.0.0.0:3000->80`) and `waypoint-web-chat-1`
  (healthy, `80/tcp`), the second created by the same `docker compose up -d --build web web-chat`.
- `GET /` -> `<title>Waypoint</title>` and `<script src="/assets/index-Bh6UDFGz.js">`;
  `GET /chat` -> 200 `<title>Waypoint Chat</title>`; `GET /chat/abc123` -> the same document.
- **The isolation is real, not just two processes**: `docker compose stop web-chat` left `/` at **200**
  and turned `/chat` into **504** (the edge could resolve no upstream); `start web-chat` brought
  `/chat` back to 200.
- Both `nginx -t` runs inside the image succeed for `console.conf` and `chat.conf`, and
  `/etc/nginx/conf.d/` is empty in both containers, so nothing falls back to the default config.
- `/api/health` reports `api ok`, `database ok`, `console ok`, `chat ok` - the probe still goes
  through the edge (`http://web:80`), so it measures the path a browser takes, now across two
  containers.

`apps/web/tests/page-documents.test.ts` was rewritten for the new contract (7 tests): the two
documents still load only their own entry, the vite inputs still both exist, the console container
sets `$chat_upstream` and forwards both `/chat` shapes, the chat container falls back to
`chat.html` and contains **no** `proxy_pass`, and the Dockerfile validates both configs and still
defaults a bare `docker run` to the console.


One measurement note from that check: the sample is throttled to 5 minutes and a sample that lands inside
the deliberate stop records `chat: unknown` (the page then reads "Chat 0.00% / Unknown" until the next
tick). That is the probe telling the truth about a window in which /chat really was down, not a bug -
the row at 15:27:16 is unknown, the row at 15:32:22 is ok, and the page returned to four
"Operational / 100.00%" rows without a restart.

## Round: a deleted page that kept coming back was a cached document, not a stale build - 2026-12-04

Report: the Compare page had already been removed from source, and it still appeared every time the
owner navigated from chat back to console.

**The build was never the problem.** `apps/web/src/pages/Compare.tsx` is deleted, `console-app.tsx`
declares no `console/compare` route, `app-sidebar.tsx` carries no such entry, and the image built at
15:26Z (23:26 local) contains exactly one console entry chunk (`assets/index-Bh6UDFGz.js`) whose only
"Compare" strings are `localeCompare`, a UI-kit `onAfterCompare`, and the roadmap blurb in
`QuickChat.COMING_SOON`. Grepping the **served** bundle is the cheap proof; rebuilding again was never
going to change it.

**The cache was.** Hashed bundles were served `expires 1y` + `Cache-Control: public, immutable`, and
the documents carried **no `Cache-Control` at all** (only `Last-Modified`). A document with a
`Last-Modified` and no explicit freshness is cached **heuristically** (10% of its age), so the
previous `index.html` was re-served, and because it imports the previous hashed bundle, which is
`immutable` in the same cache, the deleted page ran perfectly. Navigating chat to console is a **full
document load** (two containers, two documents), which is exactly when the stale document came back.

Fixed in `apps/web/nginx/console.conf` (`location /`), `apps/web/nginx/chat.conf` (`location /`) and
`apps/web/nginx/api.conf` (`location = /mcp`, which answers the same console document): the document
is `add_header Cache-Control "no-store" always`; the hashed assets stay `public, max-age=31536000,
immutable`.

Verified on the rebuilt stack (`docker compose up -d --build web web-chat`; both containers healthy,
both `nginx -t` runs green inside the image):

- `GET /console`, `/console/providers`, `/`, `/health` and `/mcp` -> `Cache-Control: no-store`, all
  naming `assets/index-CIVGEh1i.js`; `GET /chat` and `/chat/abc` -> `no-store`, naming
  `assets/chat-BqFOE4pO.js`.
- `GET /assets/index-CIVGEh1i.js` -> `public, max-age=31536000, immutable`.
- A fresh console load in the attached browser boots `index-CIVGEh1i.js` with no compare route and no
  console errors; `/chat` boots the chat document with none either.
- `apps/web/tests/page-documents.test.ts` gained a test (8 total): both documents are `no-store`, the
  assets stay immutable, and the `/mcp` exact-match block carries the header too.

One-time cost for whoever already had the page open: the previously cached document has to be dropped
once with a hard reload, because `no-store` cannot retroactively un-cache a response the browser
already holds.



## Round: human check is three options, and the containers are named after their shells - 2026-12-05

Two requests, one round.

**Human check: off, Cap (local or remote), or Turnstile.** It used to be Cap only, enabled whenever
both of `CAP_SITE_KEY` / `CAP_SECRET_KEY` was set. Now `auth.humanCheck` is a `choice` instance
setting with four values and the login form renders whichever one is selected:

- `off`
- `cap-local`: the `cap` + `cap-redis` services in this compose file
- `cap-remote`: another Cap instance, `CAP_REMOTE_URL` plus the same key pair
- `turnstile`: Cloudflare, `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`

The first-boot default follows the keys that are set (Cap keys with `CAP_REMOTE_URL` -> `cap-remote`,
Cap keys alone -> `cap-local`, Turnstile keys alone -> `turnstile`, nothing -> `off`). A stored row
wins over that default, which is the point of moving it into the registry: the mode is a decision the
operator can change from the dashboard instead of a deploy.

Verified live on the rebuilt stack:

- `GET /api/auth/captcha` -> `{"enabled":true,"provider":"cap","siteKey":"22ef54e637",
  "apiEndpoint":"/cap/22ef54e637/","assetsBase":"/cap/assets/","scriptUrl":null,
  "misconfigured":false}` with the `.env` keys that existed before this round, i.e. the same
  behaviour for an existing deployment and no migration step.
- The built console bundle (`assets/index-Dyugm0fL.js`) carries `challenges.cloudflare.com/turnstile`,
  `render=explicit`, `cap-widget`, `assetsBase` and the "switched on but not configured" copy, so
  both providers ship in one bundle and the mode is data, not a build variant.
- `GET /api/settings/instance` without a token is 401, so the new registry row did not make the route
  reachable.
- `/cap/assets/cap_wasm_bg.wasm` still 200 through the proxy, which is what `cap-local` needs.

Design notes worth keeping:

- **Turnstile tokens are single use**, so `apps/web/src/components/turnstile.tsx` renders explicitly
  (`api.js?render=explicit`), keeps the widget id, and calls `reset()` after every submit. The
  script's DOM scan would have mounted nothing, because the widget is created by React after load.
- **Verification fails closed** the way Cap already did: `challenges.cloudflare.com/turnstile/v0/siteverify`
  with form-encoded `secret` + `response`, 10s, and anything other than a JSON `success: true` becomes
  503 `CAPTCHA_UNAVAILABLE`. Cloudflare's `internal-error` / `invalid-input-secret` /
  `missing-input-secret` are instance faults and map to `unavailable`, not `failed`, or a broken
  secret reads as every user failing a captcha.
- **A mode with no keys is a no-op, not a locked door.** `misconfigured` is the only signal, and the
  login form names it ("Human check is switched on but not configured") instead of silently asking for
  nothing. The setting is a choice rather than a free string for the same reason `duration` bounds
  reject: a typo has to be a validation error, not a quietly disabled control.
- `auth.humanCheck` is a `choice` in `services/setting-values.ts` and its options live in
  `services/human-check-config.ts`, so the API and the dashboard select are generated from one list.
  `apps/web/src/pages/Settings.tsx` renders `Select` for a `choice` and `Input` for everything else.

**Containers renamed to match the shells.** `web` / `web-chat` were really `console` / `chat` (two
documents, two containers, AGENTS.md section 10), so the services are now named that: containers
`waypoint-console-1` and `waypoint-chat-1`, `console.depends_on.chat`, `WEB_ORIGIN=http://console:80`,
`set $chat_upstream http://chat:80`. `docker compose up -d --build --remove-orphans` recreated the
stack and `docker compose ps` shows the new names, with all twelve services healthy and `/api/health`
reporting `console: ok` and `chat: ok` (both probes were `unknown` before this round).

## Round: the two shells are two origins, because one origin is one session - 2026-12-05

The ask (YG): "console and chat should be separated literally separate to prevent unauthorized users
to access console through javascript and so on". They were not. Both containers shipped the same
image on the same origin `localhost:3000`: `console.conf` forwarded `/chat` to `web-chat`, and both
documents therefore shared `localStorage`, so the chat bundle could read the dashboard token of
whatever session was signed in on the console, and `/console` was reachable from the chat page by a
plain URL.

Separated by origin, not by route. `chat` now publishes `3100` and answers `chat.html` for everything
under `/chat`; `console` keeps `3000` and no longer knows `/chat` exists. `nginx/api.conf` became
`nginx/proxies.conf` and is included by **both** origins, because chat needs `/api`, `/v1`, `/v1beta`
and `/cap` as much as console does - the login page is shared, and QuickChat calls `/v1` directly.
`chat.conf` answers `location = /` with a 301 to `/chat` (without it the root lands in the fallback
and bounces through `CrossDocument` forever) and **never** serves `index.html`.

Where the other shell lives cannot be a build-time constant, because the same image runs on both
origins and an operator may put them behind different hostnames. So `docker-entrypoint.d/40-document-origins.sh`
writes `origins.js` from `CONSOLE_ORIGIN` / `CHAT_ORIGIN` at container start, and
`apps/web/src/lib/origins.ts` reads it synchronously before the bundle runs. `documentUrl()` hands back
an absolute URL cross-origin and a path otherwise; `homePath()` is the landing route of the shell that
is running (a chat login used to navigate to `/`, i.e. into nothing); `CrossDocument` does the
`location.replace`, because a router push cannot leave an origin. Every cross-shell link is an
absolute URL through `documentUrl` (`app-sidebar` Chat, `chat-sidebar` back-to-console and the brand),
and `nav-secondary` renders a plain `<a href>` for those instead of a router `Link`.

SSO needed the same treatment in the API: one `OIDC_REDIRECT_URI` meant a chat login was completed
back on the console origin, so an SSO-only account (no password) could never sign in to chat at all.
`OIDC_REDIRECT_URI` is now a comma-separated list and `redirectUriFor(config, origin)` picks the entry
for the origin the flow started on, with the first entry as the fallback; `startOidcFlow` and
`completeOidcFlow` both resolve it from the request's `Origin` header (or `X-Forwarded-Host`/`Host`),
so start and callback cannot disagree. That put `oidc.ts` over its 300-line budget, so the config half
moved to `services/oidc-config.ts` (423 lines down from 557) rather than the allowlisted entry growing.

Verified against the running stack (`docker compose up -d --build console chat api`, twelve services
healthy):

- `waypoint-chat-1` publishes `0.0.0.0:3100->80/tcp`, `waypoint-console-1` `0.0.0.0:3000->80/tcp`.
- `:3000/console` answers `200` with `<title>Waypoint</title>` and `assets/index-BtdG8-RZ.js`;
  `:3000/chat` answers the **console** document too - `chat.html` is not served from `:3000` at all.
- `:3100/chat` answers `200` with `<title>Waypoint Chat</title>` and `assets/chat-BdYSqzPS.js`;
  `:3100/console` answers the **chat** document, never `index.html`.
- `:3100/` answers `301`.
- Both origins answer `Cache-Control: no-store` on the document (`location /` in both confs).
- `/origins.js` is generated per container with `console: "http://localhost:3000"`,
  `chat: "http://localhost:3100"`, and **no built bundle contains either literal** (grep over
  `assets/*.js` returned 0 for both), so the image stays origin-agnostic.
- `:3100/api/auth/captcha` returns the same Cap config as `:3000`, and `:3100/api/health` answers:
  both origins carry the proxy surface.
- `/api/health` reports `api: ok`, `database: ok`, `console: ok`, `chat: ok`, each on its own origin
  (`WEB_ORIGIN=http://console:80`, `CHAT_WEB_ORIGIN=http://chat:80/chat`); console and chat history
  both end in `ok`.

The cost is deliberate and stated in AGENTS.md: **one sign-in per shell for the same account**, and a
registered SSO callback URL per origin. What this is not: server-side authorisation. Origin separation
removes the token from the other shell's reach and makes `/console` unreachable from `:3100`; the
permission check on every API route is still what stops a viewer from editing an account, and the
hashed assets stay shared between the two origins because they are just files.

**And the hostnames have to agree, or the split signs people out.** `localhost` and `127.0.0.1` are
two origins to a browser, just like two ports. A deployment that configures
`CONSOLE_ORIGIN=http://localhost:3000` while the operator browses `127.0.0.1:3000` would cross into a
shell with a different `localStorage` and appear logged out - on the one machine this gets developed
on. `alignHost()` in `apps/web/src/lib/origins.ts` therefore keeps the configured port and scheme but
follows the viewer between the loopback spellings, and leaves every other hostname exactly as
configured (two real domains are the operator's decision). Verified in the built image: the loopback
list ships in the shared `Login-*.js` chunk, and `apps/web/tests/document-origins.test.ts` pins the
four cases. Live: `http://127.0.0.1:3100/chat` answers its own login page with
`document.documentElement.dataset.document === "chat"` and an `origins.js` naming both origins.

## Round: three containers for two key spaces, so Cap moved into db 1 - 2026-12-05

The stack ran `postgres`, `redis` and a second Redis container called `cap-redis`, which reads like
three databases of the same kind. It is not: `postgres` is the only store, the gateway's `redis` held
**0 keys** (`dbsize` on a running stack) because it is a lease lock and a pub/sub bus, and
`cap-redis` held Cap's own 16 keys. Two Redis instances for two key spaces was the cost being paid,
not two databases.

**The reduction is `cap-redis` → `redis` db 1, never `postgres` → `redis`.** The gateway's Redis is
deliberately non-durable (`services/redis.ts`: "used for exactly ONE thing here"), and the gateway
itself runs with `REDIS_URL` unset, so it cannot hold `users`/`gateway_keys`/`requests`/32 models.

What changed:

- `redis` now runs `redis-server --appendonly yes --appendfsync everysec` on a new `redis_data`
  volume. The persistence trade is paid for Cap's site keys; the only gateway-side key that survives
  a restart is a lease, and every lease is `PX`-bounded (`services/lease.ts`), so it expires.
- `cap` takes `REDIS_URL: redis://redis:6379/1`; `depends_on` moved from `cap-redis` to `redis`
  (`service_healthy`).
- `cap-redis` and `cap_redis_data` are deleted. 10 containers, down from 11.
- A db index is **not** a security boundary, and the compose comment says so: a `FLUSHALL` by either
  process takes the other down. What it does buy is two namespaces that never appear in each other's
  `SCAN`/`DBSIZE`, which is what keeps `asset:*` and `lease:*` from being confused for one another.

Migration, in the order that does not lose the site key (a full `redis` recreate destroys anything
migrated before it, because there was no AOF yet):

```
docker compose up -d redis                        # new instance, empty, AOF on
docker exec waypoint-cap-redis-1 redis-cli --scan | \
  while IFS= read -r k; do docker exec waypoint-cap-redis-1 \
    redis-cli migrate redis 6379 "" 1 5000 COPY REPLACE KEYS "$k"; done
```

Verified:

- `redis` db 0 `dbsize` = 0, db 1 `dbsize` = 16, source still 16 (the `COPY` option keeps the old
  instance intact until the new one is proven).
- `SMEMBERS keys` on db 1 = `22ef54e637`, and `HKEYS key:22ef54e637` returned `secretHash`, `config`,
  `created`, `name`, `jwtSecret` - the site key and its secret, which is the one thing a merge could
  silently lose.
- `docker compose up -d --force-recreate redis` (a full recreate, not a restart): db 1 still 16 keys,
  `cap` still `healthy`. This is the test that would have caught the old bug.
- `GET :3000/api/auth/captcha` → `{"provider":"cap","siteKey":"22ef54e637","misconfigured":false}`;
  `POST :3000/cap/22ef54e637/challenge` → **200 with a real challenge JWT** (a lost site key answers
  404 "Invalid site key or secret", which is what the earlier non-persistent `cap-redis` did);
  `GET :3000/cap/assets/cap_wasm_bg.wasm` → 200, 22,608 bytes through nginx.
- `docker logs waypoint-api-1` since the recreate: `✅ Connected to Redis`, no reconnect errors.
- `docker compose config --quiet` exits 0; `cap_redis_data` was removed only after all of the above.

What is still true and unchanged: Cap keeps its site keys forever, so the **`docker compose down -v`
that drops `redis_data` still breaks the login page** with the same message. A site key is
configuration, not request state.

## Round: the MCP page is a list of servers, not a table of columns - 2026-12-05

The page rendered seven sortable columns (`Name`, `Transport`, `Endpoint`, `Status`, `Enabled`,
`Model access`, `Actions`) for a thing that has four facts worth scanning: what it is, whether it is
local or remote, its address, and whether it may be used. Sorting a list of two servers was never the
job.

The new shape, one row per server: a transport tile (terminal for local, globe for remote), the name
with its badge, the description under it, the endpoint as a click-to-copy mono line, then the tool
count with its reachability dot, then one switch, then the options menu.

- **Local / Remote, never stdio / http.** Those are the wire protocols. They had already been
  relabelled in the create dialog but the table still printed the stored value, so the same server
  read as "Local" while being added and "stdio" while listed.
- **Arguments and environment variables are repeated rows**, not a space-separated string and a
  `KEY=value` textarea. The old fields made the operator learn two mini-languages to configure one
  server, and both failed silently: a stray space inside a path became two arguments, and a line
  without `=` became nothing. A row can only be wrong in a way the field shows. Environment values
  are masked until the eye is clicked, because they are usually credentials.
- **One switch in the row means `enabled`** (external clients may reach `/mcp/<slug>`). Model access
  is now a switch in the dialog, and the row keeps a `Model` badge so the one security-relevant flag
  stays visible without a column. Two switches side by side was the reason the old table read as a
  settings dump.
- `GET /mcp/check-all` survives as an icon button in the page header; "Check now" moved into each
  row's menu. The app header already prints "MCP Servers", so the page does not repeat it in an
  `<h1>` and the header slot carries Connect.
- `apps/api/src/routes/mcp-schema.ts` is new: `slugSchema`, `serverSchema` and `toRecord` moved out
  of `routes/mcp.ts`, whose allowlist entry records exactly that direction. The move is what keeps
  `check:budget` green while the description rules are added (the file is allowlisted at 381
  non-blank lines and debt may only shrink).
- `apps/api/tests/mcp-schema.test.ts` (5 checks) pins the two decisions that are not mechanics:
  `invocable` defaults to **false** (a model's choice must not spawn a process nobody opted into)
  while `enabled` defaults to true, and a description over 280 characters is rejected.

Verified live after `docker compose up -d --build api console chat`:

- `waypoint-migrate-1` applied the column: "Your database is now in sync with your Prisma schema.
  Done in 135ms"; `information_schema.columns` reports `description | text | YES`.
- The dialog lost every explanatory line it had (the served-at hint, the slug-rename warning, the
  argument and env format notes), and Type now shares a row with Command/URL. Nothing in it explains
  the row UI, because the row UI explains itself.
- Both existing rows kept their status and counts (Filesystem 16 tools, shadcn/ui 7 tools, both
  `ok`, both `invocable`), so the list renders real rows that predate this page.
- The served document loads a fresh `assets/index-*.js` that contains the new copy: "Add argument",
  "Environment variables", "Let models call this server".
- `GET /api/mcp` answers 401 unauthenticated and the API logs no errors on boot.
- `bun run verify`: 231 pass / 0 fail across 21 files; `check:budget` 168 files, 0 fail, 21 warn.

**Not verified: a signed-in visual pass.** The layout was checked as built code and as markup in the
bundle, not in a browser session with credentials; the row at narrow widths and the dialog's
description field have not been seen rendered.

## Round: remote MCP servers can hold credentials, and the dashboard never sees them - 2026-12-05

A remote MCP server behind an API key had exactly one way in: none. The transport sent `Content-Type`,
`Accept`, `MCP-Protocol-Version` and a session id, so every authenticated endpoint answered 401 and the
server read as broken.

**Five shapes, because five is what servers ask for**: bearer token, HTTP basic, a token under a custom
scheme (`Token <value>`), a value sent exactly as typed, and an arbitrary header map. Stored as one
nullable `auth` JSON column, shaped by a zod discriminated union so `basic` cannot be saved without a
password and `bearer` cannot be saved without a token.

**The secret never leaves the server.** `publicServer()` replaces `auth` with an `AuthSummary` (mode,
plus the username or scheme, plus header NAMES) before any response, and the raw row is spread into a
response nowhere. `GET /mcp`, `POST /mcp`, `PATCH /mcp/:id` and `POST /mcp/:id/probe` all go through it.
Without that, `mcp.view` was a credential reader for every remote server, which is the same class of bug
as a secret in a list endpoint.

**The edit form works by difference, not by round-trip.** Because the browser never receives the secret,
the form seeds the non-secret parts and leaves secrets blank; `touched` (a change to any auth control)
decides whether an `auth` field is sent at all, so "save" without touching credentials keeps them, and
`auth: null` is the explicit "forget it" (`Prisma.DbNull`, because a plain `null` is JSON null and leaves
the token in force).

**Precedence is a rule, not a call site.** `mcpRequestHeaders()` spreads credentials FIRST, so a custom
header map cannot override `Content-Type`, `Accept`, `MCP-Protocol-Version` or the session id. An override
breaks streamable HTTP in a way that reads as a broken server.

**Header injection is refused on write.** A header name must be an RFC 7230 token and no value may contain
CR or LF; a violation is a 400 with the offending name, not an escaped header.

**Credentials are validated on both write paths through one function** (`authProblem`), and rejected on a
stdio server (400): a local server receives its secrets through `env`, so an `auth` there would be a
stored token nothing sends.

Verified: `apps/api/tests/mcp-auth.test.ts` (9 checks: per-mode headers, UTF-8 basic auth through Buffer
rather than btoa, garbage-column tolerance, protocol-header precedence, no secret in any summary, CRLF
rejection); `bun run test` 239 pass / 0 fail across 22 files; `check:budget` 171 files, 0 fail, 21 warn;
`cargo test -p wp-db --offline` 104 pass with `auth JSONB` added to the init migration. Live:
`docker compose up -d --build api console chat`, `migrate` reports "in sync", `information_schema`
shows `mcp_servers.auth | jsonb`, `/api/mcp` answers 401 unauthenticated, and the served bundle contains
every new label ("Authentication", "Bearer token", "Basic auth", "Custom prefix", "As entered",
"Headers (JSON)", "Stored. Leave blank to keep.").

**OAuth was deliberately NOT built**, and the reason is the spec, not the effort. Per MCP 2025-11-25
authorization: a client MUST discover the authorization server via `WWW-Authenticate: Bearer
resource_metadata="…"` (or the RFC 9728 well-known URIs), MUST register dynamically, MUST implement PKCE
with `S256` and MUST refuse to proceed when `code_challenge_methods_supported` is absent, MUST send
`resource` (RFC 8707) on both the authorization and token requests, and MUST send
`Authorization: Bearer <token>` on every request with the token never in the query string. That is a
redirect flow with per-origin callback URLs and token refresh, not a field in a dialog. A "Sign in" button
without it would be a control with no reader, and there is no OAuth-protected MCP server here to verify
against. It is the next slice, and it needs a decision on the callback origin.

**Not verified: a signed-in visual pass**, and no live remote server with credentials was called: the two
registered servers are local stdio ones. The header build is proven by unit test, not by a 200 from a
third party.

## Round: OAuth for remote MCP servers, which is a flow and not a field - 2026-12-05

The previous round gave a remote server credentials. OAuth is the case those five modes cannot express: the
token is not something an operator has, it is something a provider issues after a redirect.

Built against MCP 2025-11-25 `basic/authorization` (read through Context7 rather than from memory), which
defers to RFC 9728 (protected resource metadata), RFC 8414 (authorization server metadata), RFC 7591
(dynamic client registration) and RFC 8707 (resource indicators). What that turned into:

- **Discovery is two documents, in a fixed order.** The 401's `WWW-Authenticate: Bearer
  resource_metadata="…"` names the protected-resource document; when it is absent the client must fall back
  to the well-known URI derived from the MCP endpoint's PATH first, then the origin root. Both are
  implemented (`protectedResourceCandidates`), and the header parser is hand-written because a URL can
  contain a comma and a naive split truncates exactly the value being looked for.
- **PKCE S256 is a gate, not a preference.** A provider whose metadata omits
  `code_challenge_methods_supported`, or lists only `plain`, is refused with a message saying so. Continuing
  would look like it worked.
- **`resource` is sent on both requests.** Canonical form (scheme, host, path; no query, no fragment) per
  RFC 8707, on the authorization request and again on the code exchange and the refresh.
- **The client is registered, not assumed.** `registration_endpoint` → RFC 7591 POST with
  `token_endpoint_auth_method` chosen from what the provider advertises (`client_secret_post` when allowed,
  otherwise `none`).
- **The pending flow is a database row** (`mcp_oauth_states`), like `OidcState`, because the callback can
  land on another replica. It is deleted on first use whether or not the exchange succeeds, so a replayed
  state finds nothing to redeem.
- **Refresh is lazy.** `outboundHeaders()` is the single outbound choke point, so that is where an expiring
  OAuth token is refreshed (60s leeway, absolute `expiresAt` in epoch ms). A failed refresh returns the
  expired token rather than throwing, so the failure is a visible 401, not a broken chat turn.
- **The callback is unauthenticated by design.** The browser arrives with no dashboard session; what
  authenticates it is the single-use state row. It always answers with a redirect into the dashboard and
  carries a short reason CODE, never the provider's message, because that lands in a URL.
- **The token still never reaches the browser.** `describeAuth` reports mode `oauth` plus the authorization
  server's host.

Verified live (no external provider exists here, so this is the paths, not a real grant):

- `migrate` applied the new table; `\d mcp_oauth_states` shows the 14 columns including `code_verifier`,
  `resource`, `token_endpoint`, `client_id`, `client_secret`.
- `GET /api/mcp/oauth/callback?state=abc` → 302 `…/console/mcp?oauth=error&reason=missing_code`.
- `GET …/callback?state=nope&code=x` → 302 `…?oauth=error&reason=bad_state` (the state row is the check, not
  the code).
- `GET …/callback?error=access_denied&state=nope` → 302 `…?oauth=denied`.
- `POST /api/mcp/x/oauth/start` unauthenticated → 401; route order is proven by the callback reaching the
  OAuth router rather than the public `/:slug` proxy (which would have answered 406).
- `CONSOLE_ORIGIN=http://localhost:3000` inside the api container, so the callback URL is the operator's
  origin and not the container's.
- Served bundle contains "OAuth sign-in", "Save and sign in", "Reconnect", "MCP server connected",
  "Sign-in was cancelled", "That sign-in expired. Start it again.".
- `apps/api/tests/mcp-oauth.test.ts` (11 checks: canonical resource, both well-known orders, the comma in a
  URL, PKCE refusal, endpoint presence, registration nullability, challenge = sha256(verifier)).
- `bun run test` 250 pass / 0 fail across 23 files; `check:budget` 175 files, 0 fail; `cargo test -p wp-db
  --offline` 104 pass after adding the table to the port's snapshot (31 tables, 52 indexes).

**Not verified: a real authorization server.** Discovery, registration and the code exchange are exercised by
unit test on their pure parts and by the callback's error paths, but no provider was contacted. The first
real integration will be the first time the DCR request and the token response are read from a live server.
Also not verified: a signed-in visual pass of the dialog's OAuth mode.

## Round: the tool count opens a sheet, a drawer on a phone - 2026-12-05

The list row said "16 tools" as text. The number was the single most interesting fact on the row and it
was unclickable, and what those tools ARE lived nowhere: the count came from the health check and the
definitions were only ever assembled for the model, prefixed with `mcp__<slug>__` and stripped of anything
a human would read.

- **New route `GET /mcp/:id/tools`** (`mcp.view`) does the real `initialize` + `tools/list` round trip and
  passes `inputSchema` through untouched. It is a separate call from the list because listing tools can
  spawn a process, and the list must stay fast; the count in the row remains the cached health result. The
  three failure shapes are distinct 502s (`HANDSHAKE_FAILED`, `TOOLS_FAILED`, `UNREACHABLE`) rather than an
  empty array, because an empty sheet reads as "this server has no tools".
- **The sheet is the project's existing `ResponsiveDialog`**, which is Base UI `Drawer` below 768px and
  `Dialog` above it. Snap points are `[0.5, 0.92]`: half height to scan tool names, near-full to read a
  long description. No new primitive was written and nothing was forked - the drawer's swipe handle, its
  backdrop-dismiss gesture and its snap points are exactly the parts a hand-rolled "panel" would have lost.
- **Parameter chips are summarised, not dumped.** `toolParams()` reads `properties` + `required` and
  renders `name: type`, with arrays as `string[]`, enums as `"read" | "write"`, required ones as secondary
  badges. It is depth-limited: a schema is untrusted input from a remote server, and a 40-deep `items`
  chain must not reach the renderer.
- **The count is the trigger.** On an `ok` row the counter is a button; an unreachable server keeps a plain
  label, because there is nothing to open and a dead button is worse than no button.
- Tool rows are fetched only when the sheet opens (`enabled: open`, `retry: false`), so a page full of rows
  spawns nothing until asked, and a failing server reports its message instead of retrying a ladder.

Verified live, inside the `api` container so the real spawn path runs (the host cannot: the Filesystem
server's argument is a container path, `docker exec` of a host-run script failed with "None of the
specified directories are accessible", which is the correct failure and not a bug):

```
filesystem: init=ok list=16 tools
  read_file        path: string, tail: integer, head: integer
  read_text_file   path: string, tail: integer, head: integer
shadcn-ui:  init=ok list=7 tools
  list_items_in_registries   registries: array, types: array, limit: number, offset: number
```

Also: `GET /api/mcp/x/tools` unauthenticated → 401; the OAuth callback still 302s after the router moved to
`routes/mcp-detail.ts`; the console bundle carries "Asking the server what it can do", "Could not list
tools", "This server advertises no tools." and "no arguments"; the drawer itself ships in the shared chunk
(`Login-*.js` has `drawer-swipe-handle`/`drawer-viewport`, the CSS has `--drawer-swipe-progress` and
`--drawer-snap-point-offset`). `apps/web/tests/mcp-tools.test.ts` (6 checks) pins the summariser.
`bun run verify` 256 pass / 0 fail across 24 files; `check:budget` 175 files, 0 fail.

**Not verified: a visual pass at a phone width**, so the snap points are proven wired, not proven pleasant.
Also noticed and left alone: `hooks/use-mobile.ts` and `use-mobile.tsx` are byte-identical duplicates;
`.ts` wins resolution, so the drawer's branch is correct either way.

## Round: the phone row gave the name back, and the refresh moved beside the bell - 2026-12-05

Two things the first screenshot of the real MCP page showed that the markup review had not.

- **The name was cut to "F..." at phone width.** The badges are `shrink-0` and inline, so at ~360px of
  row they won over the only thing that identifies the row. They now sit in a group with
  `basis-full @[26rem]/row:basis-auto`: their own line below 26rem of ROW width, inline above it. No
  duplication and no conditional rendering, so the DOM still reads name, badges, endpoint.
- **The tool count drops the word "tools" below 22rem**, keeping the dot and the number, which is what
  buys the name its last ~30px. The suffix uses `hidden @[22rem]/row:inline`, so it is a CSS decision
  rather than a second render path.
- **The refresh moved to the right of Connect**, i.e. immediately left of the notification bell, where
  the header's always-present controls live. The slot already sits there, so this is a reorder, not a
  second slot.

Both breakpoints are CONTAINER queries, not viewport ones: the same row is in a narrow pane with the
sidebar open and a wide one with it collapsed at the same window size, which is the rule `section.tsx`
already sets for this app.

Verified as built: the served bundle carries `@container/row`, `@[22rem]/row:inline` and
`@[26rem]/row:basis-auto`, and the compiled CSS contains
`@container row (min-width:26rem){…flex-basis:auto}` and
`@container row (min-width:22rem){…display:inline}` - a variant that silently failed to compile would
render as "badges always inline", which is the bug being fixed.

**Not verified: pixels on a phone.** The rules are proven present and correct; whether 26rem is the right
stop is a judgement that needs the device.

## Round: the MCP form became a drawer, and quota became cards - 2026-12-05

**The MCP server form is a responsive shell.** It was a `Dialog` at every width, which on a phone floated
a card over a screen it could fill and put the Connect button in a thumb-hostile corner. It is now
`ResponsiveDialog` - Base UI `Drawer` below `md`, `Dialog` above - with `snapPoints={[0.92]}`: a form this
long opens near-full, scrolls its own body, and keeps its footer reachable. One padding rule makes the two
shells agree: the scroller is `px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0`, because the drawer's content has no
padding while the dialog's has `p-4`, and `DialogFooter` bleeds to the content edge (`-mx-4`) while
`DrawerFooter` does not.

**The tools drawer title is centred**, matching its already-centred count. `justify-center md:justify-start`
rather than a second copy of the shell rule: the shell switch IS the `md` breakpoint.

**Quota lost its second headline and its table.** Three separate complaints, one cause: the page said the
same thing twice and then made the reader assemble the answer from a row.

- The in-page `Subscription Quota` heading and its lede are gone. The app header already prints "Quota".
- Refresh is now an icon-only ghost button in the header slot, immediately left of the notification bell,
  exactly as on the MCP page (where it is the rightmost control in that slot).
- `Copy quota snapshot` is removed from every quota card.
- The usage table is cards. Cost, requests and the token split are four facts about ONE provider, so a
  seven-column table asked the reader to hold a row in their head to answer "what did this one cost".
  Each card has the provider's logo (`ProviderTile`), the cost as the figure, `N requests` under the name,
  and a divided block of input/output/cache-read/cache-write - the same anatomy as the quota cards beside
  it, so the page has one card language instead of a grid and a table.
- Sortable headers went with the table; cards are ordered by cost, descending, which is the only ordering
  this page ever needed (the expensive one first).
- The `All time · 1,094 requests · $2.23 · 42 unpriced` line is gone, and its two surviving facts moved
  onto the card where the number they qualify is: `N requests` under the name, `N unpriced` (or
  `all priced`) under the cost.

Verified as built (`assets/index-B4KdqLgt.js`): present - `Refresh quota`, `all priced`, `Cache read`,
`justify-center gap-2 md:justify-start`; absent - `Copy quota snapshot`, `Subscription Quota`, `All time ·`,
`Quota JSON copied`, `publish no remaining-allowance API`. `bun run lint` clean in six workspaces,
`bun run test` 256 pass / 0 fail, `check:budget` 176 files 0 fail. Console and chat rebuilt.

**Not verified: a signed-in visual pass** of the drawer form or the quota cards. The claim is that the
pieces are wired and the removed copy is gone from the served bundle, not that the result looks right.

## Round: the catalogue fits a phone, and aliases moved into a sheet - 2026-12-05

**The catalogue page had a table that only worked on a desktop.** Eight columns behind a 900px floor: on a
phone you saw the model and the provider, and price in, price out, the cache rates and every capability icon
scrolled off the side - i.e. everything that differs between two models. It is now one row per model, two
lines, no horizontal scroll:

```
[logo] Beam Contributor                      [switch]
       beam-contributor · OpenCode Go · in $0.00 out $0.00 · 🧠 🛠
```

- The provider joins the identity line only at `@[26rem]/model` of ROW width; below that it moves to the
  facts line. Cache rates appear at `@[32rem]/model`. Container queries, because the same row is narrow
  beside an open sidebar and wide beside a collapsed one at the same window size.
- The id is a copy button rather than text with a hover-only icon: on a touch screen there is no hover, so
  the copy affordance was unreachable.
- Pagination moved into the list (25 per page, prev/next, "Page 1 of 10") because the catalogue is 230
  models and rendering all of them buried the aliases below.
- **Sorting was dropped with the table.** The useful order is "the one I am looking for", which the search
  box and the provider filter already answer; two sortable headers were doing less than they cost.

**The page header was crushed on a phone.** The search box plus the provider select were wider than the
header, and the flexbox resolved that by shrinking the page name to "M...". Both controls now live in the
BODY below `sm` and portal into the header above it: same component, same state, two mounts. The section
description ("Every model this gateway can route...") is gone - three lines above the list it describes.

**Aliases are rows plus a sheet.** The old layout was a grid of live inputs per alias, four fields stacked
per row on a phone with no visible boundary between records. Now each row is read-only (alias → target,
provider badge, enabled switch, edit, delete) and the editor is a `ResponsiveDialog`: a drawer at its own
content height on a phone (three fields are shorter than half a screen, so snap points would only be a second
place for the same form to sit), a dialog on a desktop, seeded on mount and keyed by row index so opening a
different alias cannot show the previous one's values. The whole-array PUT is unchanged, so the sheet edits
a draft and the section still says "Unsaved changes" until Save.

Verified as built (`assets/index-CUxuRaWX.js`): present `Search models`, `Add alias`, `Unsaved changes`,
`no target`, `Pin to provider`, `Apply`, `cache`; absent `A stable name for a model`, `An alias cannot
shadow`, `Every model this gateway can route`, `Copy model ID`. `bun run lint` clean in six workspaces,
`bun run test` 256 pass / 0 fail, `check:budget` 176 files 0 fail; console and chat rebuilt.

**Not verified: a visual pass**, and note that `apps/web/src` is outside `check:budget`'s scan roots (only
`apps/web/tests` is scanned), so the file budgets say nothing about these files.

## Round: quota and usage cards lost their empty space - 2026-12-05

The usage card stacked four `label ....... value` rows to say four numbers, two of which were usually "-",
so a provider that reports no cache figures still reserved a third of the card for them. The quota card
carried the component's default spacing plus its own, and the gap between the account name and the first bar
was the largest thing on it.

- **Usage is one line, built from the data.** `in 12.4K · out 3.2K · cache r 1.2K · cache w 640` wraps as
  needed in a single bordered strip. `cache r` / `cache w` are only rendered when the provider reported
  non-zero values, so the card's height follows its content instead of the worst case. Cost stays the
  figure in the corner with `N requests` under the name and `N unpriced` / `all priced` under the cost.
- **Quota cards use the component's own compact size** (`<Card size="sm">`, i.e. 12px spacing instead of
  16) rather than hand-padding a `p-0` content box, the window block went from `px-4 py-3` to
  `px-3 py-2.5`, the label-to-bar gap from `mb-3` to `mb-2`, and the amounts line from `mt-2` to `mt-1.5`.
- **Both cards are `pb-0`**: their content block is the last thing in them, so the card's own bottom padding
  left an empty strip under the divider that read as a missing row.

Net effect per quota card: roughly 25px shorter at two windows; per usage card: one ~28px line instead of
four ~36px rows.

Verified as built (`assets/index-AzJ5ezHZ.js`): `cache r`, `cache w`, `all priced` and `requests` present, so
the new line and its conditional stats compiled. `bun run lint` clean in six workspaces, `bun run test`
256 pass / 0 fail; console and chat rebuilt.

**Not verified: a visual pass.** These are spacing numbers; whether 2.5 and 2 are the right gaps is a
judgement that needs the screen.

## Round: the catalogue's figures became chips, and thinking levels came back - 2026-12-05

The row's second line was `beam-contributor ⧉ · OpenCode Go in Free out Free`: four facts and three separators,
all in the same muted 12px, so a rate and a provider name read as one sentence and the eye had nowhere to
land. Cache rates were hidden entirely under 32rem - the width where they were least discoverable - and
`reasoning: true` was the only trace of thinking, which says a model thinks but not what a caller may ask
for.

- **Every rate is its own chip**: muted uppercase label, foreground `tabular-nums` value, same shape for
  `in`, `out` and `cache read / write`. Comparing two models is now comparing the same positions instead
  of re-reading a string, and the chips wrap rather than being cut.
- **All four rates show at every width**, including the cache pair that used to be `hidden @[32rem]`.
- **Thinking levels are back, from the catalog and filtered to what works.** `POST /v1/chat/completions`
  accepts `reasoning_effort: low|medium|high|max`; models.dev advertises a wider set (`none`, `xhigh`,
  `default`) plus two mechanisms that carry no levels at all (`toggle`, `budget_tokens`). The new
  `services/model-thinking.ts` reads `reasoning_options`, keeps only `effort` values the gateway forwards,
  dedupes and orders them weakest-first. The row renders `THINKING low · medium · high`.
- A model that reasons WITHOUT levels keeps the plain brain icon: all three cases (toggle, budget-only,
  every level filtered out) answer `[]`, and the `reasoning` flag is what distinguishes them from a model
  that does not reason at all.

Verified against the real catalog inside the `api` container:

```
catalog entries: 230 | with usable levels: 151
  gpt-5.6-luna      levels=["low","medium","high","max"]
  openai/gpt-oss-120b levels=["low","medium","high"]  pricing={"prompt":"0.33",...}
reasoning models with NO levels: 58  e.g. hungerg-free, iceman-contributor-free, longcat-2.0
```

`apps/api/tests/model-thinking.test.ts` (7 checks) pins the filter: `xhigh`/`none`/`default` dropped, order
weakest-first, duplicates collapsed, toggle/budget/garbage yielding `[]`, and the forwarding list matching
the chat route's enum. The browser bundle carries `thinking`, `Accepts reasoning_effort` and the cache chip's
tooltip. `bun run test` 263 pass / 0 fail across 25 files, `check:budget` 178 files 0 fail; api, console and
chat rebuilt.

**Not verified: a visual pass.** The chips are proven present and the data is proven correct; whether 10px
uppercase labels read as intended at arm's length is a judgement for the screen.

## Round: the shells answer at their own root, with no path prefix - 2026-12-05

`/console/...` and `/chat/...` were a way to share ONE origin. They are two hostnames now, so a prefix is a
segment with nothing to disambiguate: each shell owns `/` of its own origin and every page moved up a level
(`/providers`, `/models`, `/mcp`, `/tasks`, `/settings/instructions`, ...).

- **`/console/*` and `/chat/*` survive as client-side redirects**, not as second live addresses. Two URLs
  for one page is how a link gets shared, cached and bookmarked and then outlives the decision to move.
- **The dev server is the one place the prefix still exists.** `bun run dev:web` serves both documents from
  one port, where only one of them can own `/`, so the chat bundle mounts with `basename="/chat"`.
  `devBasename()` in `lib/origins.ts` is that constant and `documentUrl()` applies it to cross-shell links,
  so the router and the links cannot disagree; production passes no basename at all.
- **The health probe asks each origin for `/`** (`WEB_ORIGIN` / `CHAT_WEB_ORIGIN`), which is why the
  document `<title>` markers are now the only thing telling the two apart over HTTP - a swapped port would
  read as healthy otherwise.
- **The MCP OAuth callback returns to `/mcp?oauth=…`**, not `/console/mcp`.
- **`chat.conf` no longer redirects `/` to `/chat`.** That 301 existed because `/` was not a chat route; it
  is now the chat route, and a redirect there would bounce once per load.

Verified on the running stack after `docker compose up -d --build api console chat`:

```
:3000/            <title>Waypoint</title>        :3100/    <title>Waypoint Chat</title>, no Location
:3000/providers   200                            :3100/chat 200 (SPA redirects)
:3000/mcp         200    :3000/console 200
/api/health       console ok · chat ok (both probed at /)
/api/mcp/oauth/callback → Location: http://localhost:3000/mcp?oauth=error&reason=missing_code
```

`apps/web/tests/page-documents.test.ts` updated with two guards that would have caught the obvious
mistakes: neither nginx conf may `return 301 /chat` or declare `location = /`, and the console mounts at
`/` with `/console/*` as the only `/console` route. `bun run lint` clean in six workspaces, `bun run test`
264 pass / 0 fail across 25 files, `check:budget` 178 files 0 fail.

**Not verified: a signed-in click-through.** The redirects are client-side, so `curl` proves the documents
answer and the route table contains the redirect; it does not prove a click from `/console/settings` lands
on `/settings`.

## Round: a theme control in the account menu, and About stops the sidebar - 2026-12-05

- **`next-themes` is mounted at the root of BOTH documents**, with `attribute="class"`,
  `defaultTheme="dark"` and `enableSystem`. The class it toggles is the one `index.css` matches
  (`@custom-variant dark (&:is(.dark *))`), and both documents already carry `class="dark"` on `<html>`,
  so the first paint is dark and the provider only has to keep it right afterwards - no light flash for
  someone who chose dark. It sits OUTSIDE `PersistGate`: the theme is not redux state, and waiting for a
  store rehydration to decide a colour is a flash for nothing.
- **Three buttons under Notifications in the account menu**: a monitor (System), a sun (Light), a moon
  (Dark), as a segmented group with `aria-pressed` on the active one. Buttons rather than menu items
  because a menu item closes the menu, and choosing a theme is the one setting you want to try twice.
  A plain `<div>` rather than a `DropdownMenuLabel` - that component throws outside a group, and this row
  is inside one already.
- **Opening About Waypoint closes the mobile sidebar - and the dialog now survives that.** The sidebar is a
  full-screen sheet below `md`, so leaving it open put the dialog on top of the menu that opened it. The
  first attempt closed the sheet and broke the dialog with it: the `AboutDialog` and its `open` state lived
  INSIDE `AppSidebar`, and on a phone the whole sidebar unmounts when the sheet closes, so the click that
  opened the dialog also destroyed it. It then reappeared as soon as the sidebar did, because the state came
  back with it. The state and the dialog moved UP into `ConsoleLayout`, and `AppSidebar` takes an
  `onOpenAbout` callback; `setOpenMobile(false)` stays where the click happens. The dialog's lifetime is now
  independent of the sheet it was opened from.

Verified as built: the shared chunk (`Login-*.js`, loaded by both origins) carries `System theme`,
`setTheme` and `next-themes`; `<html lang="en" class="dark">` is still the document default. `bun run lint`
clean in six workspaces, `bun run test` 264 pass / 0 fail; console and chat rebuilt.

**One consequence worth knowing:** the theme is stored in `localStorage`, which is per ORIGIN, so console and
chat keep separate choices - the same reason they keep separate sessions.

**Not verified: a visual pass.** In particular, whether Base UI's menu stays open while the three buttons are
clicked (it should - they are not menu items) is something only a browser can confirm.

## Round: the console link follows the domain, and stops appearing for chat-only roles - 2026-12-05

Four things, all of them the same shape: something was hardcoded for the developer's machine or for a
full-access account, and the deployed case is neither.

- **The theme row's icon was muted.** `text-muted-foreground` on the `SunMoon` icon made the row read as a
  disabled item next to five normal ones; the other rows' icons inherit the item's foreground, so this one
  does now too.
- **"Back to Console" is hidden for an account that cannot use the console.** There is no single console
  permission - the dashboard, providers, models, quota, MCP and users pages are gated separately - so the
  link is shown when the role holds ANY of `usage.view`, `accounts.view`, `models.view`, `quota.view`,
  `mcp.view`, `users.view` (or `*`). A chat-only role used to be offered a link to a dashboard whose every
  request would answer 403.
- **Cross-shell links derive the sibling subdomain instead of trusting the compose default.**
  `CONSOLE_ORIGIN` / `CHAT_ORIGIN` default to `http://localhost:3000` / `:3100`; a deployment on
  `console.wincs.dev` + `chat.wincs.dev` that never overrode them sent every cross-shell link to the
  visitor's own loopback. `siblingOrigin()` swaps the first label of the hostname - only when that label is one this app
  uses (`waypoint`, `console`, `chat`) and there are at least three labels - and `originOf()` prefers a
  configured origin only when it belongs to the same world as the page (both loopback, or both not). A
  custom domain has no derivable sibling and still comes from configuration.

  **`waypoint` is the console's label, not `console`.** This deployment serves the dashboard on
  `waypoint.wincs.dev` and chat on `chat.wincs.dev`, so deriving `console.<domain>` from `chat.<domain>`
  produced a hostname that answers nothing. `console` is still accepted as an INCOMING label (a
  `console./chat.` deployment derives its chat host correctly), it is just not what the console is called
  by default; a deployment that keeps `console.` for the dashboard sets `CONSOLE_ORIGIN`, because from
  `chat.example.com` there is no way to tell which of the two the other host is.
- **The MCP OAuth callback follows the request's origin, not a placeholder.** `addressUrl` is now
  `callbackUrl(env, requestOrigin)` in `services/mcp-oauth-urls.ts`: explicit `MCP_OAUTH_REDIRECT_URI`, then
  the request's `Host` + `X-Forwarded-Proto`, then `CONSOLE_ORIGIN`, then localhost. The same origin is used
  for the post-callback redirect into `/mcp?oauth=…`.
- **nginx now preserves the scheme chain.** TLS is usually terminated in front of these containers, where
  `proxy_set_header X-Forwarded-Proto $scheme` reports `http`; `common.conf` maps
  `$http_x_forwarded_proto → $waypoint_proto` with `$scheme` as the fallback, and every proxy block forwards
  that. Without it the derived callback was `http://console.wincs.dev/...`, which most authorization servers
  refuse.

Verified on the running stack:

```
curl -H "Host: console.wincs.dev" -H "X-Forwarded-Proto: https" /api/mcp/oauth/callback?state=x
  → Location: https://console.wincs.dev/mcp?oauth=error&reason=missing_code
curl (no forwarded proto, Host: localhost)
  → Location: http://localhost/mcp?oauth=error&reason=missing_code
```

`apps/web/tests/document-origins.test.ts` gained four `siblingOrigin` cases (label swap, port kept,
localhost/IP/bare-domain refused, first label must be one of the two);
`apps/api/tests/mcp-oauth-urls.test.ts` (9 checks) pins the callback precedence and the redirect target.
`bun run lint` clean in six workspaces, `bun run test` 277 pass / 0 fail across 26 files, `check:budget`
180 files 0 fail; api, console and chat rebuilt.

## Round: logos without a tile, prices that say what they are, and no "unknown" provider - 2026-12-05

- **`ProviderTile` gained a `bare` mode**: the mark at one size up, with no tinted square
  behind it. The tile exists to give mono artwork a hue so a long list is scannable by colour; on a card
  that already has its own surface it was a second background behind a logo, reading as a badge nobody
  asked for. The quota cards and the usage cards use it; lists keep the tile.
- **The price chips spell their labels out.** The first version fitted four rates on one line by
  abbreviating - `IN`, `OUT`, `CACHE $0.02 / $0.25` - which failed twice: `IN`/`OUT` mean nothing alone,
  and one `CACHE` chip holding two rates asked the reader to remember the order. Now
  `Input $0.15 · Output $0.75 · Cache read $0.003 · Cache write $0.019`, wrapping to a second line when the
  row is narrow, which is cheaper than a misread rate. The thinking chip lost its uppercase tracking at
  the same time, so every chip on the row is typeset the same way.
- **The usage card's figures are a two-column grid**, label over number
  (`Input 12.4K`, `Output 3.2K`, `Cache read …`, `Cache write …`), instead of one run of
  `in 12.4K · out 3.2K` with dots between them. A labelled column is read at a glance and compared down the
  grid, and the figure is what the eye lands on first. A provider that reports no cache fills two cells
  instead of four, so cards in a row keep the same shape.
- **The Providers page lost its heading, lede and "5 of 11 connected" tally.** The app header already
  says "Providers", the grid is the page, and a filled dot needs no sentence to explain it - the count
  restated what the grid already shows.
- **The Models page's pricing note is gone** - "Prices come from models.dev, USD per 1M tokens. Switching a
  model off removes it from `/v1/models` and every listing surface...". It restated what the `-` in a price
  chip and the switch beside each row already say, and a permanent paragraph at the foot of a page reads as
  something to act on. `SectionNote` is no longer imported there.
- **Two "import from the provider API" strings left the Models card** - the empty-state card
  description and the Empty block's "Click import to fetch from <provider> API." They described half the
  pipeline: a sync reads the provider's `/models`, then resolves each id against the models.dev snapshot
  (exact row -> an alias of the id -> the provider's own metadata, the last two writing a `ModelPrice` row
  with `source: provider` / `models.dev:alias`). `N models available` still shows once there are models.
- **The provider page's "N models skipped" panel is gone** - the count, the two-reason
  explanation, the named ids, the snapshot date and the in-panel "Refresh prices" button. It reported a
  sync's leftovers on a page whose job is the models that ARE routable: `whisper-large-v3` and the three
  `canopylabs/*` speech models were listed there with "no catalog entry, and the provider gives no display
  name", which is the gateway correctly refusing them rather than a fault to act on. The sync endpoint still
  returns `skippedModels` / `priceSnapshot` in its response (useful from `curl`, and the panel was the only
  reader); only the dashboard surface is removed. `useSyncPrices` is no longer imported here.
- **`provider: "unknown"` is not a provider, and no longer appears as one.** It is what `recordRequest`
  writes when nothing resolved a provider - an aborted request that never reached one (two rows in this
  database, from a `client_abort` in September). It was becoming a **usage card on the quota page** and a
  row in the recent-requests table, i.e. a claim that the gateway serves that provider, when the gateway
  would answer the same request with "invalid provider" today.
  - The quota route filters it out of `getProviderUsage` (`routes/quota.ts`), so no card appears for it.
  - The recent-requests table filters it client-side. The row is NOT deleted: `requests` is the evidence
    log, and the filter is about a column that names a provider.
  - The catalogue never had the problem - its providers come from account rows, which are registry ids -
    but the definition now lives in a comment where the next reader will look.

Verified on the running stack:

```
getProviderUsage(["unknown","groq","mistral"]) → opencode_zen, opencode_go, groq, codex, mistral, unknown
route filter (what the page receives)         → opencode_zen, opencode_go, groq, codex, mistral
bundle: "Cache read" ×2, "Cache write" ×2, `bare` prop present
```

`bun run lint` clean in six workspaces, `bun run test` 278 pass / 0 fail, `check:budget` 180 files 0 fail;
api, console and chat rebuilt. The budget ratchet forced the quota filter into the ROUTE rather than the
service (both `services/quota.ts` and `services/analytics.ts` are allowlisted at their current size).

**Not verified: a visual pass.** Whether four spelled-out chips wrap acceptably at 390px is the one thing
this round asks the screen.

## Round: the prompt cache is gone, and it never fired once - 2026-12-05

The question was "is this necessary or can it be removed", so the first thing checked was whether it had
ever been used.

```
prompt_cache_entries:            0 rows · 0 hits · $0.00 saved · last hit: never
requests outcome = 'cache_hit':  0
request_bodies with "temperature":0:  0
```

Zero. Not "low" - zero, across ~1,100 requests. The trigger is deliberately narrow (an **explicit**
`temperature: 0` with a byte-identical body, never the agent loop, never web search) and streaming chat
almost never sends it, so the feature was correct and unused at the same time. That made it a surface to
maintain with no return: 321 lines of service, a `/cache` route, a 138-line Dashboard card that read
"0 hits · $0.00 saved" on every visit, a table, and an invariant set (empty answers never stored, `hits` not
reset on re-store, the store write not awaited) that had to stay correct for a feature nobody exercised.

**Removed, in full:**

- `apps/api/src/services/prompt-cache.ts` (321 lines: `cacheKeyFor`, `lookupCache`, `storeCache`,
  `promptTextFor`, the counters, the sweep, the overview).
- `apps/api/src/routes/cache.ts` and its `/cache` mount; `cacheEntries` / `cacheHits` left `/healthz`.
- The lookup and store on both request paths in `services/provider.ts`, the `cache_hit` outcome, and the
  `replayCached` generator that rebuilt a stream from a stored answer.
- `apps/web/src/components/prompt-cache-card.tsx` and its slot on the Dashboard.
- `PromptCacheEntry` from `schema.prisma` and `prompt_cache_entries` + its four indexes from the Rust
  port's snapshot (now 30 tables, 48 indexes).
- The four `cacheKeyFor` / `promptTextFor` tests (278 -> 274 passing).

**What was kept on purpose:** the words "prompt cache" still appear in `provider.ts` and `packages/types`
for **OpenCode's own session keyed per caller** - that is the provider's server-side cache, not ours, and
removing the comment would invite deleting the field that makes it work.

Verified: `cargo test -p wp-db --offline` 104 pass with the table removed from the snapshot; `bun run lint`
clean in six workspaces; `bun run test` 274 pass / 0 fail across 26 files; `check:budget` unchanged at
0 fail (both `services/provider.ts` and `apps/api/src/index.ts` shrank). After the rebuild,
`information_schema.tables` has no `prompt_cache_entries`: `db push` drops it on container start.

**The honest note:** this removes the only mechanism that turned a repeated deterministic call into a
database read. If an eval or classifier workload at `temperature: 0` ever appears, the savings it would
have produced is upstream money and latency - and the code, if wanted back, is a `git revert` away rather
than a rewrite.

## Round: Settings stopped explaining itself - 2026-12-05

The page had a heading nobody needed, a lede above the tabs, a duplicate heading and paragraph inside two of
the four tabs, and a description string under every one of the twenty-odd settings. Same pass as Quota,
Providers, Models and the MCP page: the app header names the page, the tab names the group, and the field
label names the setting.

| removed | why |
|---|---|
| `<h2>Instance settings</h2>` + its paragraph | the app header says "Settings"; the paragraph explained the registry's own mechanics (a default has no stored row) to someone who is not editing the registry |
| `Routing` heading + "Which account pays for a request…" | the tab is called Routing, and the card below says it again |
| `Budgets` heading + "Every spend cap in force…" | same |
| `CardDescription>{row.description}` on every setting card | twenty explanations turned a form into prose. The registry string is now the card title's `title` attribute - still in the DOM, not in the reading path |
| `Legal` heading + its six-line paragraph | the tab is called Legal |
| "The link text in the footer and the heading of the popup." | the field is called Title |
| "None. Nothing bounds spending right now. Set an instance cap below…" | empty states get one line: "No caps set." |

**Kept on purpose**, because removing them would remove a fact rather than a sentence:

- `Spend is cached for 10s: a cap can overshoot slightly, never undershoot.` - the accuracy ceiling AGENTS
  requires the UI to state, cut down from three lines to one.
- `accepts 30s, 15m, 24h, 7d` and the bounds line under every duration field - the input's grammar, not prose.
- The legal editor's format hints (`##` headings, blank line between paragraphs, lowercase key) - a wrong
  `##` produces a broken document, so the rule is the control's help text.
- `Applies across all your keys.` - the one consequence of choosing an account cap over a key cap.
- `Every document needs its marker here, or it cannot be opened.` - the rule that makes the footer valid.

Verified in the served bundle: `Instance settings`, `Operational values stored in the database`,
`Which account pays for a request`, `Every spend cap in force`, `Nothing bounds spending`,
`The documents linked from the sign-in page` and `The link text in the footer` all read **0**; the five kept
lines above each read **1**. `bun run lint` clean in six workspaces, `bun run test` 274 pass / 0 fail;
console and chat rebuilt.

**Trade-off worth knowing:** the per-setting description is now a hover tooltip, so it is not reachable on a
touch screen. That is the point of the change - the description was rarely read and always in the way - but
it is a real loss on a phone rather than a free one.

## Round: `fetch_url`, so a search result can be read instead of guessed at - 2026-12-05

Search returned snippets; answering from them meant working from `[1] title / url / snippet`. `fetch_url` is
the second half: one public URL in, the readable article out, no headless browser and no raw HTML.

- **`linkedom` + `@mozilla/readability`** (the reference article extractor, pure JS) with a visible-text
  fallback for the pages Readability declines - a JSON endpoint, a document with no `<p>`, a one-line page.
- **The guard is the feature.** This is the only gateway tool that requests an address the MODEL chose from
  inside the cluster, so `services/web-fetch-guard.ts` refuses: non-http(s); any **single-label hostname**
  (which is every container service - `redis`, `postgres`, `api`, `cap`, `searxng`); loopback, private,
  link-local, CGNAT and multicast literals in both families including IPv4-mapped `::ffff:10.0.0.1`; the
  `.local` / `.internal` / `.localhost` suffixes. The hostname is then **resolved and every address checked**,
  so a public name pointing at `10.0.0.5` is refused too.
- **Redirects are followed by hand**, three at most, re-validating each hop. `redirect: "follow"` would let a
  public URL 302 the next request straight into the cluster, which is the whole attack the guard exists for.
- **Bounded everywhere**: 12s total from `webSearch.timeoutMs`, 2 MB body read while streaming (the reader is
  cancelled at the cap, not after buffering), 24k characters of text with an `[Excerpt cut here]` marker,
  and non-textual content types refused before the body is touched (`Not a text page (application/json)`).
- **It rides with `webSearch: true`** rather than adding a `fetch` flag to five protocol surfaces: reading a
  result is the step that search implies, and both are the same "may reach the public web" decision.
- Classified as a gateway built-in in `partitionToolCalls` and counted in `hasGatewayTools` - the failure
  this repo already had once, where `web_search` was treated as the client's tool and the turn ended with
  `finish_reason: tool_calls` and an empty reply.

Verified live, inside the `api` container (real network, real pages):

```
https://example.com                                  ok=true   59ms  156 chars
https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
                                                     ok=true  350ms  23993 chars, title "Authorization - Model Context Protocol"
https://api.github.com/repos/mozilla/readability     ok=false        "Not a text page (application/json)"
http://redis:6379                                    ok=false   0ms  "redis is not a public host"
https://postgres:5432                                ok=false   0ms  "postgres is not a public host"
http://169.254.169.254/latest/meta-data/             ok=false   0ms  "169.254.169.254 is not a public host"
file:///etc/passwd                                   ok=false   0ms  "Only http and https can be fetched, not file"
```

`apps/api/tests/web-fetch.test.ts` (15 checks) covers the guard (both families, mapped addresses, suffixes,
single labels, and that `172.15`/`172.32` are *not* blocked), extraction (chrome stripped, fallback taken, an
empty document yielding empty text instead of throwing) and three structural assertions that the agent loop
classifies and dispatches it as a gateway call. `bun run lint` clean, `bun run test` 286 pass / 0 fail across
27 files, `check:budget` 181 files 0 fail (the file was 320 lines and was split into `web-fetch.ts` +
`web-fetch-guard.ts` rather than allowlisted); api rebuilt.

**Not verified: a model actually calling it.** The tool is advertised, classified and dispatched, and the
function works from the container, but no request has yet gone to a model with `web_search: true` and come
back with a `fetch_url` call.

## Round: accounts for other people, and a role that is only chat - 2026-12-05

Two gaps, one of them a hole in the product rather than a rough edge.

- **There was no way to create an account for someone else.** `POST /auth/register` is first-run
  only (403 once any user exists), so a deployment had exactly one member and no path to a second. `POST
  /users` (`users.manage`) now does it: email, optional name, a password the admin hands over, and a
  **required** role - an account created without a deliberate role would land on whatever the schema
  default happens to be.
- **"Chat only" is a role you can pick.** New permission `console.access` ("Use the console"), and a seeded
  `chat` template that grants **nothing at all**: the chat shell needs no permission, and what this role
  lacks is console access.
- **One predicate, three consumers.** `canUseConsole(permissions)` in `packages/types` answers "may this
  account open the dashboard shell": wildcard, OR `console.access`, OR any of the older page-level console
  keys. That last clause is the migration: a permission added later is not granted to a custom role unless
  it holds `*`, so requiring the new key alone would have locked every hand-built role out of the console on
  the day it shipped. Used by `RequireConsole` (the console route redirects a chat-only account to the chat
  document, which is a different origin and therefore a real navigation), by the chat sidebar's "Back to
  Console" link, and by the new account form's role picker.
- The Users page's Members section gained an **Add user** action next to New role; both live in the section
  header they belong to. The form is the same `ResponsiveDialog` the MCP and alias forms use - a drawer on a
  phone, a dialog on a desktop, four fields, no snap points.

Verified end to end against the running api container (a signed JWT for the real admin, `app.fetch` into the
built router):

```
POST /users { email, name, password, roleId: <chat role> }   → 201
  { "role": { "name": "chat", "label": "Chat only" } }       permissions: []
POST /users (same email again)                               → 409  EMAIL_TAKEN
POST /users (password "short")                               → 400  VALIDATION_ERROR
roles table: chat | Chat only | {} | system=true   (seeded beside viewer/operator/admin)
GET /api/users unauthenticated                               → 401
```

`apps/api/tests/console-access.test.ts` (8 checks) pins the predicate (wildcard, explicit key, every legacy
page key, `mcp.invoke` granting nothing), that the chat template grants nothing, that every other seeded role
still opens the console, and that `SYSTEM_ROLE_IDS` and `ROLE_TEMPLATES` cannot drift apart.
`bun run lint` clean, `bun run test` 297 pass / 0 fail across 28 files, `check:budget` 183 files 0 fail (the
create route moved to `routes/user-create.ts` because `users-admin.ts` is at its line budget, and the two dead
re-exports it needed room for came out of `packages/types/src/index.ts`); api, console and chat rebuilt.

**Not verified: a browser pass.** The redirect path (a chat-only account opening `/` on the console origin
and landing in the chat shell) is client-side, so it needs a real session: create an account with the Chat
only role, sign in on the console origin, and it should end up on the chat origin with its own login.

## Round: the conversation rows are one line, and the tile is gone - 2026-12-05

The reference was a ChatGPT sidebar: a dense list where the title is the row, the menu appears on hover, and
nothing else competes with it.

- **The leading tile is gone.** It was a rounded square in front of every conversation - the same shape for a
  chat, a pinned chat and an empty one - and at this density it was the widest thing in the row while carrying
  nothing the title did not. The row is now `ps-2`, the title, a pin glyph when it has one, and the `⋯`.
- **One line instead of two.** The date and message count moved to the row's `title` tooltip: they answer
  "which one was this" only occasionally, and they were costing every row a second line. 44px rows became
  ~32px, which is roughly a third more conversations per screen.
- **The pin is a glyph at the right, not a filled tile at the left.** It stays visible without hover, so a
  pinned row still says so when the pointer is elsewhere, and it no longer changes the row's whole silhouette.
- **The menu opens with Pin, then Rename, then Move to folder, then Delete** - and the delete confirmation is
  unchanged, because it takes the transcript with it and there is no undo.

Not implemented from the reference, deliberately: **Share** (no share links exist), **Lock** (no per-chat
lock), **Archive** (no archive flag - folders are the only grouping), "Sort by: manual order" (there is no
manual-order column; the API orders by `updatedAt`) and "Show: project chats" (no project concept in the
sidebar filter). Each would be a control with no reader, which is the bug class this repo keeps finding. The
one reference feature that IS implementable is "Organize sidebar: by folder / in one list" - the sidebar
already knows both shapes - so say the word and it is a preference plus one render branch.

Verified as built: the chat chunk carries `Conversation options`, `Move to folder` and `Unpin`; `bun run lint`
clean in six workspaces, `bun run test` 297 pass / 0 fail; console and chat rebuilt.

**Not verified: a visual pass.** Whether 32px rows read as dense or as cramped is the one thing a screenshot
of the phone would settle.

## Round: a model badge showed an id whenever the OTHER provider was selected - 2026-12-05

Reported as: "if I have codex selected the badge in chat becomes model id for groq, then if I select groq, the
badge for gpt becomes model id and not name". Exactly right, and the cause was one line.

`QuickChat`'s `applyModels(payload)` **replaced** its model-name map with whatever provider had just been
loaded. The picker only ever shows the selected provider's list, so replacing is correct for the models array
and for the limits/thinking/modalities maps. But a transcript spans providers: after a switch, every message
from the other provider fell back to `modelNames[id] ?? id` and printed `openai/gpt-oss-120b` instead of
"GPT OSS 120B" - and one switch later the Codex turn printed `gpt-5.6-luna`. Which row showed an id depended
on what was selected, which is the reported symptom.

Three changes, all in `pages/QuickChat.tsx`:

- **Names merge instead of replacing** (`setModelNames((prev) => ({ ...prev, ...payload.names }))`). A name
  learned once stays learned; the other maps still replace, because they describe the model being chosen
  right now. An id shared by two providers keeps the last name seen - a stale label at worst, and the header
  names the provider beside it.
- **The prefetch merges names too.** `prefetchModels` cached each provider's payload for the picker but never
  merged its names, so a provider that had only been prefetched still showed ids in the transcript.
- **Names are learned on mount**, not only when the model menu opens: an old conversation can hold turns from
  providers nobody has selected this session, so the same prefetch now runs once the accounts are known
  (idempotent - it skips anything cached). The two `setModelNames({})` resets on a provider switch or a
  failed fetch are gone, since they cleared exactly the accumulated map that makes other providers' turns
  readable.

`bun run lint` clean in six workspaces, `bun run test` 297 pass / 0 fail, console and chat rebuilt.

**Not verified in a browser.** The fix is a data-flow change with no UI surface of its own: the check is to
open a conversation holding a Groq turn and a Codex turn, select each provider in turn, and confirm both
badges keep their names. A provider whose list was never fetched (no active account, or no `models.view`)
still falls back to the id, which is the honest answer when nothing knows the name.

## Round: the chat list lost its date buckets and gained an organize menu - 2026-12-05

Four changes to the conversation column, all of them about the fact that it had two axes of
organisation where one would do.

- **The row keeps its time and message count.** The previous round demoted them to a tooltip; they are the
  two things that separate two chats with similar titles, so they are back as the second line. The leading
  tile stayed gone - that was the expensive part.
- **Today / Yesterday / Previous 7 days / Older are gone**, and so is `groupConversations()`. With folder
  sections on top, the sidebar read as four headings before the first chat, and every row already carries
  its own time while the list is ordered by that time - the headers were restating the sort.
- **"Recents" is the section that holds the conversations**: a larger, semibold label, the chevron moved
  AFTER the label instead of in front of it (it no longer indents the one heading that matters most), and
  the organize control beside it.
- **Projects sits above Recents, with the same heading treatment** (the `prominent` variant: larger,
  semibold, chevron AFTER the label). Folders ARE the projects, so this is one heading over the folder
  sections rather than a top-level subsection per folder; empty, it says "No projects yet." Its `+` opens
  the same name input as "New folder" in the toolbar, because one way to create a project is enough.
- **The list options menu has `Sort by` (Last updated / Title A-Z) and `Show` (Timestamps / Message
  counts)**. There is deliberately no Organize toggle: creating a folder already says where a chat lives, so
  a mode switch that hid the folder list would be a second way to say the same thing. Both preferences are
  `useLocalStorage`, like the collapsed folders, because they describe the window you are in rather than the
  account.
- **The list scrolls through the shared `ScrollArea`**, not the browser's own bar, so it matches every other
  scroller in the app (the sidebar previously used `overflow-y-auto`).

Deliberately NOT offered, though the reference had them: **manual order** (there is no manual-order column;
the API orders by `updatedAt`), **archive** (no flag), and **share links** (none exist). Each would be a
control with no reader.

Verified as built: the chat chunk contains `Organize this list`, `In one list`, `By project`, `Last updated`,
`Title (A-Z)`, `Timestamps`, `Message counts`, and **zero** occurrences of `Today` / `Older`;
`bun run lint` clean in six workspaces, `bun run test` 297 pass / 0 fail; console and chat rebuilt.

**Not verified: a visual pass.** Whether "Recents" at `text-sm font-semibold` reads as the heading of the
column, and whether the chevron after the count looks right, is a judgement for the screen.

## Round: saved prompts stopped being a box, and the model list scrolls - 2026-12-05

**Saved prompts were a card inside a card.** The `+` popover is a grid of three attach tiles; under it sat a
bordered, tinted panel with an all-caps label, a "None saved yet." line and a full-width bordered button -
a nested frame for what is three more rows of the same kind of thing. Now:

- the section is separated by a `border-t` and a small heading with a bookmark glyph, not by a second box;
- each prompt is an ordinary list row (icon, title, hover) instead of bare text, and the list caps at 10rem
  and scrolls if someone has many;
- "Nothing saved yet." is one muted line, and **Save current text as a prompt** is a row of the same weight
  as the prompts above it - it is the fourth thing in a list, not the primary action of a popover.

**The model picker runs off the bottom of a desktop window.** The popover was as tall as the provider's model
list, so a provider with 30 models (Mistral, in the screenshot) simply continued past the viewport with no
way to reach the last cards. The GRID is now the scroller (`ScrollArea`, capped at `min(55vh, 30rem)`), which
keeps the provider row and the thinking control in place while the models scroll - and makes a provider
switch read as a list changing rather than a panel resizing.

The cap is **desktop-only**: on a phone the drawer already scrolls the whole body, and a second scroller
inside it traps the pan - a finger starting on the grid moves the grid and cannot reach the thinking control
below it.

Verified as built (`chat-BxyQb97d.js`): `min(55vh, 30rem)`, `Nothing saved yet.` and the bookmark-headed
`Saved prompts` all present; `None saved yet.` gone. `bun run lint` clean in six workspaces, `bun run test`
297 pass / 0 fail; console and chat rebuilt, chat answering 200.

**Not verified: a visual pass.** Whether the 10rem prompt cap is enough before scrolling, and whether the
desktop grid cap leaves enough rows visible at 1080p, are judgement calls for the screen.

## Round: a working spinner, controls on your own prompt, and an unclipped header - 2026-12-05

- **A working indicator on the answer's own card.** While a turn streams, the last assistant message's header
  shows a `Loader2` at the far right (`ms-auto`) with `aria-live="polite"`. It sits where the answer is
  arriving rather than in the composer, so the eye does not have to travel to see that something is happening.
- **Copy and Share on the USER's message.** The assistant's footer had five controls; the prompt above it had
  none. Copy re-copies the text, Share uses the Web Share API where it exists and falls back to the clipboard -
  the same two behaviours the assistant footer already uses.
- **Edit is deliberately NOT shipped yet, and the reason is not cosmetic.** The transcript is append-only on
  the server (`POST /conversations/:id/messages` inserts; there is no update or delete), and the client
  generates its own id for a user turn before the server ever sees it. An inline editor would therefore write
  nowhere: the text would change on screen and come back as the old text on the next load - precisely the
  "control with no reader" class this repo keeps finding. Doing it properly is two changes: a
  `PATCH /conversations/:id/messages/:messageId` that rewrites that message and removes everything after it,
  and adopting the server's ids in `persistTurn` so a just-sent prompt can be addressed at all.
- **The sticky section header is no longer clipped.** `ScrollArea`'s viewport carries `rounded-[inherit]`, so at
  the top of a scroll a `top-0` header lost its upper pixels to the corner radius while every header below it
  looked right. The list's viewport is now `rounded-none`.

Verified as built (`chat-CkueI9X6.js`): `Copy prompt`, `Share prompt`, `Generating` and `rounded-none` all
present; `bun run lint` clean in six workspaces, `bun run test` 297 pass / 0 fail; console and chat rebuilt.

**Not verified: a visual pass** of the spinner position or the user-message controls.

## Round: an Archive, so "not now" is not the same as "delete" - 2026-12-05

The chat menu could only pin, rename, move or **delete**. Between "this is in my way" and "destroy the
transcript" there was nothing, so the only way to tidy the sidebar was to lose chats.

- **`Conversation.archivedAt`** (nullable timestamp, not a boolean: "archived 3 days ago" is answerable later
  and the archive list can order by it) plus `@@index([userId, archivedAt])`. Archiving is **metadata**: it
  pins `updatedAt` like pinning and filing do, so a chat restored tomorrow goes back to its old position
  rather than jumping to the top of Recents.
- **The list query moved into `services/conversation-query.ts`.** The sidebar and the Archive page differ by
  one `archivedAt` clause, and that clause is exactly the kind of thing that gets written twice and then
  fixed once. `conversationQuery()` owns the archived filter, the title-or-message search, the project filter
  (`none` = unfiled) and the three sorts, and 11 unit tests pin each rule without a database.
- **`?archived=1` on `GET /conversations`**, plus `?sort=updated|created|title` and `?folder=<id>|none`. The
  default view now **excludes** archived chats: with a 200-row cap, an archived chat returned and hidden in
  the browser would still be taking a slot from an active one.
- **The Archive page** (`/archive` in the chat shell, reachable from the sidebar under Skills): a search
  field, a sort select (Updated / Created / A-Z) and a project filter (All projects / Unfiled / each folder),
  then rows with the project badge, Restore and Delete. Delete asks once - the page is already a list of
  things the user decided not to see.
- **The row menu gained Archive / Restore**, labelled from `archivedAt` so no component has to know which page
  it is on.

Verified end to end against the running api container (signed JWT, `app.fetch` into the built router):

```
PATCH /conversations/:id { archived: true }  → gone from the sidebar, present in ?archived=1, archivedAt set
?archived=1&search=hydrogen                   → 1 hit (matched a MESSAGE, not the title)
?archived=1&sort=title                        → 200
PATCH { archived: false }                     → back in the active list
updated_at                                    → unchanged by either call
information_schema                            → conversations.archived_at exists
```

Bundle: `Archived`, `Search archived chats`, `Restore to the sidebar`, `Nothing archived` all present.
`bun run lint` clean in six workspaces, `bun run test` 308 pass / 0 fail across 29 files, `check:budget` 185
files 0 fail (the route's growth was paid for inside its own allowlisted budget rather than raised);
api, console and chat rebuilt.

**Not verified: a visual pass** of the Archive page. Also not done, from the same request: background runs,
browser notifications, the client cache, the settings pass, automatic memory capture, smarter quick answers
and knowledge retrieval. They are planned in that order in the round notes; this round shipped the one that
was self-contained.

## Round: a turn is now owned by the server, not by the tab that asked for it - 2026-12-05

First half of "keep generating after a refresh": the API can start and own a generation, write it into the
transcript as it arrives, and answer any client that asks what happened.

- **`ConversationRun`** (conversation, user, `messageId`, `status`, `provider`/`model`, timestamps) plus the
  index on `[conversationId, status]`. The assistant message row is created **with the run**, before the first
  token, so a client that opens the conversation mid-answer sees the turn and its spinner rather than an empty
  transcript that fills in later.
- **`services/conversation-run.ts`** iterates `providerService.chatStream` and folds `StreamEvent`s into the
  client's segment shape (text, thought, tool call fragments concatenated by index, tool results matched by
  call id). It flushes every 750 ms and on completion, then stamps `Conversation.updatedAt` - appending is
  activity, which is what moves a chat up the history list.
- **`POST /conversations/:id/runs`** appends the user's message AND starts the answer in one call, so a reload
  between "send" and "thinking" cannot leave a prompt with no reply pending. `GET …/runs/active` is what a
  reloading client asks first, `GET …/runs/:id` is the poll, `POST …/runs/:id/cancel` stops it.
- **A restart does not leave a stuck run.** `failOrphanedRuns()` runs once at boot and marks anything still
  `running` as failed: it is a promise in the process that started it, so a restart loses the work, and a
  client polling a run nobody owns would spin forever.
- No queue, no worker, no Redis. That was the deliberate trade: it buys "survives a refresh" for one table row,
  and an at-least-once queue would need a lease, a reaper and an idempotency key for a job that is one HTTP
  request long.

Verified end to end against the running api container (signed JWT, `app.fetch` into the built router, real
provider):

```
POST /conversations/:id/runs        → 202 { runId, messageId, userMessageId }
GET  …/runs/active   mid-flight     → "running"
GET  …/runs/:id      final          → "done"  model="meta-llama/llama-prompt-guard-2-22m"
                                      text="0.000672478461638093"  segments=["text"]
GET  /conversations/:id             → messages: user, assistant
a reasoning model                   → segments [{"kind":"thought", …}] captured, `live` cleared on done
information_schema                  → conversation_runs exists
```

`bun run lint` clean in six workspaces, `bun run test` 308 pass / 0 fail, `check:budget` 187 files 0 fail.

**And the chat shell now uses them.** `runTurn` posts the turn and polls the run every 500 ms, rendering
whatever the server has written; the 200 lines that parsed SSE, accumulated segments and decided when the turn
ended are gone, along with `persistTurn` (the transcript is no longer written by the browser after the fact).
The client still renders the user's prompt immediately and keeps an optimistic assistant card, whose local id
is replaced by the server's as soon as the run answers.

Verified after the switch:

```
POST /conversations/:id/runs → 202 · poll → done · text "The sea glows golden in the sunrise…"
segments thought,text · transcript user, assistant · latencyMs 599 · ttftMs 578 persisted on the row
DB sampling every 150ms during a run → 0/0 → 0/1 (thought) → 1216/2 (text)
```

The last line is worth reading twice: with groq the reasoning arrives early and the ANSWER arrives in one burst,
so the 750 ms flush landed once. The cadence is what a slower provider (Anthropic, OpenAI) will use to make the
answer readable mid-run; nothing in the client depends on it.

**Not verified: a browser pass.** The transport is proven end to end against the running API, but no real
session has loaded a conversation mid-run to watch it fill in, and that is the behaviour the whole change is
for.

## Round: the answer follows you, and the device remembers - 2026-12-05

**Resume after a reload (the rest of A).** The poll loop moved out of `runTurn` into `watchRun`, which a
reloading page also calls: on open, `GET /conversations/:id/runs/active` is asked once, and if a run is in
flight the transcript (already showing whatever the server has written) keeps filling in instead of freezing
mid-sentence. Guarded on `isStreaming` so the tab that started the run does not start a second watcher on the
same message.

**Desktop alerts (B, the part that works without a server).** `lib/desktop-alerts.ts` raises a system
notification when a run finishes while the user is elsewhere (`document.hidden || !document.hasFocus()`), and
clicking it focuses the tab. Chrome and Firefox both implement the page-level `Notification` API, which covers
"the tab is open but I am in another window". It does **not** cover "the tab is closed" - that needs a service
worker, Web Push and a VAPID pair, which is a different feature with its own server side, not a bigger version
of this one.

- The permission is requested **from a click**, in the account menu (`Desktop alerts`), and only when turning
  it on. Asking on load trains people to block the prompt, and a blocked prompt cannot be re-asked by the app.
- The switch follows the browser's answer, not the click: a stored "on" with no permission is a setting that
  silently does nothing.
- One notification per conversation (`tag`), auto-closed after 15s: a phone with yesterday's answer still on
  the lock screen is worse than losing it.

**A device-local cache (C).** `lib/conversation-cache.ts` stores the last 40 transcripts in **IndexedDB** -
localStorage is 5 MB and a single turn with segments and attachments is kilobytes, so five transcripts would
evict the auth storage with it. `useConversation` writes through on every fetch; opening a conversation paints
from the device first and the server copy replaces it when it arrives. There is no merge and no offline
editing: the server stays the only source of truth, because a chat that diverges from its own transcript is
worse than one that loads 200 ms later. `navigator.storage.persist()` is requested once at boot so the browser
keeps the cache instead of evicting it under pressure.

Verified: `runs/active` returns `{"success":true,"data":null}` for an idle conversation and the client requests
it on load (chat chunk carries `runs/active` and `/runs/`); the bundle carries `Desktop alerts`, the blocked
permission message, `waypoint-chat` (the IndexedDB name) and `persist`. `bun run lint` clean in six
workspaces, `bun run test` 308 pass / 0 fail, `check:budget` 187 files 0 fail; console and chat rebuilt.

**Not verified: a browser pass.** Nothing here has been exercised by a real session: the alert has not been
raised on a phone, the cache has not been measured on a cold reload, and a mid-run refresh has not been
watched. Those are the three checks this round exists for, and they need a browser rather than `app.fetch`.

## Round: the assistant settings stopped explaining themselves, and Archive moved - 2026-12-05

**Memory, Quick answers and Knowledge each had two headers.** The page already prints a title and a one-line
description, and then the panel repeated itself: a `SectionNote` paragraph ("Facts worth carrying between
conversations…", "A question whose wording matches the triggers…") above the actual control. Three surfaces,
three paragraphs, none of which said anything the page had not.

- The prose is gone; each panel now starts with its action (`New`, or `Delete all` on Memory, right-aligned).
- The empty states are one line each ("Add one above, or switch any memory off later instead of deleting it.")
  instead of a two-sentence explanation.
- What stayed: the encryption warning. A gateway with no `PERSONALIZATION_KEY` cannot save any of this, and
  that is a fact the form must state.

**Archived left the conversation column.** It sat under Skills in the chat sidebar, where every other row is a
place to work; an archive is somewhere you go to look for something you put away. It is now a row in the
**settings sidebar** (and a chip in the phone's settings navigation), still on its own page at `/archive`.

Verified as built (`chat-WdG93KdG.js`): the three `SectionNote` strings read **0**; `Add one above`, `Use the
keywords you would actually type` and `Nothing remembered yet` are present; `Archived` appears exactly twice -
the settings sidebar row and the phone chip. `bun run lint` clean in six workspaces, `bun run test` 308 pass /
0 fail; console and chat rebuilt.

**Not verified: a visual pass** of the three panels or the phone's settings chips.

## Fix: Archive rendered inside the conversation column - 2026-12-05

Reported as "when I press archive, it's putting me back to chat page not sidebar with settings". Exactly what
it did: `/archive` is its own route under the chat layout, and the layout decides WHICH sidebar wraps it from
`pathname.startsWith("/settings")`. `/archive` did not match, so the page rendered with the conversation list
beside it - the settings column the entry lives in disappeared on arrival, which reads as having been sent
back to chat.

Two lines: `isSettings` in `Layout.tsx` now counts `/archive` (the route stays its own page, only which column
wraps it changes), and `routeNames` gained `/archive` → "Archived" so the header stops saying "Chat" on it
(`/tasks` and `/skills` had the same wrong title and were fixed in the same map).

Verified as built (`chat-BlMdlpj8.js`): `:3100/archive` answers 200, and the bundle carries both `/archive`
references (the settings row and the phone chip). `bun run lint` clean in six workspaces, `bun run test` 308
pass / 0 fail; console and chat rebuilt.

## Fix: the empty states on Memory, Quick answers and Knowledge - 2026-12-05

The three panels' empty states were the worst-looking thing on the page: a dashed rectangle spanning the
column, holding a loose 16px glyph above a centred paragraph. On a page whose entire content is that one
sentence, the dashed border was the loudest object in it.

`EmptySurface` (shared by these panels and the console's Personalization page) is now:

- a **plain card** at the same weight as the rows that will replace it - no dashed border, so the empty list
  and the full list are the same shape;
- the icon in a **tile**, not floating: a glyph needs something to sit on;
- **actionable** - an optional `action` slot, and each panel passes the button it already offers in its
  header: Memory focuses the input ("Add a memory"), Quick answers and Knowledge open their forms ("New quick
  answer" / "Add an entry"). An empty state that only explains is a dead end.

The Memory input gained a ref for exactly that focus, so the button puts the caret where the work starts
rather than scrolling the user to a field they then have to click.

Verified as built (`chat-BDcV6Joj.js`): `Add a memory`, `New quick answer` and `Add an entry` present; the
panel's own empty-state box no longer carries `border-dashed` (the two remaining dashed borders in the bundle
are the MCP page's and the Archive page's, which are separate surfaces). `bun run lint` clean in six
workspaces, `bun run test` 308 pass / 0 fail, `check:budget` 187 files 0 fail; console and chat rebuilt.

**Not verified: a visual pass.** Whether the 9rem-tall card reads as calm or as another box is a judgement for
the screen.

## Fix: the Archive filters used a third idiom - 2026-12-05

The page had invented its own filter row: a `rounded-full` input with a hand-positioned icon in an absolutely
positioned wrapper, and two `SelectTrigger`s that carried a glyph before the value. Neither is what the rest of
the app does, and a `Select` is a label plus a chevron - putting an icon inside the trigger made the closed
control read as three parts where every other select shows one.

Now it is the Models page's row, verbatim: `relative min-w-0 flex-1` search with a `ps-8` input and a
`start-2.5` icon, `h-8` controls, `SelectTrigger` with only `SelectValue`, widths `w-36`/`w-40`. One idiom for
"search plus filters" in the whole app, which is what "standard shadcn components" means here - the components
are the same ones, at the same sizes, with the same anatomy.

Verified as built (`chat-qHB0vMuW.js`): the archive row renders `h-8 w-40 shrink-0`, and `rounded-full` no
longer appears in the page's source at all (the six remaining occurrences in the bundle belong to the composer
and its chips). `bun run lint` clean in six workspaces, `bun run test` 308 pass / 0 fail; console and chat
rebuilt.

## Fix: one empty state, real settings headers, and a search field that uses its row - 2026-12-05

- **Every empty state is now the app's own `Empty` primitive.** `EmptySurface` had been a hand-built card
  (`border bg-card` + a centred paragraph), which is why an empty Memory page looked like a different app: the
  primitive's treatment is a **dashed border and no background** (or, most often, no visible border at all -
  `border-dashed` sets the style, not the width). It now renders `Empty/EmptyHeader/EmptyMedia/EmptyTitle/
  EmptyDescription`, plus an `EmptyContent` slot for the action. The Archive page's empty state dropped its
  `border border-dashed` for the same reason.
- **No divider under an empty state.** The three panels rendered their `<ul>` unconditionally, and an empty
  `<ul>` still draws its own border - so the list drew a second box, and a rule, directly under the sentence
  saying the list was empty. The list is now rendered only when it has rows.
- **The settings header names the section.** `/settings/*` used to title every page "Settings", which said
  nothing the sidebar had not; the map in `Layout.tsx` now returns Instructions, Memory, Quick answers,
  Knowledge (and Archived for `/archive`).
- **The in-page title and lede are gone** from the settings pages, and with them the four `description` strings
  in `SECTIONS` - copy that existed only to be rendered twice, once by the header and once by the page.
- **The archive search uses its row.** A `sm:max-w-72` cap left a third of a wide window empty; it is
  `flex-1` now, taking whatever the two fixed selects leave.

Verified as built (`chat-D9uQk5FJ.js`): the four section descriptions read 0, while `Instructions` and
`Quick answers` still appear (the sidebar and the header map); `Nothing remembered yet` present. `bun run lint`
clean in six workspaces, `bun run test` 308 pass / 0 fail; console and chat rebuilt.

## Round: every empty state is the same outlined box - 2026-12-05

The app had three treatments for the same thing: 11 call sites passed `border`, 8 passed `border-0`
(because the empty state sat inside a Card or a table frame), one passed nothing, and one re-declared
`rounded-xl border border-dashed` itself. Same component, four looks - which is what "why is the background
different" was pointing at.

- **The outline is now the primitive's default.** `Empty`'s base class carries `border` alongside
  `border-dashed`; the style alone draws nothing, which is why every call site had to opt in and the ones that
  forgot looked like a different component. A new empty state is now correct without remembering anything.
- **`w-full border` on all 28 call sites**, paddings kept as they were (`py-12` for a page-level state,
  `p-4` for one inside a small card). The `border-0` variants are gone: shadcn's own examples put a dashed
  Empty inside cards, and two frames read better than one that changes shape page to page.
- `EmptySurface` (the shared wrapper the Memory / Quick answers / Knowledge panels use) no longer invents a
  card: it is the primitive plus an `EmptyContent` action slot.

Verified as built: the chat bundle carries `w-full border` and **zero** `border-0`; the console bundle carries
`border border-dashed` (the primitive) and six `w-full border` call sites. `bun run lint` clean in six
workspaces, `bun run test` 308 pass / 0 fail; console and chat rebuilt.

**Not verified: a visual pass** of a dashed box inside a Card (Quota, Provider detail, the request table) - if
that reads as doubled framing rather than as an inset, those are the four to reconsider individually.

## Round: the model can remember, and the instructions stopped narrating themselves - 2026-12-05

**`remember` is new, and its description is the feature.** Memories were already read into every prompt, but
nothing could WRITE one from a conversation - `source: "chat"` existed in the schema with no producer, so the
model could act on a memory it could never record. The tool carries the guidance as three tests and three
exclusions:

> Call it ONLY when the fact passes all three tests: (1) it will still be true next month, (2) it changes how a
> later answer should be written, and (3) the person told you rather than you inferring it. Good: a lasting
> preference, a fixed constraint, an ongoing project. Bad: a summary of this conversation, anything transient,
> anything you guessed. NEVER save secrets, credentials, keys, addresses, or health and financial details.

- Persistence, dedupe (case- and whitespace-insensitive, over decrypted rows of the caller's own memories), a
  1000-character cap and **20 per conversation** all live in `services/memory-tool.ts`.
- Advertised only when the caller's personalization is ON, because that is the switch that decides whether the
  person block (the reading half) is built at all - a write tool whose output nothing reads is the
  control-with-no-reader this repo keeps finding.
- Wired like `web_search` / `fetch_url` / `python`: partitioned as a gateway call, dispatched before
  `executeMcpTool`, and the exchange shape collapsed into one `done(ok, content)` helper on the way (which is
  what kept `mcp-agent.ts` inside its 300-line budget after the new built-in).

Verified against the running container:

```
tool        : remember | guidance chars: 934
new         : true   "Remembered. It is listed under Settings,"
duplicate   : true   "Already remembered. Nothing was added."      (same row, different case/spacing)
too long    : false  | empty: false
rows stored : 1      | source: chat
```

**Instructions lost its narration.** Every field carried a `hint` that restated its label - "Nickname / What the
assistant should call you.", "Occupation / A few words. It sets the register…", "More about you / Anything that
changes how an answer should be pitched…", "Custom instructions / Standing instructions, in your own words."
Removed in both copies (the chat panel and the console's Personalization page), and the country-specific
placeholder "Based in the UK…" is now "Comfortable with TypeScript and Postgres; new to Kubernetes."

Bundle check: `What the assistant should call you`, `Based in the UK` and `Tone and background that change` all
read **0** on both origins. `bun run lint` clean in six workspaces, `bun run test` 308 pass / 0 fail,
`check:budget` 188 files 0 fail; api, console and chat rebuilt.

## Round: pin, share and download on the row itself - 2026-12-05

The conversation row had one hover control (the `⋯`) and everything else behind it. Pin - the one action people
use constantly - was two clicks, and sharing or keeping a chat had no path at all.

- **Three controls at the row's leading edge**, revealed on hover or keyboard focus: pin/unpin, share, download.
  The cluster is `absolute` in the row's own padding and the content translates `5rem` right to make room -
  animating a translate, not a flex size, because a reflow on hover makes a column of rows twitch as the pointer
  moves down it.
- **`GET /conversations/:id/export`** (`format=md|json`, own router so `/:id/export` is not read as an id):
  Markdown with `## You` / `## <model>` sections and reasoning and tool rows marked as such, or the raw JSON
  including segments. `Content-Disposition` names the file from the title, `Cache-Control: no-store`.
- **Share is the content, not a link.** There is no public URL to hand out (a gateway is not a chat service), so
  it uses the OS share sheet where one exists and the clipboard otherwise, built by the same
  `transcriptToText` that flattens segments the way the server's Markdown export does.
- **Both new actions are also in the `⋯` menu**, because a touch screen has no hover: the leading cluster is
  desktop-only by construction, and leaving share/download unreachable on a phone would have been the whole
  feature missing where it matters most.

Verified against the running API:

```
GET /conversations/:id/export          200  text/markdown; charset=utf-8
                                       Content-Disposition: attachment; filename="how-do-baking-soda-and-peroxide-react.md"
GET …/export?format=json               200  2 messages, segments kept
no auth header / bad bearer / list     401  (the export route is behind the same middleware as the rest)
```

Bundle check (`chat-Cfa8jmRO.js`): `Share as text`, `Download` and `/export` present, and the compiled CSS
carries `group-hover\/row:translate-x-[5rem]` for both the hover and focus-within variants.

`bun run lint` clean in six workspaces, `bun run test` 308 pass / 0 fail, `check:budget` 189 files 0 fail (the
export lives in its own router, so the allowlisted `conversations.ts` did not grow); api, console and chat
rebuilt.

**Not verified: the animation itself.** The classes compile and the row structure is in place, but whether the
5rem slide and the fade read as smooth rather than as a jump is a judgement for the screen.

## Round: the users page as rows, tenants as a section, and the form dialogs that were still dialogs - 2026-12-05

- **Members is a row list, not a nine-column table.** The table had a 760px floor: on a phone it showed
  the name and scrolled the role and the quota - the two things you actually change - off the side. Each row
  now carries all four: name and email, the role select, this month's spend against its limit (and the request
  limit under it), then Quota and Delete. `no spend limit` stays distinguishable from a limit of zero, which
  the API refuses to store at all.
- **Tenants became a `Section`.** It was a Card inside the page with its own heading, a four-sentence
  description, the list, and three always-visible forms stacked underneath - a page inside a page. Now the
  heading is the page's (`SectionHeader`, with the tenant and shared-account counts as its meta), the list is
  one row per tenant, and the three writes live behind **one responsive sheet**: a drawer on a phone. The one
  fact that makes the feature safe to switch on - an account with no tenant is shared by everyone - survives
  as a single sentence in the empty state rather than four in a card header.
- **Hierarchy also fixed in a detail:** deleting a tenant reports what happened to its members, because
  "delete the tenant" reads like "delete everything in it" and the API does the opposite.
- **Form dialogs are now responsive.** `conversation-settings`, `bulk-add-accounts` and `edit-account` were
  still plain `Dialog`s; all three use `ResponsiveDialog` (drawer below `md`), with the form body as the
  scroller and the footer pinned. Both trigger-based ones had to lose their `DialogTrigger`: the responsive
  shell has no trigger because it renders two different primitives, so the button opens it through state.
- **Removed** "Hand this over yourself. They can change it from Account after signing in." from the create-user
  form - the password field says what it is.

Audit of what remains: `add-account-dialog` (740 lines, its own nested layout - needs its own pass rather than
a mechanical swap) and `about-dialog` (a read-only viewer) are the only dialogs left that are not responsive.
Confirm dialogs stay `Dialog` on purpose: they are two buttons and a question.

Verified as built: the console bundle carries `New tenant`, `Move an account`, `no spend limit`,
`Conversation settings`, `Bulk Add`, `Edit Account`, and **zero** `Hand this over yourself` and
`A tenant is a named pool of provider accounts`. `bun run lint` clean in six workspaces, `bun run test` 308
pass / 0 fail, `check:budget` 189 files 0 fail; console and chat rebuilt.

## Fix: the chat brand left the chat, the shells had no name, and the theme defaulted to dark - 2026-12-05

- **The brand row in the chat sidebar linked to the CONSOLE.** Clicking the logo or "Waypoint" threw the
  reader out of chat and onto the other origin, where a brand click usually means "start over HERE". It is a
  `<Link to="/">` now - this shell's home - and crossing to the console still has its own labelled row at the
  foot of the column.
- **Each shell says which one it is.** The two documents look alike; the origin is the only difference, and
  that is invisible on a phone. The brand row carries a `Chat` badge on the chat origin and a `Console` badge
  on the console origin, both `text-[10px]` and `ms-auto` so they sit at the row's trailing edge.
- **The theme default is `System`.** It was `dark`, so a person who had never chosen got dark regardless of
  their OS. `ThemeProvider` now defaults to `system`; because `next-themes` can only set the class once React
  mounts, both documents run a three-line script BEFORE first paint that applies the same rule (stored choice
  wins, `system` or nothing follows `prefers-color-scheme`), so neither preference sees a flash. `class="dark"`
  stays on `<html>` as the fallback if that script cannot run.

Verified as built: both documents serve the pre-paint script (`curl … | grep -c prefers-color-scheme` → 1 on
`:3000` and `:3100`), the chat chunk carries the new `Waypoint chat, back to your chats` label on the same
button as the badge, and the console sidebar carries its own. `bun run lint` clean in six workspaces,
`bun run test` 308 pass / 0 fail, `check:budget` 189 files 0 fail; console and chat rebuilt.

## Fix: chat was unusable for anyone without console permissions, and the prompt menu's empty state - 2026-12-05

**The picker had no models for the people chat is for.** The chat shell read its provider list from
`GET /accounts` (`accounts.view`) and its models from `GET /providers/:provider/models` (`models.view`). The
seeded **Chat only** role deliberately grants nothing, so both answered 403 and the picker was empty: no
provider, no model, nothing to send. Measured with a real token for a user whose role has `permissions: []`:
`/accounts` → **403**, `/providers/openai/models` → **403**, picker empty.

Fixed with one read that belongs to the picker: `GET /chat/models`, behind `authMiddleware` and no permission
(`apps/api/src/routes/chat-picker.ts`). It is not a second catalog - it is `buildModelCatalog()`, the same
builder `/v1/models` and the Models page read, grouped by provider, with the provider list taken from accounts
that are actually active. Nothing credential-shaped crosses it: ids, names, context limits, thinking options,
input modalities, no endpoint and no key.

The same measurement after the change: `/chat/models` → **200**, 5 providers, **230 models**, names and context
windows included, for the same zero-permission user; the two old endpoints still 403, as they should.

- **The Models page's per-model switch is therefore the setting that decides what anybody can use in chat.**
  `buildModelCatalog` drops the disabled markers, so a model switched off is absent from the picker *and* from
  `/v1/models`. A separate "visible in chat" switch would have been a control with no reader that could
  disagree with the one beside it. The switch now carries the scope in its tooltip, because it was the page's
  only unexplained control and its reach is not local.
- **The picker also got faster for free:** it prefetched every provider as N requests, each of which needed a
  management permission. It is one request now.

**Saved prompts.** The menu's empty state was one grey sentence (`Nothing saved yet.`) where every other list in
this app uses the `Empty` primitive; it is now a dashed frame, bookmark icon, `No saved prompts` and one line
saying what the feature is for (no action inside the box - the save control is the row directly below, and a
button there would duplicate it two lines later). "Save current text as a prompt" was a full-width row of
running prose, read as help text rather than as something to press and wrapping at the popover's width; it is
now a `Save as prompt` button with the same plus glyph.

Verified as built: the chat bundle carries `Save as prompt`, `No saved prompts` and `/chat/models`, and **zero**
`Save current text as a prompt`. `bun run lint` clean in six workspaces, `bun run test` 308 pass / 0 fail,
`check:budget` 190 files 0 fail; api, console and chat rebuilt.

## Feature: one sign-in for both shells, through a shared refresh cookie - 2026-12-05

The console and chat are two origins on purpose, so `localStorage` is per origin and "one sign-in per shell" was
the documented cost. Signing in to `chat.wincs.dev` now signs you in to `waypoint.wincs.dev` and the reverse.

**The session moves to a cookie, the access token does not.** `wp_refresh` holds the refresh token:
`HttpOnly; SameSite=Lax; Path=/api/auth; Domain` from `AUTH_COOKIE_DOMAIN` (empty = host-only, which is right
for a single-origin deployment and is still shared across ports, so the local `:3000`/`:3100` stack exercises
the same path). `SameSite=Lax` and not `Strict` because arriving from the other shell or a bookmark is the whole
feature; `Lax` still refuses to attach it to a cross-site POST, and those are the only two verbs the path
accepts. `Secure` is decided by `X-Forwarded-Proto`, not `$scheme`: TLS commonly terminates in front of this
stack, and a `Secure` cookie over a plain socket is dropped by the browser with no error - "single sign-on does
nothing" with a 200 in the log.

- `POST /auth/refresh` takes the body token **or** the cookie, and resets the cookie on every renewal so the
  value never ages out on one side.
- `RequireAuth` runs `bootSession()` **before** deciding anybody is signed out. Without it the second shell
  redirected to its own `/login` on the first render, before any request could carry the cookie - the feature
  would have worked everywhere except the moment it exists for.
- `POST /auth/logout` is new and is the reason this is coherent: sign-out revokes the session row and clears the
  cookie. It used to be `dispatch(clearAuth())`, which is enough only while the token lives in one origin - with
  a shared cookie it leaves the other shell signed in and signs the first one back in on the next load. The row
  is the shared fact, because a refresh token is a stateless JWT and deleting the cookie leaves the other
  origin's copy alive for seven days.
- **`sessionForClaim` is read `{ fresh: true }` on the refresh path.** Its cache deliberately trades revocation
  latency for read amplification (a stale positive costs one request) - right for the authenticated hot path,
  wrong for "should this sign-in still exist". Before that, step 5 of the proof below returned 200 on a revoked
  session for up to five minutes on a warm replica. Revocation also sets the negative in-process, so the very
  next request on that replica is refused.
- SSO signs the cookie too, or a person who used OIDC would be asked to repeat it on the other shell.

**Proof, end to end, against the running API** (a temp admin user, `auth.humanCheck` off for the duration and
restored; the login ran with `x-forwarded-proto: https`, as a browser behind TLS would):

```
1. POST /auth/login                          -> 200, Set-Cookie: wp_refresh=…; Path=/api/auth; HttpOnly; SameSite=Lax; Secure
2. POST /auth/refresh  (cookie only, no body) -> 200, access token issued      <- this is the second shell
3. GET  /auth/me with that token             -> 200, same user
4. POST /auth/logout (cookie)                -> 200, Set-Cookie … Max-Age=0, session row revokedAt set
5. the other shell's stored refresh token    -> 401 SESSION_REVOKED
```

Both origins answer `/api/auth/logout` with the same clearing cookie (`curl :3000` and `curl :3100`). Unit tests:
`apps/api/tests/auth-cookie.test.ts` (8 cases - domain scope, host-only fallback, `Secure` from the header chain,
the first entry of a proto list, and a cleared cookie that matches the setter's path and domain; a mismatch there
leaves the original in place, i.e. a sign-out that signs back in). `bun run lint` clean in six workspaces,
`bun run test` 317 pass / 0 fail (30 files), `check:budget` 193 files 0 fail; api, console and chat rebuilt.

Deployment note: set `AUTH_COOKIE_DOMAIN=.wincs.dev` for the two hosted shells. Empty is correct for a
single-origin install.

## Round: the three retrieval leftovers - smarter matching (F), note search (H), automatic capture (E) - 2026-12-05

### F - a trigger can be a question, and the most specific match wins

`keyword-match.ts` gained a score beside the yes/no matcher, because "first match wins" is invisible
while a library is small and wrong the moment it is not: an entry created earlier whose trigger is the
single word `api` answered "where do we deploy the api" ahead of the `deploy api` entry written for it.

- A trigger is now one term, several terms **in any order**, or `a | b | c` alternatives.
- **Stopwords are dropped** from a multi-word trigger, so "where do we deploy" matches
  `deploy api` the way a person expects; a trigger made *only* of stopwords keeps them, because
  otherwise it would match everything.
- **Only a full match qualifies** (unchanged, and the reason a canned answer stays trustworthy);
  among full matches the more specific trigger wins, and ties keep the caller's order so the
  routes' age ordering still decides.
- Three readers, one scorer: quick answers, the knowledge block (now ranked, not "the newest
  three that mention a word") and `knowledge_search`.

### H - `knowledge_search`: the model asks its own question

The knowledge block is a prefix match - the person's keywords have to appear in the message, and a
question phrased differently finds nothing. The tool inverts it: the model reads what it is looking
for and asks, the gateway returns the ranked few with full text (`services/knowledge-tool.ts`).

- **Postgres cannot rank it**: every body is AES-256-GCM ciphertext, so a `tsvector` index would
  cover nothing an attacker could not already read. The search decrypts up to 500 rows and ranks in
  JS with the same scorer, which is the ceiling the prompt-side block already pays per turn.
- Advertised **only when the caller has notes** (one `findFirst`), and only when personalization is
  on - a search over notes the prompt is not allowed to use is a tool that cannot help.
- Never throws: an empty library, an unreadable row and a query nothing matches are all tool RESULTS
  the model can speak from, because a tool that returns an empty string teaches it to fill the gap.
- Dispatched from `agent-builtins.ts` (split out of `mcp-agent.ts`), with `GATEWAY_BUILTIN_NAMES`
  driving `partitionToolCalls` so partitioning and dispatch cannot drift again.

### E - automatic memory capture, opt-in

`remember` lets a model decide mid-turn; this is the after-the-fact half: one short call whose only
job is extraction, with the prompt written as tests ("will still be true next month", "the person
said it", "changes a later answer") and a long list of what NOT to save (`services/memory-capture.ts`).

- **Off by default per user** (`UserPersonalization.autoCapture`, a switch in the chat memory panel),
  because it is a model call per turn and that is the paying person's decision.
- Runs fire-and-forget after the run is marked `done`, so the answer is never delayed; the caller is
  the person, so tenant scope and attribution match the turn.
- **Capped and deduped**: 2 facts per turn, 200 per user, 1000 chars each, and a candidate that
  scores as a paraphrase of a stored memory is dropped - a model re-saving one fact three ways is
  what an unbounded version looks like after a week.

**Proof, against the running API** (temp user, real rows, then removed):

```
H1 no notes          -> hasKnowledge false | "This person has no saved notes..."
H2 two notes saved   -> hasKnowledge true
H3 "how do we deploy"-> ok | "The note this person saved that matches ..."   (via the term-overlap fallback)
H4 body              -> decrypted text present in the result
H5 "holiday policy"  -> ok=false | "No saved note matches ... Say you do not have a note on it"
F1 "where do we deploy the api" -> Deploy API   (was: API, the older single-word entry)
F2 "what is the api"            -> API
E1 default           -> false
E2 toggle on         -> true
E3 toggle on, personalization off -> false
```

Tests: `keyword-scoring.test.ts` (14 cases), `knowledge-tool.test.ts` (6), `memory-capture.test.ts`
(8), plus the re-pointed wiring assertions in `web-fetch.test.ts`. `bun run test` **344 pass / 0 fail
/ 33 files**; `bun run lint` clean in six workspaces; `check:budget` 201 files 0 fail - the round
grew five files past 300 lines and split them instead (`conversation-run-read.ts`,
`agent-builtins.ts`, `quick-answer-match.ts`), which is why the allowlist count went **down** to 34.
api, console and chat rebuilt; the api image carries `knowledge_search` in `provider.js` and the chat
bundle carries `Learn from my conversations` and `Learned from a conversation`.

## Feature: the request says who it is - client identity profiles - 2026-12-05

A subscription is often gated on the CLIENT rather than the credential: the same token is accepted
from the vendor's own app and refused from anything else, because the vendor checks the
`User-Agent` before it looks at the token. A gateway that relays the token but announces itself gets
a 401 that reads like a broken key. Two references in the wild do exactly this - `dsh-mistral-vibe`
sends `mistral-client-python/Mistral-Vibe/<release>` for a Mistral account's ID-token grant, and the
OpenCode CLI sends `opencode/<release>` for the Zen and Go endpoints.

- **`packages/adapters/src/client-profiles.ts`** is the registry: `waypoint` (default, sends
  nothing), `mistral-vibe` (`mistral-client-python/Mistral-Vibe/3.2.0`, Vibe's fallback release),
  `opencode` (`opencode/2.4.5`). Versions are pinned to real releases, never "latest".
- **`Account.clientProfile`** is per CREDENTIAL, not global: the same gateway legitimately needs to
  look like OpenCode for one account and like nothing in particular for the next. The API validates
  against the registry and stores `null` for anything it does not know, because the column is read
  on every request.
- **One seam.** `provider-headers.ts` (`withCustomHeaders` / `withCustomHeadersInline`) is what all
  twelve adapters already call, so the profile cannot be honoured by eleven providers and forgotten
  by the twelfth. Precedence: `custom headers < profile < the provider's own headers` - the
  provider's own must win because they carry `Authorization` and the pinned protocol headers.
- **The console** offers the select only for the providers a profile names (Mistral, OpenCode Zen /
  Go) in both Add and Edit Account; for every other provider it would be a control with no reader.

**Proof, end to end**, against an in-container echo server as the provider (temp account with the
echo endpoint, then removed):

```
clientProfile = null            -> ua="OpenAI/JS 4.104.0"                      auth=present
clientProfile = "opencode"      -> ua="opencode/2.4.5"                        auth=present
clientProfile = "mistral-vibe"  -> ua="mistral-client-python/Mistral-Vibe/3.2.0"  auth=present
```

That is the whole feature: the default changes nothing, a chosen profile reaches the wire, and the
credential still wins. Column verified in Postgres (`accounts.client_profile`), console bundle
carries `Client identity` twice (add + edit) plus the profile labels and hints.

Tests: `apps/api/tests/client-profiles.test.ts` (8 cases: resolution, unknown ids, the version
placeholder never going out literally, and the three precedence rules). `bun run lint` clean in six
workspaces, `bun run test` **352 pass / 0 fail / 34 files**, `check:budget` 204 files 0 fail (two
allowlisted files grew and were paid for by moving the bulk-create schema and the profile validator
into `services/account-profile.ts`); api and console rebuilt.

**Not shipped from the same request: "log in using an account through OAuth"** (a Mistral account
signed in via OIDC + PKCE on a loopback, then the ID token as bearer with
`x-external-organization-id`). The flow shape is known and recorded - issuer
`https://auth.mistral.ai`, public client `829da7e7-…`, audience `https://api.mistral.ai`, scope
`openid offline_access email profile`, loopback `:8766`, workspaces from
`GET https://api.mistral.ai/v1/users/me/workspaces` - but it cannot be verified without a Mistral
account, and a sign-in that only works on paper is the bug class this repo keeps finding (a button
with no working reader). It needs its own round with a real account to sign in with.

## Fix: one hover control, and a menu button that could actually be clicked - 2026-12-05

Two bugs in the conversation row, both CSS-layer rather than logic, which is why nothing caught them.

- **The hover cluster held pin, share and download.** Share and Download are menu items two clicks
  away on the same row, so the cluster was a second, unlabelled home for actions that were already
  reachable - and it pushed the title 80px right to make room for them. It is the **pin only** now;
  the title steps aside by one button (`translate-x-7`), and the menu keeps the rest.
- **`opacity-0` is not `pointer-events-none`.** The invisible cluster was swallowing clicks on the
  left of every row, so opening a chat by its title needed the pointer past 80px. The cluster is
  `pointer-events-none` while hidden and `pointer-events-auto` once revealed.
- **The hamburger could not be selected.** The title is `transform`ed on hover, and a transformed
  element paints - and hit-tests - in the positioned layer, above a static sibling. The trigger was
  a static `Button`, so the slid title covered it: the row highlighted and the menu never opened,
  which reads as "the button is broken". The trigger carries `relative z-10` now, and its label is
  a real `aria-label` rather than an `sr-only` span, because a 24px glyph with no accessible name
  is a target neither a screen reader nor a click can find.

Regression proof is source-shape (`apps/web/tests/chat-row-controls.test.ts`, 5 cases) because the
contracts are class pairs, not return values: the cluster contains no `onShare`/`onDownload`, it is
`pointer-events-none` until revealed, the title shift is one button, and the trigger is `relative
z-10` with an accessible name. `bun run lint` clean in six workspaces, `bun run test` **357 pass /
0 fail / 35 files**, `check:budget` 204 files 0 fail; chat rebuilt and the served bundle carries
`translate-x-7`, the labelled trigger and the pointer-events pair.

## Round: the catalogue grows filters and bulk actions, the switches split into api and chat, and groups reach the picker - 2026-12-05

### One switch became two, and one row stays one row

`DisabledModel` gained `scope` (`all` / `api` / `chat`). A model can now be offered to `/v1` clients
and withheld from the chat picker - the cases are real (too expensive per conversational turn, or
simply not what that audience should be choosing) and were impossible to express.

- **The catalogue keeps ONE switch, and it is global** (writes `all`), because that is the operator's
  "do we serve this at all". The **provider card** shows the two separately, because it is where one
  credential's catalogue is inspected. `models-admin` returns `api` + `chat` per row and `enabled`
  as their AND; `GET /providers/:provider/models` returns both too.
- **Never more than one marker per model.** `services/model-visibility.ts` reads the current pair,
  applies the change and rewrites the normalised form (both off -> `all`, one off -> that scope).
  Two rows that disagree would be a second representation of one fact, and they would drift.
  Flipping the chat switch therefore cannot silently re-enable the api one, which is exactly what
  writing a single row would have done.
- **Existing rows became `scope: "all"`** by column default, so every install keeps the behaviour it
  had before the split.
- `buildModelCatalog({ surface })` is cached **per surface** - one shared entry would let whichever
  surface built first decide what the others see.

### Catalogue: filters that decide the bulk actions

- **State** (any / enabled / disabled) and **price** (any / free / paid). "Free" is zero on both
  rates; an unpriced model is not free and appears in neither.
- **Enable N / Disable N** act on the FILTERED set and say how many they will touch. "Enable all"
  over a filtered view is the only form of it that is safe to press - the same control meant to fix
  a mistake could otherwise make a much larger one. Server side: `POST /models/bulk-toggle`
  (capped at 2,000, sequential by design).
- **A detail drawer per model** (`ResponsiveDialog`: sheet on a phone, dialog on desktop) with the
  context and output windows, all four rates per 1M, capabilities and thinking levels, and the two
  surface switches with what each governs.

### Groups in the chat picker

An alias is already "a name for a model, optionally pinned to a provider", so a set of aliases IS a
set of task groups - `fast` for a cheap model, `deep` for a reasoning one. `/chat/models` now
returns them and the picker shows them under **Your groups**; picking one sends the alias, which the
gateway resolves before routing, capability narrowing and pricing. No second mapping and no
heuristic deciding what "complex" means; the groups stay editable in one place.

**Proof, against the running API** (temp admin token, real rows, restored afterwards):

```
using groq openai/gpt-oss-20b
baseline          api: true  chat: true
chat off       -> {"api":true,"chat":false}      then api: true  chat: false
global on      -> {"api":true,"chat":true}       then api: true  chat: true
api off        -> {"api":false,"chat":true}      rows: [{"scope":"api"}]
bulk enable    -> {"updated":1,"enabled":true}   then api: true  chat: true, rows: []
catalogue row     api: true chat: true enabled: true
picker             providers: 5 models: 230   aliases: (none configured)
PUT /system/aliases {"alias":"deep", ...} -> 200
picker aliases  -> [{"name":"deep","target":"openai/gpt-oss-20b","description":"Hard problems"}]
```

That also re-confirms the chat picker fix from the previous round: **5 providers, 230 models** for a
signed-in user, with `/accounts` and `/providers/:p/models` still refused to anyone without console
permissions.

Files split rather than allowlisted: `services/provider-model-list.ts` (the join, out of
`routes/providers.ts`) and `services/native-providers.ts` (the native-provider lookup, out of
`services/model-catalog.ts`). `bun run lint` clean in six workspaces, `bun run test` **357 pass /
0 fail / 35 files**, `check:budget` 208 files 0 fail; api, console and chat rebuilt, and both bundles
carry `Any state` / `Any price` / `API clients` / `Your groups`.

## Feature: sign in with a provider account - Mistral and OpenCode, one device grant - 2026-12-05

A provider key and a provider ACCOUNT are different credentials: an account is what a subscription
is spent through, and signing in with one has to happen in a browser, on the provider's site, with
the operator's own password. `services/provider-oauth.ts` drives that for any provider a descriptor
can describe.

**Why a device grant and not a loopback.** This stack runs in Docker, where a browser on the host
cannot reach a listener inside the container at `127.0.0.1:<port>` unless the port is published and
the address the operator's browser actually uses is known - two deployment facts nobody has at the
moment they click Sign in. The device flow needs neither: the browser goes to the provider, the
gateway polls. Copilot in this repo already worked that way.

- `POST /oauth/:provider/account/start` -> a user code, the verification URI, and the interval.
- `POST /oauth/:provider/account/poll` -> `pending` until the operator approves (RFC 8628:
  `authorization_pending` and `slow_down` are PROGRESS, and an omitted `interval` means five
  seconds - polling faster is what makes a working sign-in look stuck), then the tokens are written
  to an account and only an id comes back.
- `POST /oauth/:provider/account/renew` -> the refresh grant. Mistral's ID token lives an hour; an
  account with no key and no renewal path stops working after the first hour, which reads as the
  provider having banned the gateway.

**Mistral** is configured from published values: `auth.mistral.ai` (whose discovery document
advertises the device endpoint), the public client id their own CLI ships, `offline_access`, the ID
token as the bearer, and `x-external-organization-id` read from `GET /v1/users/me/workspaces` - the
organization is not derivable from the token. A personal account has no organizations, which is a
signed-in state, not a failure: the account is created and the header is simply not sent.

**OpenCode publishes no authorization server** - their CLI asks their own API which connect methods
an integration has, at runtime - so there is nothing to restate. Its flow is deployment
configuration (`OPENCODE_OAUTH_DEVICE_URL`, `_TOKEN_URL`, `_CLIENT_ID`, optional `_SCOPE`), the same
rule as SSO: an unset flow is a **missing button**, never a locked door. `GET /oauth/account-flows`
is what the console renders from, so the button appears exactly where it can work.

**One adapter, two credential kinds.** An account signed in this way stores no `apiKey`; the
OpenAI-compatible adapter gained an `authToken` option (Mistral passes `apiKey ?? accessToken`) and
an `x-external-organization-id` header from `orgId`. A keyed account keeps working untouched.

**Proof against the real Mistral IdP**, through the built API (temp user, then removed):

```
GET  /oauth/account-flows       -> [{"provider":"mistral","label":"Mistral account","flow":"device"}]
POST /oauth/mistral/account/start -> 200 {"userCode":"YD6eKp3n",
                                          "verificationUri":"https://auth.mistral.ai/oauth2/device/verify",
                                          "verificationUriComplete":true,"interval":5,"expiresIn":599}
POST /oauth/mistral/account/poll  -> 200 {"status":"pending"}          (before approval, as it must be)
POST /oauth/opencode/account/start -> 400 UNSUPPORTED                  (unconfigured flow: no button)
```

The human step is the only thing not executed: approving the code needs a Mistral account. Everything
up to it - the grant request, the interval, the pending poll - ran against their server.

Tests: `apps/api/tests/provider-oauth.test.ts` (12 cases: the published values, OpenCode appearing
only when configured, the device-code GRANT TYPE, no empty `audience`, the interval default, an
expiry becoming a timestamp, pending not being a parse failure, workspace parsing including "none",
and the bearer following the flow's declaration with a fallback). `bun run lint` clean in six
workspaces, `bun run test` **368 pass / 0 fail / 36 files**, `check:budget` 211 files 0 fail - the
endpoints went into `routes/account-oauth.ts` rather than the allowlisted `routes/oauth.ts`, which
may only shrink. api, console and chat rebuilt; the console bundle carries `Sign in with`, the code
panel and `/oauth/account-flows`.

## Feature: models.dev as the source of marks too, and the regex location that hid them - 2026-12-05

Two things from the models.dev docs were not being used: the `?type=all` catalogue parameter, and
the logos.

### `?type=all`

models.dev omits SPECIALISED model types from the default catalogue (embedding, rerank, image,
audio) and offers the complete set behind `?type=all` - which is 329 providers and 6.8 MB instead of
the default subset. A model this gateway routes but the snapshot has never heard of is exactly the
"no catalog entry" state that reads as a code bug: it is unpriceable, so `syncPrices` skips it, so it
never becomes routable. One line, same request, complete answer.

### Logos: fetched once, cached in Postgres, served from our own origin

The console had bundled SVGs for the twelve Waypoint providers and nothing for any other id - while
the catalogue shows whatever an account syncs, and models.dev lists 329 providers.

```
browser → GET /api/logos/openai.svg → provider_logos → (miss) models.dev/logos/openai.svg
```

- **One row per provider** (`provider_logos`), filled on first request and again after a price sync
  (`POST /prices/sync` warms every mapped provider, fire-and-forget). A console reload is a local
  read, and the response carries `Cache-Control: public, max-age=86400` + an ETag, so a browser asks
  once a day. The server table IS the cache - a second, client-side copy would be the same bytes
  cached twice.
- **A 200 that is not an SVG is refused, not stored.** An HTML error page or JSON refusal cached
  under an image URL is unrecoverable: the row now exists, so nothing ever refetches it, and the
  broken mark survives every later fix. Both the content-type and the body have to agree.
- **Slugs are validated, not escaped** (`^[a-z0-9][a-z0-9._-]{0,63}$`): a slug reaches an upstream
  path and a cache key, so traversal is refused rather than encoded.
- **Public, like `/v1/models`.** An `<img>` cannot send a bearer token; gating it would mean
  fetching every mark through axios and turning it into a blob URL for a vendor logo.
- Web side: `providerLogos[slug] ?? remoteLogo(slug)` in the four places that render a mark, so the
  bundled assets still win for the twelve (instant, offline) and models.dev covers the rest.
- An unknown slug gets models.dev's own generic sparkle mark, which is the right answer: it is a
  mark, just a generic one, and the initials fallback stays for when the API itself is unreachable.

### The bug this uncovered

`/api/logos/openai.svg` answered **404 from nginx** while the API answered **200** when called
directly. Both confs carry `location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2)$` for the
hashed asset files, and a REGEX location outranks a plain prefix - so `/api/` never proxied a path
ending in `.svg`. Fixed with `^~` on the prefix (the same trap `/cap/` hit, §31 of AGENTS): every
proxied path ending in a static-file extension was affected, not just logos.

**Proof** (through the real stack, both origins):

```
curl :3000/api/logos/openai.svg     -> 404 (nginx)             before ^~
curl :3000/api/logos/openai.svg     -> 200 image/svg+xml 3695B  after
curl :3100/api/logos/anthropic.svg  -> 200 image/svg+xml  355B
second hit                          -> 200, 5.6ms, ETag "1796481884580", max-age=86400
provider_logos rows                 -> anthropic 355, openai 3695
/models.dev/logos/unknown.svg       -> 200, generic sparkle mark (cached, not an error)
```

Tests: `apps/api/tests/provider-logos.test.ts` (7 cases: the documented URL, slug validation
including traversal, and an SVG being required by BOTH content-type and body). `bun run lint` clean
in six workspaces, `bun run test` **375 pass / 0 fail / 37 files**, `check:budget` 214 files 0 fail;
api, console and chat rebuilt, and both bundles carry `/api/logos/`.

**Not used: `models.json`.** Provider-agnostic canonical model metadata would be a grouping feature
(canonical model → the providers serving it), and there is no reader for it here yet - the catalogue
is deliberately one row per `(provider, model)`. Fetching it without a reader is the bug class this
repo keeps finding.

## Feature: the provider catalogue is everything models.dev knows, and it routes - 2026-12-05

The Providers page listed twelve. The gateway could already reach a wider world - `account.endpoint`
is a free field and most vendors speak the OpenAI chat protocol - but nothing said so, and an
account added for an unknown id was skipped by `ProviderRouter` with `if (!adapter) continue`, whose
symptom is "All providers in fallback chain exhausted", i.e. every provider looks down.

- **`catalog_providers`** holds every provider models.dev describes (329 today): id, name, the
  documented base URL when there is one, docs link, SDK package, env var names. Written by the SAME
  sync that writes prices - a second fetch of that 6.8 MB document would be the expensive half of a
  daily job done twice.
- **`GET /providers`** answers the twelve configured specs first (`configured: true`, with their
  capabilities) and then everything else (`configured: false`, with `defaultEndpoint` where
  models.dev documents one). The page splits them: the supported grid, then a searchable
  "Also available" list with a "show 50 more" step - and each row is a link, so adding an account for
  one is the same form as any other provider.
- **`generic-adapter.ts`** is the fallback the router now uses for any id without a spec: an
  OpenAI-compatible endpoint with **no capabilities claimed** (tools, vision and `stream_options`
  off - guessing yes turns an unsupported field into a 400 on the first request). A spec still wins,
  because the registry is consulted first.
- **Discovery** falls back to `${account.endpoint}/models` with a bearer for a provider with no
  spec. Without it a catalogue account could be added and never synced: listed, routable in
  principle, permanently empty.

**Proof, against the running stack:**

```
POST /prices/sync            -> catalog rows: 329
GET  /providers              -> 200 | configured: 12 | catalogue: 323 | 302 with a documented endpoint
                                sample: {"name":"perplexity","label":"Perplexity","endpoint":null}
```

and a real request through the fallback (an account for `perplexity`, an id this build has no spec
for, pointed at an echo server):

```
providerService.chat({model:"sonar"}) -> "pong from a catalogue provider"
upstream saw                          -> [{"url":"/v1/chat/completions","auth":"Bearer pplx-test"}]
```

Tests: `apps/api/tests/catalog-providers.test.ts` (3 cases: the four facts kept and `models` dropped,
a nameless provider still listed under its id, no base URL as `null` rather than `""` - an empty
string pre-fills an input with nothing and passes a truthiness check). `page-documents.test.ts` was
updated to assert `location ^~ /api/` rather than the old plain prefix.

`pricing.ts` crossed 300 lines and was split: `services/catalog-providers.ts` owns the mapping and
the write (and is where the provider-metadata concern belongs - prices are the other half). `bun run
lint` clean in six workspaces, `bun run test` **378 pass / 0 fail / 38 files**, `check:budget` 217
files 0 fail; api and console rebuilt, and the console bundle carries `Also available`,
`Search providers` and `endpoint required`.

## Fix: search never left the process, and a tool loop could end on an empty bubble - 2026-12-05

Reported as "search stopped working", with a reply that said the model cannot search and a second
turn that rendered as nothing.

### The tool never reached the provider

`web_search` was built into the request, then dropped by the adapter: `groq`'s spec carried
`tools: false` for the WHOLE provider (its older models reject a `tools` array), so
`OpenAICompatibleAdapter.toolFields()` returned `{}` for every model on it - including
`openai/gpt-oss-120b`, which models.dev says has `tool_call: true`. The model never saw a tool, said
"it cannot perform live web searches", and nothing in any log mentioned a drop.

Tool support is a **model** capability. Fixed at the two layers that own the fact:

- `services/model-capabilities.ts` - `modelTakesTools(model)` reads the catalogue's `tool_call`;
  `false` narrows, unknown does **not** (a stale snapshot must not strip tools from every client).
- `provider.ts` - `tools: effectiveTools`, **assigned, not conditionally merged**. The old
  `...(effectiveTools?.length ? { tools } : {})` left the caller's own array in place whenever the
  gateway added none, which is the opposite of the gate's purpose.
- `groq`'s spec is `tools: true`: it means "this wire format accepts the field", and the per-model
  gate carries the exceptions.

### The loop could end with no text

Reproduced against the real provider: `web_search` → `fetch_url` → `fetch_url` … until
`MAX_MCP_ROUNDS`, then `done` with `finish_reason: stop` and **zero text** - the empty bubble in the
report. The tools worked; nobody ever asked for a summary. The cap now runs **one final tool-free
turn** ("Stop searching. Summarise what you already found…") and streams its prose. If even that
says nothing, a sentence says so, because an empty bubble is indistinguishable from a broken gateway.

### Proof (real provider, real requests)

```
before: [webSearch] text="I'm not able to perform live web searches…"  events=reasoning,usage,done
        (tools array captured upstream: [] - the adapter dropped it)

after:  events: reasoning, tool_call:web_search, tool_result, tool_call:fetch_url, done
        text: "The search results highlight three prominent technology stories from today…"
```

The first two turns of that reproduction also confirm the second bug: before the closing turn the
stream ended with `tool_call:fetch_url, done` and `text: ""`.

Regression proof is structural (`apps/api/tests/tool-surface.test.ts`, 4 cases) because the contracts
are a one-line capability lookup and an assignment: the gate is the catalogue's `tool_call`, the tool
list is **assigned**, groq's wire says `tools: true`, and the cap runs the closing turn.

### Also: the shell badge sits beside the name

`Chat` / `Console` were `ms-auto`, which pushed them to the far edge of the sidebar row - 200px of
empty space between the word "Waypoint" and its own label. They are `ms-1` now, so the badge reads as
part of the name (`Waypoint Chat`) rather than as a second column.

`bun run lint` clean in six workspaces, `bun run test` **382 pass / 0 fail / 39 files**,
`check:budget` 219 files 0 fail - `provider.ts` stayed inside its allowlisted budget by moving the
capability lookup to `services/model-capabilities.ts`, so the allowlist did not have to grow. api,
console and chat rebuilt.

## Round: the dashboard becomes cards and rows, the log becomes a page, and replay is gone - 2026-12-05

### Usage by model: five cards, everything in a drawer

The table had eight numeric columns. On a phone that is a sideways scroll where the one column that
identifies the row - the model name - is the one off-screen (the screenshot in the report shows
exactly that: "Model Name … Requests …" and a scrollbar). A card leads with the name and carries
three figures: requests, tokens, cost. **Five** fit one screen without scrolling and read as a
ranking; the long tail is one tap away in a `ResponsiveDialog` (sheet on a phone, dialog on desktop)
that renders **the same row component**, so nothing has to be re-learned.

### The dashboard's request log: model, status, when

Eight columns inside a page that already scrolls. A row is now the status badge (2xx neutral, 4xx
amber, 5xx red), the model, and "12m ago" - the question a dashboard answers is "is anything wrong
right now". Token counts, latency, cost, attribution and the upstream error text belong on a surface
someone chose to open, so "Show more" goes there.

### `/requests`: the log as a page

New console page (nav row + route), one row per request: a colour rail, model + provider + time, cost
and latency, status badge. Clicking a row opens the detail drawer, which reuses `RequestDetailPanel` -
already the one implementation of "everything about this request" - with replay removed. Search is
client-side over the page's own rows (the question is "where is the one I just made"), pagination is
server-side, and the range selector lives in the header on desktop and under it on a phone.

`RecentRequest` moved out of the 280-line table component into `lib/request-row.ts`: three surfaces
imported a whole table to name a type. `recent-requests-table.tsx` is deleted with the dashboard table
it existed for, and `recent-request-rows.tsx` holds the row, the badge and the tone rule that the
dashboard and the log page share.

### Replay is removed

`routes/replay.ts`, `services/request-replay.ts`, `RequestBody` (schema + table), the `body`
relation, the `replayBody` field that every log entry carried, `replay-card.tsx`, its place in the
detail panel and `tests/billing-replay.test.ts`. It cost a write on every request to serve a flow
that ran rarely; the log page answers "what happened" without re-running anything.

**Proof, against the rebuilt stack:**

```
POST /api/requests/abc/replay      -> 404      (the route is gone, not 401-gated)
POST /api/requests/abc/replayable  -> 404
GET  /api/tokens/requests?range=days -> 200     (the list the page reads is untouched)
console /requests                  -> 200
console bundle                     -> "Show all ", "Filter this page", "Nothing matches that filter"
api image                          -> no replay route, schema has no RequestBody
postgres                           -> request_bodies GONE (db push dropped it)
```

Two rebuild traps worth recording: `docker compose up -d --build` twice served a **stale** console
image (the bundle did not contain the new page until `docker compose build console` was run
explicitly and then `up -d`), and the app image had been carrying the old Prisma schema, so its
entrypoint kept recreating `request_bodies` after a manual drop - the removal only took once the
schema, the build and the container agreed.

`bun run lint` clean in six workspaces, `bun run test` **366 pass / 0 fail / 38 files** (one file
fewer: the replay tests went with the feature), `check:budget` 216 files 0 fail; api and console
rebuilt.

## Round: the dashboard reads like a console - card sections, activity strips, and cards for users - 2026-12-05

The reference is the OpenCode console's activity page, and the shape worth borrowing is the section:
a title, a one-line subtitle, a **Details** action on the right, a thin activity strip, then rows.
That is one card per question rather than a table per dataset.

- **`Models` / `Users`** are cards now, with `Most used in this range` / `Most active in this range`
  as the subtitle and a count as the meta. Five rows each (requests, tokens, cost), the rest behind
  *Show all N*, which opens the same `ResponsiveDialog` the model cards already used - so the two
  breakdowns are one component shape with a different row inside, not two products.
- **The user table is gone** (`usage-by-user-table.tsx`, `usage-by-model-table.tsx` and
  `usage-table.tsx`, the generic table both of them were instances of). Their row types moved to
  `lib/usage-rows.ts`: the cards needed to name a row, and importing an 84-line table to do it is how
  three files end up owning one interface.
- **Request log** got the same shell: subtitle, a **Details** button that goes to `/requests`, an
  `ActivityStrip` above the rows (requests per bucket - did traffic stop, or is it bursting), then
  the badge/model/age rows from the previous round.
- **`ActivityStrip`** is deliberately not a chart: one value per bucket, no axis, no legend, 40px
  tall, the tallest bucket gets the only weight. Two charts already sit above it; a third would be
  answering a question nobody asked at that point on the page.

Nothing new from shadcn: `Card`-style surfaces come from the app's own bordered-list convention,
`Button`/`Badge`/`ResponsiveDialog`/`Skeleton` are the existing primitives, and the strip is 25 lines
of spans.

**Proof**: console rebuilt (`docker compose build console` then `up -d`), bundle carries
`Most used in this range`, `Most active in this range`, `Show all ` and `Details`; `/` answers 200.
`bun run lint` clean in six workspaces, `bun run test` 366 pass / 0 fail / 38 files, `check:budget`
216 files 0 fail.

## Round: the dashboard stops explaining itself, and the log graph shows what just happened - 2026-12-05

- **The unpriced note is gone.** "11 requests in this range had no models.dev price…" was an apology
  printed under the numbers. The fact is still in the data (`totals.unpriced`), and where it matters -
  a row that costs $0.0000 - both request surfaces already say so with `unpriced` on the row. A note
  under the headline figures was the only place it arrived as a complaint.
- **Descriptions that restated the title are gone**: "Cost and tokens per bucket." above the two
  charts, "Spend per bucket in the selected range", "Input + output tokens per bucket", and the
  "Most used in this range" / "Most active in this range" / "The newest requests in this range" lines
  under the three sections. What is left is data: `7 in range`, `Newest 50`. `TokenChart`'s
  `description` became optional rather than passing empty strings.
- **Models show tokens instead of cost, with the provider's mark.** Cost per model is a billing
  question the request log answers exactly; the card is a ranking, so the second figure is tokens
  (`input + output`). The logo comes from a new `provider` on each `byModel` row: the SQL now picks a
  representative with `mode() WITHIN GROUP (ORDER BY provider)` - the provider that served most of
  that model's requests, which is the right mark when one id is routable through several. The naming
  join moved to `services/analytics-models.ts` (one query for every name, not one per row), which is
  also what kept `analytics.ts` inside its allowlisted budget.
- **The request log's graph is the newest 50 requests, tokens AND cost.** The strip showed requests
  per bucket over the selected range - "was there traffic" - which is a different question from "what
  just happened". `RequestPulse` draws fifty requests oldest-to-newest with two areas on **two axes**:
  tokens on the left, cost on the right, because a turn is thousands of tokens and a fraction of a
  cent and a shared axis flattens cost to zero. It ignores the range selector on purpose: fifty
  requests are the last fifty either way.

**Proof**: `/tokens/analytics?range=days` returns `provider` on every model row -
`[{"model":"deepseek-v4.1-flash","provider":"opencode_go","name":"DeepSeek V4.1 Flash 1017"},
{"model":"openai/gpt-oss-20b","provider":"groq",…}]` - and the rebuilt console bundle carries
`Newest 50` and `in range`, with zero occurrences of `Cost and tokens per bucket`. `/` answers 200.
`bun run lint` clean in six workspaces, `bun run test` 366 pass / 0 fail / 38 files, `check:budget`
217 files 0 fail (the naming join's move took `analytics.ts` from 344 back to 338, inside its
allowlisted number).

**Correction, same round:** the request-log pulse is a **bar** chart, not an area chart. Each x is one
discrete request, so a line between two unrelated calls invents a value in between - bars say "this
is what that request cost" without implying anything about the gap. Two bars per request (tokens,
cost) on two hidden axes, `maxBarSize` 6 so fifty pairs stay legible at phone width, and the SVG
gradient the area version needed is gone with it. Rebuilt and served; the bundle carries
`barCategoryGap`/`maxBarSize` and no `pulse-tokens` gradient.

## Fix: the model breakdown only lists models it can name - 2026-12-05

`Usage by model` ranked every id the gateway had ever routed, including ones the price snapshot cannot
name: `codex/m`, `opencode_go/nope`, `definitely-not-a-real-model-xyz`, `mistral/qwen3.8-27b`. On a
card, an unnamed id renders as a raw string with no mark and no label, which reads as a broken row
rather than as a model - and the same rows can carry `provider: "unknown"`, which is not a provider
at all but what `recordRequest` writes when nothing resolved one.

The rule now lives in the naming join (`services/analytics-models.ts`), because naming and visibility
are the same judgement: a row this file cannot name is a row no card can show. **Unnamed ids and
`unknown` providers are dropped from the breakdown only** - their requests still count in the totals
and still appear in the request log, because history is history, and the next `POST /prices/sync`
(`?type=all`) is what turns an unnamed id into a named one.

**Proof**, against the running API, over `range=total` for the busiest account:

```
grouped model rows -> 27   shown -> 22   dropped -> 5
  drop opencode_go/definitely-not-a-real-model-xyz | name in catalog: (none)
  drop codex/gpt-oss-20b                           | name in catalog: (none)
  drop codex/m                                     | name in catalog: (none)
  drop opencode_go/nope                            | name in catalog: (none)
  drop mistral/qwen3.8-27b                         | name in catalog: (none)
```

A `range=days` window has 7 grouped rows and drops **0**, which is the part that matters: the filter
is not removing models that are merely less used. Every one of the 22 shown rows has a display name
(`DeepSeek V4.1 Flash 1017`, `Codestral 25.08`, `GLM-5.3`, …) - including ids that were unnamed before
the `?type=all` price sync, which is the other half of why this looked broken.

Tests: `apps/api/tests/analytics-model-filter.test.ts` (3 cases: unnamed dropped, `unknown` dropped,
and `analytics.ts` holds no second copy of the rule). `bun run lint` clean in six workspaces,
`bun run test` **369 pass / 0 fail / 39 files**, `check:budget` 218 files 0 fail; api rebuilt.

## Round: the Providers page - promoted catalogue entries, one search, lettered tail - 2026-12-05

- **Logos on the provider page.** `ProviderDetail` read `providerLogos[providerName]` only, so a
  catalogue provider (anything models.dev lists that this build has no spec for) drew an empty box
  where every supported provider has a mark - "why no logo" on the AI Power Grid page. It falls back
  to `remoteLogo()` now, the same lookup the cards and the tail use.
- **Zhipu promoted, with endpoint choices.** `zhipuai` (Zhipu AI) and `zhipuai-coding-plan` sit beside
  the supported providers, because they are the GLM entries people come for and a 300-row tail is the
  difference between supported and findable. Each carries a **dropdown**: its own documented base
  plus the rest of the family (`open.bigmodel.cn` and `api.z.ai`, pay-as-you-go and `/coding/`), since
  which host an account uses is a regional/quota decision. Data, not a hardcoded URL list: the family
  is derived from the catalogue's own rows, and the add dialog already renders a select when a
  provider has more than one endpoint.
- **No duplicates between the grids.** Dedupe now tracks both vocabularies: models.dev keys by kebab
  (`opencode`, `github-copilot`) while the gateway uses snake (`opencode_zen`, `github_copilot`), so
  matching on the gateway id alone listed OpenCode twice. `GET /providers` puts `modelsDevId` on every
  spec'd entry and drops any catalogue row whose id a card already covers (or whose id was promoted).
- **The tail lost its heading** ("Also available" + count) and gained **A–Z letter headers**, sticky,
  with `#` for a leading non-letter and no empty buckets. Sorting is alphabetical by label in both
  groups.
- **One search, at the top.** It filters both grids and reports `N matches`. A search that only
  filtered the tail made supported cards look like they were not in the results at all.
- **Every card carries its id** under the label, in the same monospace the model rows use: the id is
  what an account stores and what the URL path holds, and the label is neither.
- **OpenCode Zen's mark** is models.dev's `opencode.svg` now - the bundled asset was an older glyph.

**Proof**, against the running API (temp admin user, deleted in `finally`):

```
GET /providers -> total 331 | promoted 2 | configured 12 | tail 317
promoted -> [{"id":"zhipuai","endpoints":2,"first":"https://open.bigmodel.cn/api/paas/v4"},
             {"id":"zhipuai-coding-plan","endpoints":2,"first":"https://open.bigmodel.cn/api/coding/paas/v4"}]
duplicate ids: 0 | supported ids also in tail: []
console /providers -> 200 | bundle: "Search providers" 1, "Also available" 0
```

The catalogue assembly moved to `services/provider-catalogue.ts` (the route keeps the permission and
the envelope), which is also what kept `routes/providers.ts` inside its allowlisted budget.
`bun run lint` clean in six workspaces, `bun run test` 369 pass / 0 fail / 39 files,
`check:budget` 219 files 0 fail; api and console rebuilt.

## Fix: the logos that "did not load" were the same grey sparkle, and the ones with none were broken images - 2026-12-05

Two different failures wearing the same symptom.

### models.dev answers a PLACEHOLDER with a 200

`GET models.dev/logos/{id}.svg` returns a generic sparkle for any provider it has no mark for -
`together`, `moonshot`, `novita` all came back as the identical 1.4 KB drawing. That is what a
"missing" logo looked like: a real SVG, cached, rendered, and saying nothing about which provider the
row was. Worse, caching it **blocked every later retry** - the row existed, so nothing refetched.

- `isPlaceholder()` matches the drawing by a marker in its path data (`M9.8132 15.9038`), not by byte
  length: a size check passes a real logo of the same size and fails the day the placeholder gains a
  byte.
- A placeholder is now treated as a **miss** and never stored.
- The second source is **LobeHub's icon set** (`@lobehub/icons-static-svg` over jsDelivr), which has
  a mark for essentially every provider: `together`, `moonshot`, `novita` all resolve. Slugs are the
  provider id, then a small alias map (`zhipuai` -> `zhipu`, `github-copilot` -> `github`,
  `fireworks-ai` -> `fireworks`), then the id with `-coding-plan` stripped - a plan is an account
  type, not a brand.

### A 404 rendered as a broken image

`ProviderIcon` fell back to its initials tile only when it had **no src**, and `remoteLogo()` always
returns a URL - so a provider with no mark anywhere rendered a torn-page glyph instead of the tile.
An `onError` now flips to the same initials fallback.

**Proof**, through the console origin against the rebuilt API:

```
before: together 1421, moonshot 1421, novita 1421   (the identical placeholder)
after:  together  577, moonshot 4028, novita   291   (LobeHub marks)
        anthropic 355, groq 680, deepinfra 14898, cerebras 3355, zhipuai 295,
        openrouter 604, hyperbolic 1297, deepseek 3927          -> all real, none placeholder
        lighthouse 404                                          -> initials tile, not a broken image
provider_logos: 312 real rows after purging 11 cached placeholders; together/moonshot/novita re-cached
```

Tests: 3 more in `apps/api/tests/provider-logos.test.ts` (the placeholder matched by drawing, the
lobe slug order, and that an id which is already the slug is not tried twice). `bun run lint` clean in
six workspaces, `bun run test` **372 pass / 0 fail / 39 files**, `check:budget` 219 files 0 fail; api
and console rebuilt.

## Round: Add Account is a responsive drawer, and its priority picker is a Select - 2026-12-05

The last plain `Dialog` in the app (noted in the earlier audit as "740 lines, needs its own pass") is
a `ResponsiveDialog` now: a bottom sheet on a phone, a dialog on a desktop, with the form as the
scroller and the submit **pinned to the footer** via `form="add-account-form"` - on a phone the form is
taller than the drawer, and a submit that scrolls away is how a form looks broken. The trigger moved
outside the shell, because `ResponsiveDialog` renders two different primitives and therefore owns no
trigger of its own; a caller-supplied trigger is still honoured.

Two controls were the reason it felt heavy:

- **Priority** was a `Popover` + `Command` palette with its own search box - three interactions and two
  nested portals to pick a number from 1 to 5. It is a `Select` with a five-item `items` map (so the
  closed trigger reads `1 (highest)`, not `1`).
- **Provider** keeps its `Select` but the logo lookup gained the `remoteLogo()` fallback: with 331
  providers in the catalogue, most have no bundled asset and the picker drew a broken image for every
  one of them.

`bun run lint` clean in six workspaces, `bun run test` 372 pass / 0 fail / 39 files, `check:budget`
219 files 0 fail; console rebuilt (`docker compose build console` then `up -d`), the bundle carries
`add-account-form` and `1 (highest)`, and `/providers` plus `/providers/zhipuai` answer 200.

## Round: two OpenCode lanes, separate Zhipu endpoints, and a quieter Add Account form - 2026-12-05

- **OpenCode Zen and Go are separate marks** (`opencode.svg` / `opencode-go.svg`, one import each in
  `lib/logos.ts`), because they are separate accounts with separate bases and sharing one glyph made
  the two rows indistinguishable in every list. **Upstream publishes no distinct "go" mark**: models.dev
  serves byte-identical SVGs for `/logos/opencode.svg` and `/logos/opencode-go.svg`, LobeHub has no
  `opencode-go` slug, and neither their repository tree nor their site exposes one. So the second file
  currently holds a copy of the brand mark, and dropping the real asset in is a one-file change - no
  call site, no mapping, nothing else.
- **Zhipu AI and Zhipu AI Coding Plan no longer share endpoints.** Each promoted entry lists **only its
  own** documented base; the family dropdown let a coding-plan key be pointed at the pay-as-you-go base
  and vice versa, which is a valid key against the wrong product. A provider with one endpoint renders
  the read-only field, which is what both now are.
- **The Add Account form lost its prose.** The priority sentence ("1 = most important, 5 = least…") and
  the client-identity paragraph both restated the control directly above them, and `Endpoint (optional)`
  said optional twice. What is left is what a status message carries (a sign-in waiting on the
  browser), not commentary under every field.

**Proof**, against the rebuilt API (temp admin user, deleted in `finally`):

```
zhipuai              -> endpoints ["https://open.bigmodel.cn/api/paas/v4"]        (1, its own)
zhipuai-coding-plan  -> endpoints ["https://open.bigmodel.cn/api/coding/paas/v4"] (1, its own)
```

Console bundle: `1 = most important` **0** occurrences; `/providers/zhipuai` answers 200. `bun run
lint` clean in six workspaces, `bun run test` 372 pass / 0 fail / 39 files, `check:budget` 219 files
0 fail; api and console rebuilt.

## Round: Configured and Personal sections, one card everywhere, and an explicit configured flag - 2026-12-05

The page answered "which providers exist" but not "what am I running", which is the question an
operator opens it with.

- **Configured** is the first section: every provider with an account (5 on this instance - groq,
  mistral, codex, opencode_zen, opencode_go). **Personal** follows with the starting grid, and the
  A–Z tail after it. A provider appears in exactly one group, so nothing is listed twice.
- **One card for all three.** The grid card was inline JSX duplicated per group; it is
  `ProviderCard` now, `h-full` so a row of cards matches height, and used by Configured, Personal and
  every tail row's neighbour - a provider does not change size because of which list it landed in.
- **Explicit configured state in the tail.** A green dot was the only signal on 300+ rows; each row
  carries a `Configured` / `Not configured` badge now, so "is this set up" is readable without
  hovering.
- **`anthropic`, `openai`, `github_copilot` moved to the alphabetical list.** They are
  `primary: false` on the server: the page opens with the providers an operator is expected to set up,
  and these three are reached by signing in with an existing subscription or by pasting a key into a
  client. Their spec - capabilities, discovery, quota - is untouched; only the position changes.

**Proof**, against the running API (temp admin user, deleted in `finally`):

```
configured -> ["groq","mistral","codex","opencode_zen","opencode_go"]
personal   -> ["zhipuai","zhipuai-coding-plan","google","deepseek","xiaomi_mimo"]   (deepseek_web filtered by the page)
tail       -> 320 | contains anthropic/openai/github_copilot: [true, true, true]
```

Console rebuilt; the bundle carries `Personal`, `Configured` and `Not configured`, and
`/providers` answers 200. `bun run lint` clean in six workspaces, `bun run test` 372 pass / 0 fail /
39 files, `check:budget` 219 files 0 fail.

**Search counter, inside the field.** The `N matches` caption sat outside the input, which read as an
unrelated label beside a control it described and shrank the field on a phone. It is inside now, at
the field's trailing edge (`end-2.5`, `pointer-events-none`, `aria-live="polite"`), with `pe-20` on the
input so the text cannot run beneath it - and it says `N matched`, which is what the field just did.

**Provider state is a three-colour dot, not a word.** `Configured` / `Not configured` told half the
story: a provider whose credential expired eight hours ago still read "Configured" in every list, and
routing then failed exactly when someone trusted it. Every card and every row now carries the same
indicator (`lib/provider-health.ts`):

| dot | meaning |
|---|---|
| grey | no account - "not set up" |
| **red** | an account that cannot serve: credential expired, session lapsed, switched off, or no credential at all |
| **green** | at least one account can serve |

The words live in the accessible name and the tooltip (`Credential expired`, `Switched off`, `No
credential`, `Ready`), so the dot is not colour-alone. The judgement reads **every** account of the
provider, not the first one: one healthy credential is what routing will find, so the card is green
even when a sibling row is broken - and red only when nothing can serve. `tokenExpiresAt` is Unix
seconds while `sessionExpiresAt` is ISO, and reading them as one unit is how an expiry lands 50 years
out.

Tests: `apps/web/tests/provider-health.test.ts` (7 cases - grey/red/green, the seconds-vs-ISO trap,
a switched-off sibling, one healthy sibling outvoting it, and an account with no credential counted
as unusable). Console rebuilt, bundle carries the three labels; `bun run lint` clean, `bun run test`
**379 pass / 0 fail / 40 files**, `check:budget` 220 files 0 fail.

## Fix: models.dev is a source of IDs, not only of prices - 2026-12-05

Mistral's provider page listed 25 models and was missing DeepSeek, GLM and the Qwen ids entirely.

The cause was a single line of ownership: `buildModelCatalog` assembled the catalogue **from
`Account.models`** - whatever the provider's own `/models` returned - and then intersected it with the
price snapshot. Mistral's `api.mistral.ai/v1/models` lists 25 ids under its own brand and none of the
ids it fronts for other vendors; models.dev's `mistral` provider lists 58. So the third-party ids were
routable upstream and absent from every surface here: unlisted, unpickable, invisible.

`services/catalog-model-ids.ts` unions the price snapshot's ids into the catalogue per provider, on
every build:

- **Union, not replace**: the synced list is what the provider itself claims and stays first, so a
  fresh sync is never overruled by a stale snapshot.
- **Only providers with an active account** are extended - this answers "what can we route to now",
  not "what does models.dev describe" (the Providers page answers that, separately).
- The price table is the join that keeps it honest: an id models.dev knows but has never priced cannot
  be shown or costed, and the builder drops it downstream.

`GET /providers/:provider/models` got the same union, so the provider page is where an operator looks
and finds them.

**Proof**, against the running API:

```
catalog mistral ids      -> 29   (25 synced + 4 new; the other 29 of the 58 are disabled on this instance)
third-party present      -> ["deepseek-v4-1-flash-1017","glm-5-2","zai-glm-5-2","zai-glm-5-3","zai-glm-5-3-flash","zai-glm-5-4"]
provider page ids        -> 58   | has deepseek: true
chat surface             -> [{"id":"deepseek-v4-1-flash-1017","name":"DeepSeek V4.1 Flash 1017","ctx":1048576}, …]
```

`model-catalog.ts` came out 20 lines shorter than it went in (the id collection moved to its own
module). `bun run lint` clean in six workspaces, `bun run test` 379 pass / 0 fail / 40 files,
`check:budget` 221 files 0 fail; api rebuilt.

## Round: the override card is gone, and Edit Account is the Add Account form - 2026-12-05

- **"Endpoint and headers" removed** from every provider page: `ProviderOverrideCard` and its
  `GET`/`PUT /config/:provider` calls, the per-row header editor, the "an override is active" line and
  the component itself. The API route and `ProviderConfig.customHeaders` stay, because that column is
  still read - it is the caller-level overlay `withCustomHeaders` merges under the provider's own
  headers, and the client-identity profiles sit in that same seam. Removing the read as well would be a
  schema change, not a UI one, and nobody asked for that.
- **`edit-account-dialog.tsx` is deleted.** Its 278 lines were the add form again - the same seven
  fields, the same endpoint branches, the same validation - differing only in POST vs PATCH. The one
  component is `AccountDialog({ provider?, trigger?, account? })`: `account` turns it into edit mode
  (title, subtitle, `Save` instead of `Add Account`, and a PATCH that omits an empty key so clearing the
  field does not wipe a working credential). Net **-224 lines**, and the two forms can no longer drift
  apart, which is exactly how the client-identity select had ended up in one of them.

**Proof**: console rebuilt (`build` then `up -d`); the served bundle has **0** occurrences of
`Endpoint and headers` and carries `An empty key keeps the stored one` (the edit-mode subtitle) once;
`/providers/mistral` and `/providers/codex` answer 200. `bun run lint` clean in six workspaces,
`bun run test` 379 pass / 0 fail / 40 files, `check:budget` 221 files 0 fail.

**Cross-sync: a model sync no longer deletes the catalogue's ids.** The sync wrote
`Account.models = <the provider's own /models list>` on every run, so on Mistral it replaced 58 ids
with 25 - the moment a sync landed, `deepseek-v4-1-flash-1017`, `glm-5-2` and the Qwen ids (which
`api.mistral.ai/v1/models` never lists, because they are fronted for other vendors) disappeared from
the provider page and from routing, since `capableAccounts` matches on that column. That is the
"models show, then only the API's ones remain" flicker.

The sync now writes the **union**: the provider's list plus the models.dev ids for that provider,
joined through `model_prices` (the table `syncPrices` writes, so the union is vetted rather than
growing from nowhere). Stable in both directions - a price sync adds ids, a model sync keeps them.

```
before sync -> page ids: 58 | deepseek present: true
sync        -> 200
after sync  -> page ids: 58 | deepseek present: true
account.models -> 58 | deepseek present: true      (was 25 before this fix)
```

## Fix: working accounts were flagged invalid because the list blanks every credential - 2026-12-05

The red health dot appeared beside providers that were serving traffic fine. The dot was right about
what it could see, and what it could see was nothing: `GET /accounts` **strips every credential field**
(`apiKey: undefined`, `sessionCookie: undefined`, and `accessToken`/`sessionToken` were not selected at
all), so `provider-health.ts` concluded "no credential" for every keyed provider - and a red dot beside
a working account is worse than no dot, because it teaches the operator to ignore it.

- **The API now reports presence**: `hasCredential: boolean`, derived where the secrets are visible and
  still never sent. Presence is not a secret; the value does not leave. `accessToken`/`sessionToken`
  are selected only to derive it and are stripped in the same map that strips the key.
- **The client reads it first**, and only falls back to the field heuristics for an older API. A
  credential that is present but *expired* still goes red - that is the case the dot exists for.

**Proof**, against the running API:

```
codex        hasCredential=true  apiKey=undefined  masked=-                        expires=1797385435
groq         hasCredential=true  apiKey=undefined  masked=gsk_MD••••••••SygZ        expires=-
mistral      hasCredential=true  apiKey=undefined  masked=mstrl_••••••••YhVW        expires=-
opencode_go  hasCredential=true  apiKey=undefined  masked=oc_sk_••••••••wo3M        expires=-
```

(before: every one of those had `apiKey=undefined` and no `hasCredential`, which the dot read as
invalid). Console bundle contains `hasCredential===!0?"credential":…`.

Tests: 3 more in `apps/web/tests/provider-health.test.ts` (presence from the new flag, a masked key
with no flag still not readable as present, and `hasCredential: false` red). `bun run lint` clean in six
workspaces, `bun run test` **382 pass / 0 fail / 40 files**, `check:budget` 221 files 0 fail; api and
console rebuilt.

## Feature: pin a provider, and filter the page with multi-select chips - 2026-12-05

- **Pinning is per user, not per instance.** `pinnedProviders: string[]` lives in the existing
  `UserSettings.settings` blob next to `autoSyncProviders` - no schema change, no new endpoint;
  `PATCH /settings` already merges a key. A provider is shared infrastructure, so "I care about this
  one" belongs to the person looking at it.
- **Pinned is its own section, first**, in pin order (pinning is pointless if it is then sorted
  alphabetically). Every card and every tail row carries a star: inside a `<Link>`, so the click
  calls `preventDefault` + `stopPropagation` - pinning is not navigating.
- **Multi-select chips**: `Pinned`, `Configured`, `Personal`, `Catalogue`. Union semantics, and **no
  chip selected means everything** - the same rule the rest of the app uses for an allowlist with no
  entries, so a cleared filter never reads as "show nothing". `Clear` appears only when something is
  selected.
- Groups subtract by priority (Pinned -> Configured -> Personal -> tail) so a provider that is both
  pinned and configured renders once; the chips decide which groups are visible, and the search
  applies to all of them.

**Proof**: `PATCH /settings {pinnedProviders:["groq","mistral"]}` -> 200; `GET /settings` returns
`["groq","mistral"]`, and a second pin merges to `["groq","mistral","codex"]` (the route merges, which
is what makes adding one preserve the rest). Console rebuilt with `--no-cache` and
`up -d --force-recreate`: `pinnedProviders`, `Pin to the top` and `"Pinned"` are in the served
`Login-*.js` chunk (the shared chunk, not `index-*.js` - grepping only the index chunk reported
"missing" for a feature that was deployed). `bun run lint` clean in six workspaces, `bun run test`
382 pass / 0 fail / 40 files, `check:budget` 221 files 0 fail.

## Round: edit mode is edit mode, and an account is a row - 2026-12-05

- **The edit dialog no longer offers the add-only paths.** Unifying the two forms left three controls
  that only make sense when CREATING: the provider selector (an account's provider is its identity -
  PATCH has no field for it), the "Sign in with …" button and the OAuth device flow (both mint a NEW
  account), and the DeepSeek web email/password pair (PATCH carries no password). All four are hidden
  in edit mode, and the API-key field drops `required` there with `Leave empty to keep the stored key`
  as its placeholder - it was demanding a credential it then sent as `undefined`.
- **An account is a row, not a card.** The card took a third of a phone screen for one account: a
  padded header, a status dot, two metadata lines and five controls spread edge to edge. It is one
  `divide-y` row now, the density of the MCP server list and the model list beside it: dot, name,
  `priority · used · credential expiry` on one line, then a switch, a Test icon (with its own spinner
  and result glyph) and a `⋯` menu for Edit / Renew / Delete. Three accounts now fit where one did.
- **The dialog can be controlled.** Opening it from a menu item unmounted it (the item select closes
  the menu, which owns the content), so `AccountDialog` takes optional `open`/`onOpenChange` and the
  row renders it OUTSIDE the menu.

**Proof**: console rebuilt and force-recreated; the bundle carries `Leave empty to keep the stored
key`, `Account options` and the `priority` meta line; `/providers/groq` answers 200. `bun run lint`
clean in six workspaces, `bun run test` 382 pass / 0 fail / 40 files, `check:budget` 221 files 0 fail.

**Edit renders an edit affordance, and a controlled dialog renders none.** The unified dialog always
drew its default trigger - an `Add Account` button - so every account row that was already added
carried a button offering to add another. Three cases now, kept apart on purpose: `open` passed in
(the row's menu) renders **no trigger** because the caller owns that state; an edit dialog offers a
pencil (`aria-label="Edit account"`); a create dialog offers the labelled button. Bundle carries both
`Edit account` and `Add Account` once each; `/providers/groq` answers 200.

**Edit account: the trigger belongs to the mode, not the caller.** The previous fix left two problems
that cancelled each other out: the row opened the dialog from its `⋯` menu through controlled props,
and the dialog rendered a trigger even when controlled - so the menu path mounted a dialog *inside*
`DropdownMenuContent`, which unmounts on item select, and the pencil never existed. Both are gone.

- `AccountDialog` is uncontrolled again (`open` state internal); `open`/`onOpenChange` props deleted.
- The default trigger is chosen by MODE: a pencil (`aria-label="Edit account"`) when `account` is
  passed, the labelled `Add Account` button otherwise.
- The row's `⋯` menu is Test / Renew / Delete; edit is the pencil beside it, and the dialog sits
  outside `DropdownMenu` so nothing unmounts it.

**Proof**: the payload the edit form sends (including the empty `apiKey`/`clientProfile` defaults) is
accepted - `PATCH /accounts/:id -> 200 ok`, and the row round-trips back to its stored values. Console
rebuilt and force-recreated; the bundle carries `Edit account`, `Add Account` and `Account options`
once each; `/providers/groq` answers 200. `bun run lint` clean in six workspaces, `bun run test` 382
pass / 0 fail / 40 files, `check:budget` 221 files 0 fail.

**Section spacing, and the duplicate it was hiding.** The groups were spaced by whichever `<section>`
remembered `mt-8` - Pinned had none, so "Configured" sat flush against the pinned card. They are one
`space-y-8` container now: a section cannot hug the one above it because it was the one that forgot.

The screenshot also showed Mistral twice - pinned *and* configured - because the pinned subtraction
only applied to the Personal and Catalogue groups. Pinned wins for every group, so a pinned provider
renders once, first.

`bun run lint` clean in six workspaces, `bun run test` 382 pass / 0 fail / 40 files,
`check:budget` 221 files 0 fail; console rebuilt (`space-y-8` present in the served bundle),
`/providers` answers 200.

**The request pulse is normalized and compact.** Two units on two axes (the first version) put cost
bars three orders of magnitude below token counts - invisible next to a mostly-empty band - and a
32-unit-tall chart dominated a phone screen for a shape nobody could read. Each series is now
normalized to ITS OWN maximum and both draw against one 0..1 scale, at `h-20` with 4px bars: the
question is shape ("when was there work, of what kind"), while magnitude is what the list beside it
and `/requests` are for. The tooltip reports the real values (`1.2K tokens · $0.0031`) so
normalizing never hides the numbers.

**The pulse is a texture now, not a plot.** Matched to the reference (OpenCode's console): 40px tall,
a thin rail per request edge to edge, square tops, no axis and no grid. Two changes matter:

- **A track behind each bar** (`background={{ fill: "var(--muted)" }}`), so every column of the strip
  is a visible tick and the filled part is the value - bars floating at different heights read as
  noise, a filled grid reads as activity.
- **Half the height** (`h-20` -> `h-10`) with 3px bars and `barGap` 1. At this size a plot with axes
  would invite reading values off it, which a normalized strip cannot support; the tooltip keeps the
  real numbers for the one request someone actually points at.

Console rebuilt and force-recreated; the served bundle carries `aspect-auto h-10` and `maxBarSize:3`;
`/` answers 200. `bun run test` 382 pass / 0 fail / 40 files, `check:budget` 221 files 0 fail.

## Round: "Usage over time" is one readable chart, and `total` has buckets - 2026-12-05

The section was two bar charts side by side ("Cost" and "Tokens") of the same range, on different
scales, with **no y-axis labels at all** - so neither could be read to a value and the pair could not
be compared. For the `total` range the API returned a single bucket literally named "Total", which
drew one wide column that looked broken.

- **One chart, one metric at a time.** A segmented `Tokens | Cost` switch keeps every bar on screen on
  one scale; the tooltip still reports **both** numbers plus the request count for the bucket under
  the cursor, so the other metric is a hover away instead of a card away.
- **A y axis that means something**: compact tokens (`12K`) or dollars (`$0.004`), four gridlines, and
  an x axis labelled at the range's own granularity (`14:00`, `Dec 5`, `Dec 25`).
- **The axis is continuous.** `GROUP BY` returns only buckets with rows, so a quiet day vanished and a
  week of silence drew as adjacent to a busy one. `fillBuckets` inserts the gaps as zeros - and it
  steps **calendar-aware**, because a fixed 30.44-day month drifts and dropped the last bucket (3 of a
  4-month span, caught by the test).
- **`total` buckets monthly** instead of one "Total" bar: the only reason to pick that range is "how
  has this grown", which a single column cannot answer. Verified live:

```
hours   buckets=3   first=2026-12-05 last=2026-12-05
days    buckets=2   first=2026-12-04 last=2026-12-05
months  buckets=4   first=2026-09-01 last=2026-12-01
total   buckets=4   first=2026-09-01 last=2026-12-01     (was: 1 bucket named "Total")
```

`token-chart.tsx` is deleted with the two cards it drew, and `formatBucket` with it - the new component
formats by the API's own `unit` rather than re-deriving it from dates, which is also what keeps the
chart's labels in step with the data while a range change is in flight.

Tests: `apps/web/tests/usage-over-time.test.ts` (4 cases: days filled, months filled calendar-aware, a
single bucket left alone, an empty series not inventing a range). `bun run lint` clean in six
workspaces, `bun run test` **386 pass / 0 fail / 41 files**, `check:budget` 222 files 0 fail; api and
console rebuilt, `/` answers 200.

**Account row: Edit in the menu, one Test.** The row had a pencil beside a `⋯` menu that also carried a
Test entry duplicating the Test icon next to it. Edit is a menu item now (the row keeps Test, the
menu keeps Edit / Renew / Delete), and the account's Test exists exactly once.

Getting it to work meant putting the dialog where a menu cannot unmount it: `DropdownMenuContent`
unmounts on select, so `AccountDialog` is a **sibling** of the menu, driven by the row's state, opened
one task after the menu closes (`setTimeout(…, 0)`) so the drawer's focus trap and the menu's do not
fight. `AccountDialog` regained optional `open`/`onOpenChange` for that caller, and **renders no
trigger when controlled** - the previous attempt rendered one anyway, which is what put "Add Account"
buttons on rows that already existed.

Bundle: `"Edit"` present, `Test this account` **1**, no `>Test<` menu entry (the one other `"Test"`
string is the provider-level model test, untouched). `/providers/groq` answers 200; `bun run test` 386
pass / 0 fail / 41 files, `check:budget` 222 files 0 fail.

**Sync models: save, then show what was saved - and say "no new models" the second time.** Two causes,
both real:

- **The page rendered two different lists.** After a sync, `models` (what the rows iterate) was set from
  the sync RESPONSE - only the ids the provider itself lists, 25 on Mistral - while `details` came from
  the next `GET`, which returns the saved list unioned with the catalogue, 58. So the row list and its
  count disagreed with what a reload showed, which reads as "it did not save, then refetched something
  else". `syncModels` now re-reads the saved list and renders **both halves from that one answer**.
- **The catalogue was stale at the moment of the read.** `buildModelCatalog` is assembled FROM
  `Account.models`, so the write made it stale; the page's immediate refetch still used the cached
  build and filtered the just-synced ids out. The sync route now calls `invalidateModelCatalog()` after
  writing (the same invalidation a toggle already does).
- **A second sync reports what changed**, not what was listed: `added` is the diff against the stored
  list, so pressing Sync twice no longer claims to have synced 25 models again.

```
1st sync -> Synced 58 new models · 58 in total · skipped 26 (26 not chat-capable).
page after 1st -> 58 ids / 58 details                 (single source; was 25 rows, 58 details)
2nd sync -> No new models · 58 already saved (26 skipped: 26 not chat-capable) | added: []
page after 2nd -> 58 ids / 58 details
```

`bun run lint` clean in six workspaces, `bun run test` 386 pass / 0 fail / 41 files, `check:budget` 222
files 0 fail; api and console rebuilt.

## Feature: the OpenCode console credentials have a UI again, so the Go meter is readable - 2026-12-05

OpenCode Go is the one provider here with a real metered subscription, and its quota API is readable -
`GET opencode.ai/console/api/go/status` with the whole `Cookie` header plus `x-org-id` - and that reader
was already implemented in `services/quota.ts`, down to the two facts that make it work: the `auth`
cookie alone 401s (the console session cookie lives beside it) and the workspace id cannot be derived
from the cookie because it is a sealed token. **What was missing was the way to enter either of them**:
when the Add and Edit dialogs were unified, the `sessionCookie` and `orgId` inputs were left behind -
the state and the PATCH remained, the fields did not. So the only metered provider on the instance was
permanently "unavailable".

Both fields now render for `opencode_go` / `opencode_zen`, in add and edit mode, with the placeholders
carrying the instruction (`Paste the whole Cookie header from /console/api/go/status`,
`wrk_… (the x-org-id header)`) and `Leave empty to keep the stored cookie` in edit mode - same rule as
the API key. The Quota page already renders the service's `reason` line verbatim, so an expired session
shows the fix instead of a blank meter.

**Proof**, against the live API (temporary account, removed afterwards):

```
no cookie      -> status "unavailable"   (the service says which field is missing)
dummy cookie   -> status "unavailable"
                  reason "OpenCode rejected the stored credentials (401). The session has most
                          likely expired. Re-copy the whole Cookie header and the x-org-id…"
```

That 401 is the point: the request reached `opencode.ai/console/api/go/status`, the `__Host-console_session`
detection ran, and the failure came back as an instruction rather than a silent empty meter. Console
rebuilt; the bundle carries `Console cookie`, `Workspace id` and `x-org-id` once each; `/quota` and
`/providers/opencode_go` answer 200.

**OAuth for OpenCode is still not a thing upstream**: they publish no authorization server (their CLI
discovers methods from their own API at runtime), so the account flow is the deployment-configured
`OPENCODE_OAUTH_*` from the earlier round, and the cookie path above is the supported way to read the
meter. The reference implementation (`stablyai/orca`) was not needed: this reader was already built
against live requests and needed a form, not a protocol.

## Fix: Edit never fired because Base UI's `DropdownMenuItem` has no `onSelect` - 2026-12-05

Not a timing problem and not a focus problem, which is what I assumed twice before: the handler was
attached to a prop that **does not exist**. Base UI 1.8's `MenuItem` extends a plain `div` and takes
`onClick` (plus `closeOnClick`); `onSelect` is a Radix-ism that React accepts silently and never calls.
So the row rendered the item, highlighted it, closed the menu, and ran nothing - with `tsc` clean,
because an unknown prop on an element type that accepts `div` props is legal.

```diff
- <DropdownMenuItem onSelect={() => setTimeout(() => setEditing(true), 0)}>
+ <DropdownMenuItem onClick={() => setTimeout(() => setEditing(true), 0)}>
```

The `setTimeout` stays, for the reason it was added: Base UI closes the menu on click, and opening a
drawer in the same tick leaves two focus traps fighting. What changed is that the click is now wired
at all.

**Regression guard**: `apps/web/tests/dropdown-item-props.test.ts` walks every `.tsx` under
`apps/web/src` and fails if any `<DropdownMenuItem … onSelect=` exists - the failure mode is invisible
to type-checking and to every behavioural test, and it silently disables whatever control it is on.

**Proof**: the served bundle contains `onClick:()=>setTimeout` on the Edit item; console rebuilt and
force-recreated; `/providers/groq` answers 200. `bun run lint` clean in six workspaces, `bun run test`
387 pass / 0 fail / 42 files, `check:budget` 223 files 0 fail.

Two `onSelect` occurrences remain in the source, both on my own components (`ChatHistory`'s own prop),
not on a Base UI item - the test reads the element names, not the string.

**No translucent box over the strips.** Two overlays were painting one: Recharts highlights the
hovered BAR by default (`activeBar`), and the per-bar `background` rails are drawn at the CATEGORY
width - with a 3px bar and a 1px gap, fifty of them met and merged into a single translucent band
across the strip. On a phone a tap left it painted, so it read as a hover box somebody forgot.

- `activeBar={false}` on every bar in the pulse and in "Usage over time": the tooltip is the feedback,
  and the strip is a texture rather than a set of targets.
- The pulse's track is one absolutely-positioned `bg-muted/50` div behind the chart instead of fifty
  `background` rects - same "filled portion of a fixed grid", and nothing to merge.
- `ChartTooltip` in "Usage over time" no longer fills the hovered bucket (`cursor={false}`).

Bundle: `activeBar:!1` x4, `bg-muted/50` present, no `background:{fill`; `/` answers 200. `bun run
test` 387 pass / 0 fail / 42 files, `check:budget` 223 files 0 fail.

## Fix: the "generating" spinner belongs on the chat row, not on the reply - 2026-12-05

The live-turn spinner sat at the far right of the assistant MESSAGE's header (`ms-auto`), where it read
as a stray glyph beside the answer - and it was the wrong owner for the fact anyway: a run outlives the
tab that started it, so "this chat is generating" is a property of the CONVERSATION, and the sidebar is
the only surface that can still show it after the reader navigates away.

- **`GET /conversations` carries `running`** per chat: one query for the page (`conversationRun` where
  `status: "running"`), not one per row.
- **The sidebar row renders the spinner** at its trailing edge, beside the pin.
- **The message header no longer does.** The live turn still says it in place with the "Thinking…" trace
  row, so nothing was lost - one indicator moved, not removed.

**Proof**, against the running API (temporary user + conversation + run, all removed after):

```
no run  -> running: false
running -> running: true
done    -> running: false
```

`conversations.ts` kept its allowlisted budget by moving the title/snippet helpers to
`services/conversation-text.ts`. Chat bundle carries `Generating`; `/` answers 200 on `:3100`.
`bun run lint` clean in six workspaces, `bun run test` 387 pass / 0 fail / 42 files, `check:budget`
224 files 0 fail.

## Round: citations link to their sources, sources have previews, and the Models page has one menu - 2026-12-05

- **`【4】` was dead text.** The citation rewriter matched only ASCII `[4]`; a model writing in Chinese
  (or one that picked up the style) emits U+3010/U+3011, so the number rendered as prose next to a
  source list that plainly contained it. The pattern accepts both spellings and always re-emits the
  app's own ASCII chip.
- **A chip now jumps to its row.** Clicking `[4]` scrolls to `#source-<turn>-<4>` in the same turn and
  focuses it - which is what "cited as [4]" promises, and what the report asked for. Modifier and
  middle clicks still open the URL, and the hover card still shows it. The row id carries the turn's
  message id, because two turns can both cite `[4]`.
- **Source rows are hover cards with a tap-to-open path.** Each row previews the title, host and full
  URL, with an explicit **Open** link. On a phone there is no hover, so the first tap *opens the card*
  (`preventDefault`, `useIsMobile`) and the card carries the navigation - a link that leaves the page
  before showing what it is has no use on a touch screen.
- **The Models page keeps one control.** Two selects and two bulk buttons sat above the list and took
  the top of a phone screen before a single model was visible. `Options` is a dropdown now: the two
  filters as radio groups (State, Price) and the two bulk actions with the count they would touch,
  still scoped to the FILTERED set. The search box stays visible - it is the primary affordance.

**Proof**: chat bundle carries `source-`, `scrollIntoView` and `Open`; console bundle carries the
`Options` menu, the radio groups and `… filtered` action labels; `bun run lint` clean in six
workspaces, `bun run test` 387 pass / 0 fail / 42 files, `check:budget` 224 files 0 fail; console and
chat rebuilt, `/models` and `/` answer 200.

## Fix: chats are titled by the model, and the sidebar stops double-reporting a run - 2026-12-05

**Every chat was called "New chat".** The title rule lived on `POST /conversations/:id/messages` — the
path the chat shell stopped using when turns moved to a server-owned run. The runs route appended the
user's message and never named the thread, so a new conversation kept the default title forever.

The run now titles it, **with the model that answered it** (`services/conversation-title.ts`):
3-6 words, no quotes, no "Chat about", sanitised down to something a sidebar row can hold, and falling
back to the existing heuristic when the call fails or says nothing usable. It runs only for the first
turn and only while the title is still the default, so a rename is never overwritten.

One measured trap: **`maxTokens: 24` produced an empty title on gpt-oss**. A reasoning model spends a
short budget on its thinking pass and returns no content at 24 *or* 80 tokens; 200 is the first setting
that reliably yields words. That is why the first end-to-end attempt wrote "New chat" with the feature
apparently wired.

```
created -> New chat
run: done | title: "Liskov Substitution vs Duck Typing"
```

**The sidebar showed a spinner on the chat you were reading.** The row's running indicator now skips the
ACTIVE conversation: while the answer is on screen the transcript is its own indicator (the live turn
says "Thinking…"), and a second spinner in the list reads as "some other chat is busy" while you are
looking at this one. Every other running chat still shows it - that is the case the indicator exists for.

`conversation-run.ts` stayed inside the 300-line budget by moving the stream-event folding to
`services/conversation-segments.ts`, which is also the honest seam: segments vs the run lifecycle.
`bun run lint` clean in six workspaces, `bun run test` 387 pass / 0 fail / 42 files, `check:budget` 226
files 0 fail; api, console and chat rebuilt.

## Round: chat search is a command palette, not a drawer - 2026-12-05

The search dialog was a `ResponsiveDialog` (bottom sheet on a phone) hosting a scope `ToggleGroup`
above a text field, then hand-rolled result rows.

- **The scope picker was the wrong control.** A person searching "hydrogen" does not know whether it
  was in a title, a message or a knowledge entry, and asking first means guessing before seeing
  anything. The palette searches **every** scope (`scope=all`) and groups the answer by kind: Chats,
  Messages, Documents - one query, all corpora, and the grouping is what the scope toggle was
  pretending to do.
- **`Command` brings the interaction the rows never had**: arrow-key navigation, Enter to open,
  type-ahead focus, and a scroll list with `scroll-py`. Rows are `CommandItem`s, so the whole palette is
  keyboard-driven without a single `onKeyDown`.
- **`shouldFilter={false}`** on the `Command` root: the results are the SERVER's. cmdk's own filter is a
  substring match over rendered text, and it would hide a row the server matched on a word the snippet
  trimmed.
- **`CommandDialog` here only supplies the dialog** (it renders Dialog + header + content, no `Command`
  context), so the parts are wrapped in a `Command` explicitly - without it `CommandInput` has no
  context and throws.

Kept from the old implementation because they were right and unrelated to the shell: the cache
(memory + sessionStorage, 5-minute TTL, capped at 40 entries), the 200ms debounce, the sequence guard
so a slow answer cannot overwrite a newer one, and the keyword highlight inside results.

**Proof**: chat bundle carries the palette placeholder and the three group names
(`"Chats"`, `"Messages"`, `"Documents"`), and `cmdk` is in the bundle; `/` answers 200 on `:3100`.
`bun run lint` clean in six workspaces, `bun run test` 387 pass / 0 fail / 42 files, `check:budget`
226 files 0 fail; chat and console rebuilt.

**Filters as palette items, with the applied one on the badge.** `Chats` / `Messages` / `Documents` are
`CommandItem`s (`Only chats`, each with its result count), so they are reachable with the arrow keys
like every row below them - and only the kinds actually PRESENT are offered, so a filter that would
empty the list is never proposed.

The filter is applied on the client (`scope=all` already returned every kind in one round trip, which
is what made this a palette), so narrowing costs nothing and is undone without another request. While
one is in force the input carries a **badge at its trailing edge** naming it, with an `×` that clears
it: a list that is quietly missing rows is the worst kind of filter. The empty state matches - "Nothing
in chats matches "x"" rather than the generic message.

`bun run lint` clean in six workspaces, `bun run test` 387 pass / 0 fail / 42 files, `check:budget`
226 files 0 fail; chat and console rebuilt (`"Only "`, `clear the … filter` and the badge label are in
the served bundle), `/` answers 200 on `:3100`.

**The frame around both charts was a focus ring.** Recharts' wrapper is focusable (`tabIndex=0`,
`role="application"`), so a tap on a chart focuses it and the browser paints its own outline around the
plot - which on a phone stays after the tap and reads as a border the chart has. The primitive already
hid outlines on the SVG layers (`[&_.recharts-layer]:outline-hidden`,
`[&_.recharts-surface]:outline-hidden`); the element that actually takes focus was missed.

`ChartContainer` now hides it on the wrapper too (`[&_.recharts-wrapper]:outline-hidden`,
`…:focus:outline-none`, `…:focus-visible:outline-none`) plus `outline-hidden` on its own container. One
change in the shared primitive, so every chart in the app is covered rather than the two on the
dashboard. Console rebuilt; the bundle carries the `recharts-wrapper:focus` selector; `/` answers 200.

**Brand row: the badge sits against the name.** The row's own `gap-2` already spaces the logo, the name
and the badge; the extra `ms-1` on the badge added four more pixels on top, so "Waypoint  Chat" read as
two unrelated words. It is `-ms-1` now - one gap, not two - in both shells.

## Feature: the hover card shows the page's own thumbnail - 2026-12-05

A link card could say where a citation goes, not what it is. It now shows the page's `og:image`, title
and description - fetched **only when the card opens**.

- **Lazy by design.** `LinkPreview` controls the card's open state so its body knows whether it is
  visible; the query is `enabled` on that. A preview that fetched on render would turn a transcript of
  links into a burst of outbound requests the moment it painted, each one telling a site the reader had
  loaded the page.
- **The thumbnail is proxied, never hotlinked.** `og:image` is a URL the page chose, so letting the
  browser fetch it would hand every cited host the reader's IP and Referer, and show a broken box when
  the image dies. `GET /api/link-preview/image?url=` streams the bytes (image/* only, 2 MB cap, a week
  of `Cache-Control`) so it is cached once for every reader.
- **Both fetches go through `assertFetchable`** - the same address guard `fetch_url` uses - because the
  URL comes out of a model's tool result. A cited `postgres:5432` is refused, not fetched.
- The card's own title beats the search result's (the destination names itself), the description is
  shown under it, and the image sits in a fixed `16/9` box so a tall thumbnail cannot grow the card
  under the pointer.

**Proof**, against the running API (temp user, removed after):

```
github.com/anomalyco/opencode  -> 200 {"title":"GitHub - anomalyco/opencode: The open so","image":"yes"}
   image -> 200 image/png 13621 bytes
ui.shadcn.com/…/hover-card     -> 200 {"title":"Hover Card","image":"yes"}
   image -> 200 image/png 41264 bytes
internal (postgres:5432)       -> {"title":null,"image":null}      ← refused by the guard
```

Chat bundle carries `/link-preview` and the fixed aspect box; chat and console rebuilt, `/` answers 200
on `:3100`. `bun run lint` clean in six workspaces, `bun run test` 387 pass / 0 fail / 42 files,
`check:budget` 228 files 0 fail. Previews live in a 10-minute, 200-entry in-process cache, so a second
hover on the same link costs nothing.

**Root cause of "no thumbnail": there were two source cards.** `QuickChat.tsx` hand-rolled its own
source hover card (title, host, url, `Open`) while the inline-link card in `link-preview.tsx` gained the
preview - so the rows under SOURCES, the ones a reader actually opens, never asked for one. The body is
now `LinkPreviewBody`, exported from `link-preview.tsx` and used by both; the source row keeps what is
its own (the `#source-<message>-<n>` scroll target and the phone's first-tap-opens-the-card), and paints
the same card.

Proof that the page had an image all along (`/link-preview` against the running API):

```
www.apple.com/apple-events/      -> title "Apple Events", image -> 200 image/png 380346 bytes
www.apple.com/newsroom/          -> title "Newsroom",     image -> 200 image/jpeg 17959 bytes
developer.mozilla.org/…/grid     -> title "grid CSS property - CSS | MDN", image -> 200 image/png 5978 bytes
```

Chat rebuilt; the bundle carries the shared `w-80 overflow-hidden p-0` card; `/` answers 200 on `:3100`.

## Feature: signed preview assets, the old card, a favicon - 2026-12-05

**Why "a lot of thumbnails not even loading": the image route required a token an `<img>` cannot send.**
The access token lives in memory/redux, never in a cookie, so `/api/link-preview/image` answered **401**
to every `<img src>` - the preview existed and no picture appeared. Measured before the fix: an
unauthenticated GET returned 401; after, 200 image/png 380346b.

The image route is now **signed, not authenticated**: `signAsset()` mints
`?url=&exp=&sig=` (HMAC-SHA256 over `url\nexp` with `JWT_SECRET`, one hour, `timingSafeEqual`), so an
`<img>` needs no header, an unsigned URL is a 404, and a leaked URL dies. The lookup route stays
authenticated - 401 without a token, verified.

**The card keeps its old shape.** The source card is title / host / url / Open again, because it is read
as a list row (where does [4] actually go) rather than as a link - the page's preview now only
contributes a **thumbnail above** it and the site's **favicon beside the title**. Both are exported
pieces (`PreviewThumbnail`, `SiteIcon`) driven by one hook (`usePagePreview`), so the inline-link card
and the source card cannot disagree again.

- The favicon comes from the page's own `<link rel="…icon…">`, read out of the head we already fetched
  (no extra request), falling back to `/favicon.ico`; when that 404s the card draws the host monogram
  instead of a broken box.
- `.ico`/`.svg`/`.png` served as `application/octet-stream` is accepted, because that is how a fair
  number of favicons are served and refusing it reads as "this site has no icon".
- A failed `og:image` is hidden rather than left broken.

**Proof**, through nginx on the chat origin, with no `Authorization` header at all:

```
www.apple.com/apple-events/      img 200 image/png 380346b | icon 200 image/x-icon 22382b
developer.mozilla.org/…/grid     img 200 image/png 5978b   | icon 200 image/x-icon 763b
github.com/anomalyco/opencode    img 200 image/png 13621b  | icon 200 image/png 33270b
unsigned asset URL               -> 404        (was 401 for a SIGned one, which is the bug)
lookup without a token           -> 401
/api/link-preview/image via :3100 -> 200 image/png 380346b, `file` says PNG 1200x630
```

Chat rebuilt; bundle carries `/link-preview` and the fixed aspect box; `/` answers 200 on `:3100`.
`bun run lint` clean, `bun run test` 387 pass / 0 fail / 42 files, `check:budget` 228 files 0 fail.

**YouTube had no thumbnail because the HTML cap was a guess, not a rule.** YouTube puts its
`og:image`, `og:title` and even its `<title>` at **offset ~866 KB** - behind eight hundred kilobytes of
inline scripts - and the reader stopped at 256 KB ("enough for a head and a little body"). Every field
came back null, so the card had no picture, no title and no description. Measured: `og:image` at 866359,
`<title>` at 864395, prefix of 262144 contains none of them.

The reader is now semantic: `readHead()` streams and stops at `</head>` (or a 1.5 MB ceiling), because
"the head is small" is exactly the assumption the sites people cite most break. Cost is one transient
string per preview, and it is cached for ten minutes.

```
www.youtube.com/watch?v=…   -> "Rick Astley - Never Gonna Give You" | img 200 image/jpeg 65324b | 897ms
youtu.be/…                  -> same title                                 | img 200 image/jpeg 65324b | 396ms
www.apple.com/apple-events/ -> "Apple Events"                            | img 200 image/png 380346b| 366ms
developer.mozilla.org/…/grid-> "grid CSS property - CSS | MDN"           | img 200 image/png   5978b| 104ms
```

Both YouTube spellings resolve to the same preview, so the share link is not a special case.

**Source card: one left edge, and two real buttons.** The favicon became the title's hanging indent
while the host and URL stayed flush left, so the card read as two columns of different widths. Icon and
text are one flex row now, and the title, host, URL and actions sit in one column beside the icon - the
icon is what the title hangs off, not what the rest should dodge.

`Open` was an underlined text link and there was no way to copy the address. Both actions are the same
`CardActions` the inline-link card already used - a ghost `Copy link` button that says `Copied` for a
second and a half, and `Open` as a button with the arrow - so the two cards cannot drift apart again.

**The `[1]` chip could not show a card, because a tap is not a hover.** On a phone the chip's tap ran its
`onActivate` - scroll the transcript to the `#source-…` row - and when that row was not in the DOM it did
nothing at all (the anchor's own navigation was the only thing left). The source rows had solved this one
case by hand (`isMobile` + `setOpen(true)`); the chip had not.

`LinkPreview` takes `openOnTap`, and a citation chip passes it: on a touch device the first tap opens the
card and the link is not followed. Only citations - an ordinary prose link must still go where it says, or
every link in a reply needs two taps. On a pointer device nothing changes: hover opens the card, click
still jumps to the row.

**Card actions: two buttons, right-aligned, no rule.** `Open` was an unstyled anchor that read as a
second underlined link under a URL that was already one, and a `border-t` footer made a two-button strip
look like a section boundary. Both actions are `Button size="xs"` now (`ghost` Copy link, `outline` Open)
in a `justify-end` row with no divider. `Open` still RENDERS as an anchor - `render={<a …/>}`, Base UI's
polymorphic prop - so middle-click, keyboard focus and "open in new tab" behave like a link while it looks
like the button it is.

## Feature: incognito chat, and two sidebar corrections - 2026-12-05

**Incognito keeps nothing, and is gated so it cannot be `/v1` with the accounting off.**

`POST /chat/incognito` (`apps/api/src/routes/chat-incognito.ts`) is the whole surface. What it
accepts IS the contract:

- **A dashboard JWT only.** A gateway key is 403 - a key is a credential to paste into other
  software, and incognito is for a person typing in this shell.
- **A strict body** (`.strict()`): `model` + plain-text `messages`. `tools`, `mcp`, `webSearch`,
  `python`, `attachments`, `stream` are all **400 `VALIDATION_ERROR`**, not silently dropped.
- **Chat-surface models only** (`buildModelCatalog({ surface: "chat" })`), so a model switched off for
  chat is refused here while `/v1` still serves it, and an alias (absent from that catalogue) is not a
  way around it.
- **Bounded**: `requireCaller` still enforces the per-user budget, the schedule and per-key limits;
  `/chat/incognito` is in `generationProtocol` so it takes a real inflight slot; output is capped at
  the smaller of 8192 and the model's own published limit; and an in-process limiter allows 120 turns
  per user per hour - the price of writing no `requests` row is that spend cannot be the abuse ceiling.
- **No personalization**: no profile, memories, knowledge or skills are read, and nothing is captured.

`caller = { ...callerOf(c), noLog: true }` reuses the existing noLog seam in `providerService`, so
`recordRequest` writes nothing on the success path *or* the failure path.

**Proof** (temp user, removed after; `allam-2-7b` via the chat catalogue, a zero-permission chat role):

```
extra tools        -> 400 VALIDATION_ERROR
extra mcp          -> 400 VALIDATION_ERROR
extra webSearch    -> 400 VALIDATION_ERROR
extra attachments  -> 400 VALIDATION_ERROR
extra stream       -> 400 VALIDATION_ERROR
unknown model      -> 403 model_not_allowed
no token           -> 401
turn               -> 200 text/event-stream, 342 frames, answer streamed, last frame `done`
logged: requests 1119 -> 1119 | conv 0 | msgs 0 | audit 0 | memories 0
```

**Two sidebar corrections.** The profile menu's `Desktop alerts` switch is **`Browser Alerts`** (it is
the browser's permission, not the desktop's), and its `Notifications` row is gone - it opened the same
panel the header bell opens, two controls for one thing in the same shell.

**Web wiring**: an `Incognito` button (eye-off + the word, `aria-pressed`) portalled into the chat
header slot beside the bell; `apps/web/src/lib/incognito.ts` streams the frames with a hand-attached
bearer token (a bare fetch to a protected `/api` path would 401 and be cleared as a dead session - the
suite guards exactly that) and buffers across chunk boundaries; the Tools control is disabled with the
reason "Off in incognito", and an attachment is refused with a toast rather than dropped silently.

`bun run lint` clean in six workspaces, `bun run test` 387 pass / 0 fail / 42 files, `check:budget`
229 files 0 fail (three allowlisted files were edited and kept at their exact allowance). Chat and
console rebuilt; `Incognito`, `Browser Alerts` and `Off in incognito` are in the served bundles.

**Incognito keeps the meter, not the message** (revised the same day). Writing no `requests` row made
an incognito turn unmetered: invisible to Cost/Usage and unable to accrue against a budget, i.e. the
free-forever path the route exists not to be. `noLog` is gone; the turn writes its row.

A `requests` row carries the model, the provider, four token counts, the cost, the status and the
attribution - and **no prose**, because there is nowhere for prose to go: the replay body table was
deleted in December and the conversation tables are the only place a message is stored.

**Proof** (temp user, a marker string in the prompt):

```
turn -> 200 text/event-stream, last frame `done`, answer "OK "
request rows: 1
  row: {"provider":"groq","model":"allam-2-7b","in":23,"out":3,"cost":0,
        "status":"success","code":200,"stream":true,"unpriced":false}
prompt text in log? false
conv 0 | msgs 0 | audit 0 | memories 0
```

`cost: 0` is the free model answering truthfully, not a missing price (`unpriced: false`). The 120/hour
limiter stays, now justified as a burst guard rather than the abuse ceiling - the spend cap is.

Client copy follows the contract: the toast says `Incognito: nothing is saved to your history.`, not
"forgotten", and the Tools control reads `Off in incognito`.

## Feature: incognito is a MODE, not a switch - 2026-12-05

The browser's private mode is recognisable at a glance, and that is the point: a private window you can
mistake for a normal one is the one that leaks. Same here.

- **It expands from the button.** `toggleIncognito(button)` snapshots the page with
  `document.startViewTransition`, then animates a `circle()` clip on `::view-transition-new(root)` from
  the button's centre to the farthest window corner (460ms, ease-out). No animation dependency; the
  default cross-fade is disabled in CSS so the new snapshot is revealed rather than blended. Where the
  API does not exist (Firefox today) the mode switches instantly - a mode that fails to fade in is
  still a mode.
- **The shell turns purple, from one attribute.** `html[data-incognito]` overrides the accent family
  (`--primary`, `--accent`, `--ring`, the four `--sidebar-*` equivalents) in both themes; surfaces,
  text and borders keep their contrast, so private chat is as readable as normal chat. Set on
  `documentElement` because the sidebar is owned by the layout and the page by the router - neither can
  style the other, and one attribute lets CSS style both.
- **The conversation column becomes the contract.** The history is not merely not written, it is not
  SHOWN: the list is replaced by a panel - "Chats here are not saved. Nothing appears in your history,
  and no memory is captured." - with **Back to my chats**. The history search is hidden too, because
  its results are saved chats. A row that looks clickable in a private mode is a promise it cannot keep.
- **Entering is a new chat.** Both directions clear the transcript, the draft, the staged files and the
  stored conversation id: carrying a saved thread into an unlogged turn would send history the mode
  promised not to keep, and leaving would leave a private answer on screen.

**Proof**: chat rebuilt; the served CSS carries `html[data-incognito]{--primary:oklch(55% .24 300)…}`
and the `::view-transition-new(root)` rules, the bundle carries `circle(0px at …)`,
`startViewTransition`, `Back to my chats` and `Chats here are not saved`; `/` answers 200 on `:3100`.
`bun run lint` clean, `bun run test` 387 pass / 0 fail / 42 files, `check:budget` 229 files 0 fail.

## Bugfix: the chat header said "AI" because the run never learned the provider - 2026-12-05

**Cause.** `StreamEvent`'s `done` variant declared no `provider`, but `conversation-run.ts` read one
through an `as` cast, so it was always `undefined`. `lastProvider` was already tracked inside
`chatStream` (`provider.ts:737`) and simply never put on the event.

Evidence, before the fix:

```
runs: 7 | with provider: 0
run-owned messages: provider null 7/7
messages WITH a provider: 3/3 not owned by a run   (the older client-streamed path)
```

**Why it read as "AI".** The bubble watched mid-stream is the client's optimistic copy, which carries
the picker's provider; when the run finished, `invalidateQueries(["conversation", id])` re-hydrated the
server copy with `provider: null`, so `label || "AI"` rendered and - because the model badge is gated on
`msg.provider` - the model name vanished with it.

**Fix (three places, one contract).** `provider?: string` on the `done` variant (optional: an adapter
speaks one wire format and cannot know which connection answered, while `chatStream` emits exactly one
authoritative `done` and does know); `provider: lastProvider` on that event; and the cast replaced by
`event.provider || provider`. The run row stores it too, so a client resuming a finished run learns the
attribution from the run rather than only from the transcript row.

**Proof.**

```
run -> done | run.provider: "groq" | msg.provider: "groq" | model: "allam-2-7b"
/v1/chat/completions -> ok        /v1/messages -> ok
/v1 stream -> 200 | ends [DONE]: true | provider leaked into frames: false
```

The other surfaces ignore the extra field: it is internal to `StreamEvent`, and no protocol envelope
emits it (checked in the streamed body, not asserted). Rows written before this keep `provider: null` -
nothing recorded which provider served them, so a backfill is impossible.

**The header said "AI" for the first second of every turn** - a second, distinct cause from the run-row
one above. A turn's provider is the ROUTER's decision and travels on the terminal stream event, so the
server row carries `provider: null` for as long as the turn runs. The transcript hydration
(`useEffect` on `conversation`) replaced the whole list, so the tick that created the conversation
mid-send re-rendered the live bubble from the server copy: the attribution the picker had already given
the client was thrown away and `label || "AI"` ran for the rest of the turn.

Fix: hydrate with a MERGE (`lib/transcript-merge.ts`) - provider and model are taken from the local copy
when the server's is absent, everything else (content, segments, measurements) stays the server's, since
those are what a poll or another device actually wrote.

Tests: `apps/web/tests/transcript-merge.test.ts` (4 cases - keeps local attribution, server wins when
present, unknown ids untouched, no local means no merge). Chat rebuilt and serving.
`bun run lint` clean, `bun run test` 391 pass / 0 fail / 43 files, `check:budget` 230 files 0 fail.

## Feature: an answer can leave as a document - 2026-12-05

The chat could write an authorization letter and nothing else could be done with it. `POST /export`
turns the answer's own Markdown into **md / txt / html / docx** and returns the bytes.

- **Rendered on the server, from a parse.** `services/markdown-blocks.ts` parses once (headings,
  paragraphs, lists, quotes, code fences, inline bold/italic/code; links keep their address) and
  `services/docx.ts` renders the `.docx`: a store-only zip written by hand (CRC32 + local/central/EOCD
  records) around the three parts Word requires - `[Content_Types].xml`, `_rels/.rels`,
  `word/document.xml`. No new dependency.
- **Nothing is stored.** The client posts Markdown and gets bytes back: no upload path, no artifact
  table, no cleanup job, and it therefore works in incognito where no conversation row exists at all.
- **Escaping is structural**, not sanitising: the outputs are built from parsed spans, so a `<script>`
  in an answer is text in both the HTML and the XML.
- **PDF is deliberately absent** and says so in the route. A text-only PDF needs font metrics and page
  breaking; the alternatives were a large dependency or a document that looks broken. `.docx` opens in
  Word/Pages/LibreOffice/Docs, and the HTML file prints to PDF from any browser.
- Body is `.strict()` (a stray key is a 400, not a silently ignored path), capped at 400 KB, and
  `format` is an enum - `format=pdf` is `VALIDATION_ERROR`, not a 500.

**Proof** (temp user, real bytes out of the running API):

```
docx -> 200 application/vnd.openxmlformats-... | 2539 b | filename="Authorization letter.docx"
   mammoth reads: "Authorization letter | I, Jane Doe, authorise my brother to collect the parcel. |
                   • Passport: A1234567 | 1. One | 2. Two | Quoted."
html -> 200 text/html     1063 b     md -> 200 text/markdown 160 b     txt -> 200 text/plain 138 b
pdf -> 400 VALIDATION_ERROR   extra key -> 400 VALIDATION_ERROR   no token -> 401
```

The round trip through **mammoth** is the proof that matters: a `.docx` only our own reader can open is
a broken `.docx`. `apps/api/tests/doc-export.test.ts` (9 cases) keeps it that way, including the XML
escape and the zip's stored bytes in the right place.

Client: a `Download` control in the assistant footer (`components/message-export.tsx`) offering the four
formats, reading the filename from `Content-Disposition` (`filename*` preferred, so a title with an
accent survives).

Gates: `bun run lint` clean, `bun run test` 400 pass / 0 fail / 44 files, `check:budget` 234 files 0 fail.
API and chat rebuilt; `Word document (.docx)` and the download title are in the served bundle.

## Feature: an interrupted answer can be continued - 2026-12-05

A restart during a turn used to lose it twice over: the run was marked `error` with no way forward, and
the boot sweep failed **every** `running` row - so one replica restarting killed another replica's live
turn, and a merely slow run died when its own process came back.

- **Ownership with a heartbeat.** `ConversationRun.replicaId` + `heartbeatAt`, set at creation and
  refreshed on the flush that already writes the partial answer (so text and liveness can never
  disagree). The sweep at boot marks `running` runs whose heartbeat is older than 45s as
  **`interrupted`** - a row refreshed two seconds ago on another replica is left alone.
- **`interrupted` is a distinct status** from `error`, because the client acts on it: the partial answer
  is kept, `GET /conversations/:id` reports the newest run's fate (`lastRun`), and the transcript shows
  "This answer was cut off when the gateway restarted." with **Continue**.
- **Continue is a new turn, not a resume** - a model cannot be resumed where its stream died. The
  history ends with the partial answer and the prompt says "Continue from where you stopped. Do not
  repeat what you already wrote.", which is the only mechanism that actually works across a restart.

**Proof** (temp user, two real run rows):

```
sweep -> 1
  dead run  (heartbeat 120s old, replica "gone-replica")  -> {"status":"interrupted", "error":"The gateway stopped before this answer finished."}
  live run  (heartbeat 2s old, replica "other-replica")   -> {"status":"running", "error":null}      ← untouched
partial text kept -> "The first half of an answer"
lastRun -> {"id":"…","status":"running","error":null}, messages: 2
continue run -> done | provider: "groq" | answer: "Tea is one of the most popular beverages worldwide, coming f…"
```

The multi-replica case is the regression this had to not reintroduce: the old sweep would have taken
both rows. Chat rebuilt; `Continue`, `cut off when the gateway restarted` and the continuation prompt are
in the served bundle. `bun run lint` clean, `bun run test` 400 pass / 0 fail / 44 files,
`check:budget` 234 files 0 fail.

## Bugfix: "make me a document" produced nothing - 2026-12-05

**Cause.** The gateway had no document tool, so the model reached for the only file-shaped thing it
could see: an MCP **filesystem** server. Evidence from the stored run:

```
tool mcp__filesystem__write_file ok=false
  {"error":"MCP server \"Filesystem\" exited (code 0) ... Effective allowed directories: /app/packages"}
answer: "I tried to generate a Lorem Ipsum document and save it, but the sandbox only permits writing
         to /app/packages ... no usable output was produced."
```

Wrong tool twice over: it writes to the gateway's own disk (where the container allows one directory),
and MCP stdio servers are spawned per request and killed after the call.

**Fix.** `create_document` is a gateway built-in (like `web_search` and `python`), offered on every chat
turn - the reader asked for a letter, not for a toggle - and it writes nothing: it returns
`{title, format, markdown}`, the artifact rides the existing `tool_result` event onto the tool segment,
and the transcript paints a download card. The bytes are rendered on demand by the same `/export` route
the footer menu uses, so reload, incognito-style privacy and a read-only container all behave.

**Proof** (temp user, a real turn against the live API):

```
openai/gpt-oss-120b -> done | ["thought","tool:create_document:ok=true doc=Lorem Ipsum.docx","thought","text"]
answer: "Here's a brief summary of the file you just downloaded…"
DOWNLOAD -> 200 application/vnd.openxmlformats-...docx 1685 b | filename="Lorem Ipsum.docx"
docx opens -> "Lorem Ipsum | Lorem ipsum dolor sit amet, consectetur adipiscing elit. Integer nec odio…"
```

The `.docx` is read back by **mammoth**, not by our own writer. `apps/api/tests/doc-export.test.ts` grew
4 cases for the tool (accepts, unknown format falls back to docx, missing content is a RESULT not a
throw, no title still gets one) - 13 pass in that file.

A model that cannot take tools simply never sees it (`allam-2-7b` answered "I cannot create files"),
which is the model-capability gate doing its job rather than a bug. Chat + api rebuilt; `Ready to
download` is in the served bundle. Lint clean, 404 tests pass, `check:budget` 235 files 0 fail.

**The Models page blanked when Options was opened.** Two `<DropdownMenuLabel>`s were direct children of
`DropdownMenuContent`, and Base UI 1.8's `GroupLabel` calls `useMenuGroupRootContext()`, which THROWS
without one (`Menu.Group`/`Menu.RadioGroup`) - "MenuGroupContext is missing", shipped as
`Base UI error #31`. A throw during render of the popup unmounts the React root, so the page went
blank rather than the menu failing.

Verified in the dependency, not guessed:

```
menu/group/MenuGroupContext.js:  if (context === undefined) throw new Error('Base UI: MenuGroupContext is missing…')
menu/group-label/MenuGroupLabel.js:  const setLabelId = useMenuGroupRootContext();
```

Fix: each label and its radio group wrapped in `<DropdownMenuGroup>` in `pages/Models.tsx`.

**Guard**: `apps/web/tests/dropdown-label-group.test.ts` walks every `.tsx` with a tag stack and fails
on a label with no group above it - a source check, because the failure only happens when the popup
mounts (a server render skips it, so a render test cannot see it without a DOM). It reported
`Models.tsx:198` and `Models.tsx:205` before the fix and nothing after, and a second case pins the check
itself against that exact markup so the guard cannot rot into always-green.

## Feature: an account's real model entitlements - 2026-12-05

A provider's `/models` is a catalogue, not a plan. Copilot lists 56 models of which only the `gpt-4o`
family served; OpenCode Zen's free tier runs out; Codex lists slugs the plan excludes; retired ids stay
listed for months. The gateway kept routing to models that answer 404, which a person reads as "the
model is broken".

- **The check is a real probe.** `POST /accounts/:id/check-models` asks the provider, one token per
  model, ≤24 per call (each is a real upstream request) and resumable: it records what it proved and
  continues from there next time rather than re-probing the same first batch forever. Never scheduled -
  a sweep over 344 models would spend real money to learn something that changes weekly.
- **Stored on the account** (`Account.modelChecks = {checkedAt, available[], unavailable[]}`) and
  returned by `GET /accounts`, so the row shows "3 models refused" with the ids in its tooltip and a
  menu action to check again.
- **Verdicts are distinguished**, which is the whole safety of it: `account` (401/402/403) and
  `throttled` (429) STOP the run, because recording a stripped free tier's models as "unavailable"
  would route around a working account. Only a 404, or a 400/422 whose message names the model, is a
  refusal.
- **Routing honours it** (`services/routing-pool.ts`): a refused model is not offered to that account,
  and when every account claiming a model refused it the pool is EMPTY with a plain error - the old
  "nothing claims this id" fallback would retry exactly what was refused.

**Proof** (live, groq account, three consecutive runs of 4 models):

```
listed models: 10
run 1 -> served-this-run: 4 | refused total: 0 | remaining: 6
run 2 -> served-this-run: 3 | refused total: 1 | remaining: 2
run 3 -> served-this-run: 0 | refused total: 3 | remaining: 0
stored -> {"available":7,"unavailable":3}
request for a refused model -> 502 "No account can serve qwen/qwen3.6-27b: every provider listing it
                              refused the model. Re-check the account's models, or pick another model."
request for a served model  -> 200
```

The three groq ids the provider refused: `qwen/qwen3.6-27b`, `llama-3.1-8b-instant`,
`llama-3.3-70b-versatile` - catalogue entries that no longer answer.

`services/routing-pool.ts` is new: the pool helpers left `provider.ts`, whose allowance was then
**lowered 1163 → 1072** so the debt can only keep shrinking. Tests: 7 cases for the classification and
the stored shape (`apps/api/tests/model-check.test.ts`); lint clean, 413 pass, `check:budget` 240 files
0 fail. Console rebuilt; `Check models` is in the served bundle.

**Why an OpenCode Zen account answers 429 with a valid token, and two classifier bugs it exposed.**
Direct probes of the live account (`providerService.testAccount`, one token each):

```
beam-free            -> 410 "Model beam-free has been deprecated."
big-pickle           -> 429 "Free usage limit reached. Free models work in OpenCode; subscribe to OpenCode Go"
cat-jam-free         -> 400 "Upstream request failed: Model is unavailable."
claude-fable-5       -> 403 "Model access is disabled. Change model access at https://opencode.ai/console/…"
```

So the token is fine and three different things are true at once: retired ids, **model access disabled in
the OpenCode console** for the Claude family, and **no free quota left** - a valid credential with no
entitlement is exactly what the 429 means. The gateway was reporting it correctly; the catalogue was not.

Two bugs in the check shipped an hour earlier, both found by running it here:

1. **410 was `transient`**, so "Model beam-free has been deprecated." stopped the entire run on model #1:
   "6 proved, 146 remaining", nothing recorded. `410` is now a model verdict (it is the retired-id answer),
   alongside 404.
2. **A 429 or an upstream hiccup ended the run.** On an account whose free tier is spent that means
   *nothing behind it is ever learned*. Now only a refused CREDENTIAL stops (every remaining model would
   answer the same way); a rate limit skips that model, is recorded as `skipped`, and the run continues -
   nothing is claimed that was not proven.

Third: a 403 whose message names the model ("Model access is disabled") is an ENTITLEMENT refusal for that
model, not a bad key, or the first Claude id would stop the check too.

**Proof** (three runs of 6 on the real account):

```
run 1 -> proved: 1 | refused total: 5  | skipped: 1 | remaining: 141 | stopped: complete
run 2 -> proved: 1 | refused total: 10 | skipped: 1 | remaining: 136 | stopped: complete
run 3 -> proved: 1 | refused total: 15 | skipped: 1 | remaining: 131 | stopped: complete
stored -> {"available":0,"unavailable":15}
refused: beam-free, cat-jam-free, claude-3-5-haiku, claude-fable-5, claude-fable-5-1, …
```

`apps/api/tests/model-check.test.ts` grew to 8 cases (410, the 403-message rule, and the "bare 403 is the
credential" counter-example). Lint clean, 414 pass, `check:budget` 240 files 0 fail; console rebuilt.

## Bugfix: "Make me lorem Ipsum document" produced a python-docx script - 2026-12-05

The model offered `create_document` did not call it and answered with `pip install python-docx`,
`python make_doc.py` - advice the person cannot follow, because the chat has no shell on their machine.

**Two causes, measured separately** (Mistral's `deepseek-v4-1-flash-1017`):

```
takes tools: true          (catalogue says tool_call: true)
with tools offered   -> no structured tool_calls; a python-docx script in the text
with the instruction -> <function_call>create_document(title=…, content="""…""")</function_call>
with tools withheld + no instruction -> a clean prose document   ← correct
```

1. **The model cannot emit a tool call** even though the catalogue marks it capable. A short, evidenced
   deny-list in `services/model-capabilities.ts` withholds the tool surface from it. Offering a tool to a
   model that answers in prose *about* the tool is worse than not offering it: the pseudo-call reached the
   bubble and the export as raw markup.
2. **The document instruction was unconditional.** A model that cannot call the tool imitates one when it
   is told the tool exists. The instruction is now prepended only when `modelTakesTools(model)` - so a
   capable model gets the tool and the guidance, and an incapable one is simply asked for the document and
   writes it.

**Proof** (live turns, both models):

```
deepseek-v4-1-flash-1017 -> done ["text"]        markup leak: false | script: false
   head: "Here is a standard \"Lorem Ipsum\" document, formatted with he…"
   export -> 200 5998 b docx, mammoth reads it back
openai/gpt-oss-120b      -> done ["thought","tool:create_document (card)","thought","text"]
```

So the path is complete either way: a capable model returns the file as a card, an incapable one returns
the document as prose and the reply's Download button renders it. Tests: `apps/api/tests/model-tools.test.ts`
(2 cases - the deny-list entry, and "unknown keeps the caller's tools"). Lint clean, 416 pass,
`check:budget` 241 files 0 fail.

**Correction (2026-12-06).** The measurement above was invalid: the Mistral adapter had `tools: false`, so
"with tools offered" meant only the prompt instruction - no `tools` array ever reached the API. The model
is tool-capable when the array is actually on the wire (`dsh-mistral-vibe` sends tools to it). The adapter
now sends tools, maps Mistral's array-shaped reasoning content, and the hardcoded deny-list is gone;
`deepseek-v4-1-flash-1017` keeps the surface the catalogue grants it. Tests:
`apps/api/tests/provider-mapping.test.ts` (thinking and text chunks) and `model-tools.test.ts` (catalogue
decides; 316 pass).

**The chat picker no longer offers an empty provider.** The list came from active accounts alone, so a
provider whose every model is switched off on the Models page still got a tab - one that opens onto an
empty list, which reads as a broken picker. The accounts still decide which providers EXIST (no live
credential, no provider), and the catalogue decides which of them have something to pick; the filter is
applied to the buckets, and a dropped provider loses its `models` entry too.

The client also stopped trusting a persisted provider: if `waypoint.quickchat.provider` names one that is
no longer offered, it falls back to the first available (the model-level equivalent already existed -
`setModel(prev => payload.models.includes(prev) ? prev : "")`).

**Proof** (admin user; disable one provider's only model through the API's own bulk route):

```
before  -> providers: ["groq:10","mistral:1","codex:1","opencode_zen:1"]
disabled 1 model(s) of mistral -> 200
after   -> providers: ["groq:10","codex:1","opencode_zen:1"]
victim offered? false | bucket present? false
restored -> 200 | victim offered? true | models: 1
```

Lint clean, 416 pass, `check:budget` 241 files 0 fail. api + chat rebuilt; `/` answers 200 on `:3100`.

**Plugins can add UI, and a popular skill shows Added (2026-12-07).** A manifest now has an optional
`ui` block with three presentation-only slots: `sidebar` entries (label, allow-listed icon, page slug),
`pages` (Markdown, up to 20k each, rendered by the app - an html fence still goes through the
opaque-origin iframe), and typed `settings` (toggle/text/select, stored under
`pluginSettings[pluginId]`, rendered on the plugin page and under Settings > Plugins). There is no
script, URL, tool registration or server hook in the block; page bodies may interpolate `{{key}}` from
their own settings as plain text. Limits and cross-field checks live in `plugin-manifest.ts`.
Installed first-party copies keep their edited skills but take the current built-in theme/UI, so an
existing UI Playground install gains its page without a reinstall.

The skills.sh list now marks rows already in the library, so the card renders `Added` instead of
offering `Add` again, and importing invalidates the catalogue query.

Aurora now paints the sidebar tokens too (`--sidebar`, `--sidebar-foreground`, `--sidebar-accent`,
`--sidebar-border`, `--sidebar-ring`), not only the page tokens. Live proof against the running API:
UI Playground install returned `sidebar [{label:"UI Playground",page:"playground"}]`, one page and the
`density` setting; the page body carried `{{density}}`; a saved value read back as `spacious`; an
installed Aurora read `sidebar #0f0a1c`, `sidebarAccent #241a38`. The public leaderboard marked
`find-skills:true` with the library slug supplied. 494 tests pass, all six workspaces lint clean,
`check:budget` 0 fail; api, chat and console rebuilt and healthy.

**The Rust `/v1/models` listing is cached, and it now beats the TypeScript gateway (2026-12-07).**
The port rebuilt the whole catalogue from `accounts` and the price snapshot on every request, while
`apps/api/src/services/model-catalog.ts` had held its listing for ten seconds. Measured before, 10k
requests at 100 concurrent callers against the same Postgres: 2,233 rps / p50 43.9 ms / 46% Postgres
CPU / 318% api CPU; the TypeScript gateway answered 2,923 / 34.9 / 36% / 117%. `crates/wp-api/src/
wiring/catalog_cache.rs` holds one listing for `MODEL_CATALOG_TTL_MS` (10 s; `0` disables it, the same
variable TypeScript reads) and holds the slot's lock across the build, so a burst costs one rebuild and
N waits - the TypeScript `inFlight` map without the map. There is no explicit invalidation: a model
added or disabled appears within the TTL, which is the same bound the TypeScript gateway has across
replicas. After: **3,113 rps / p50 31.3 ms / p95 36.4 ms / 12.8% Postgres CPU / 140% api CPU / 52 MiB
RSS**. `cargo test --workspace` 1,163 pass / 0 fail (wp-api 380, three cache invariants and one route test: two requests inside the TTL read the pool once), `cargo clippy --workspace -D warnings` clean,
`bun run check:crates` 0 fail.

**The database schema belongs to `crates/wp-db`, and the live database was adopted without a rebuild (2026-12-07).**
`prisma/schema.prisma` had been the schema owner while `crates/wp-db/migrations/0001_init.sql` sat next to it, stale: five
tables and nine columns existed only in the Prisma side (`catalog_providers`, `codex_sign_ins`, `conversation_runs`,
`notifications`, `plugins`, `provider_logos`; `"cacheRead"`, `"cacheWrite"`, `usedCount`, `scope`, `client_profile`,
`model_checks`, `archived_at`, `plugin_id`, `auto_capture`), and `pool::MIGRATOR` had no caller, so the port never applied
anything. A database built by `0001` alone could not serve one chat turn: `conversation_runs` was missing and the price
queries select `"cacheRead"`.

`0002_schema_parity.sql` closes the gap and is additive only - no `DROP TABLE`, no `DROP COLUMN`, no `DELETE` (a test
asserts it, comment lines stripped); the single `DROP` is `disabled_models_provider_model_key`, the two-column unique that
would forbid a model holding both an `all` and a `chat` row. `wp_db::pool::migrate` is now the **first boot step** of every
Rust role (`BootStep::SchemaMigrated`, under sqlx's Postgres advisory lock) and a failure is fatal instead of serving through
`column does not exist`. A database older than the port is **baselined**: `to_regclass('public.roles') IS NOT NULL AND
to_regclass('public._sqlx_migrations') IS NULL` records `0001` with the checksum of the embedded file (`sha384`, 48 bytes)
and never re-runs it. The `migrate` compose service is gone, and so is the TypeScript image's `db push` branch:
`apps/api/docker-entrypoint.sh` now only `exec`s its command, so one thing in the stack writes DDL.

Verified, live, on the dev database (backed up first to `pg_dump -Fc`, 1.34 MB): boot logged `adopted a database created
before this crate owned the schema version=1`, `_sqlx_migrations` held `1|t|48` and `2|t|48`, table count went 35 -> 36
(`_sqlx_migrations` only - `request_bodies` was *not* created, because `0001` was adopted rather than run), and
`users=3 accounts=6 requests=1156 conversations=23 skills=5 plugins=4 runs=30` before and after. A second boot logged no
adoption and answered `/v1/models` 200 with 42,932 bytes. A fresh database (`wp_fresh`) ran `0001` then `0002` and matched
the live column list except `0001`'s dead residue (`cache_read`, `cache_write`, `used_count`). Dropping `_sqlx_migrations`
by hand - what a manual `prisma db push` does - was re-adopted on the next boot with both versions recorded again. Gates:
`cargo test --workspace` 1,165 pass / 0 fail, `cargo clippy --workspace -D warnings` clean, `bun run check:crates` 0 fail,
`bun run check:budget` 0 fail, `docker compose config` valid for the base file and the Rust overlay.

**The port's dead surfaces are gone: replay, prompt cache, Redis lease, and both DDL paths outside `crates/wp-db` (2026-12-07).**
Following the DB-ownership switch, four things the port carried had no reader. Each was removed rather than left: **replay** (`wp-features/src/replay`, `wiring/replay_store.rs`, `request_bodies` model and insert, `GET /requests/{id}/replayable`, `POST /requests/{id}/replay`) because only the read half existed - `stash::store` had zero callers, so the endpoint could only ever answer `NothingStored`, and `request_bodies` was missing from the live database anyway; **the prompt cache** (`wp-features/src/cache`, `wiring/cache_store.rs`, `jobs/cache.rs`, `prompt_cache_entries` model, `GET|DELETE /cache`, `POST /cache/sweep`) because nothing called `lookup`/`store_answer` and `prompt_cache_entries` existed in neither migration nor the live database, so the sweeping loop logged an error every tick; **the Redis lease** (`wp-core/src/lease*`, `pub use`, the `redis` dependency) because no loop used it - `cargo tree -i redis` now finds no package; and the **TypeScript entrypoint's `prisma db push`** (`apps/api/docker-entrypoint.sh`, its Dockerfile lines, `SKIP_DB_PUSH`, `bun run db:push`/`db:migrate`).

That also closed a control with no reader in the new implementation: `wp_db::PoolMode` existed but nothing selected it, so a pooled deployment would have handed PgBouncer a prepared-statement cache. `WAYPOINT_POOL_MODE=pgbouncer` now sets it (`pool_settings` in `main.rs`, with a test), and `WAYPOINT_DIRECT_DATABASE_URL` is read by the migrator so DDL never goes through a transaction-mode pooler.

Measured after: `cargo test --workspace` **1,132 passed / 0 failed / 1 ignored** (was 1,165; 34 tests belonged to the deleted features, one added for the pool mode), `cargo clippy --workspace --all-targets -- -D warnings` clean, `bun run check:crates` **522 files / 83,820 lines / 0 failures** (was 537 / 86,477), `bun run lint` clean, `bun run test` 495 pass / 0 fail, `bun run check:budget` 0 fail, `docker compose config` valid for base and overlay. Live smoke against the migrated database, role `api`: boot `steps: 3` (schema, roles, settings), `GET /v1/models` 200, `/healthz` 200, `/auth/captcha` 200, and `/cache`, `/requests/x/replay`, `/requests/x/replayable` all **404** - removed, not failing.

**The API key list is cards, and the drawer's expiration resolves visibly (2026-12-08).**
`GET /v1/models`-style table rows were the wrong shape for a key: eight unrelated facts on one line meant a phone scrolled sideways with the status off-screen. Each key is now a `KeyCard` - identity and status in the header, prefix and window usage beside them, then a four-fact grid (`Models`, `Concurrent`, `Expires`, `Last used`) that wraps to two columns below `sm`. Measured at 390 px: list item 358 wide, `document.scrollWidth === innerWidth`, no dialog overflow; at 1280 px the four facts sit at x = 329/558/788/1018 in a 936 px card. The page follows the MCP/Models idiom: `PageHeaderActions` for the one action and no `Card` around the list (the card-in-card the `section.tsx` doc warns about), with skeleton rows while loading.

Expiration was not computing nothing - it was computing invisibly. Choosing a preset changed only the trigger label, so it read as broken. The resolved moment is now always shown in the native datetime input for any preset (`7 days` -> `2026-12-15T15:33`, `30 days` -> `2027-01-07T15:10`, both measured), editing it switches the select to `Custom`, and `Custom` keeps the existing moment. End-to-end: a key created through the UI with `7 days` stored `expires_at = created_at + 7 days` in Postgres (the probe key was deleted after; its audit-log create entry remains).

The rotate action now asks for the grace window (`Nothing / 1 hour / 24 hours / 3 days / 1 week`) in a responsive sheet instead of fixing it at 24 h with no UI. Gates: `tsc --noEmit` clean for web and api, `bun run test` 499 pass / 0 fail, `bun run check:budget` 0 fail. The console and chat containers were rebuilt, so the change is live on this stack.

**Four response- and first-load-path optimizations in the Rust port and web shell (2026-12-18).**
- **Every public model listing reads one cache.** `catalog_cache` now carries account claims and parsed aliases, built once per `MODEL_CATALOG_TTL_MS`; `/v1/models`, `/v1beta/models`, `/api/tags` and `/api/show` all reuse it instead of reading `accounts` and all `system_settings` rows per request. Warm requests across all four surfaces read the pool/settings once; TTL 0 still rebuilds each time.
- **Person context reads run concurrently.** The five independent DB reads in `PgPeople::context` (personalization, memories, knowledge, skills, quick answers) use one join instead of five sequential awaits; failure defaults/warnings unchanged.
- **Request-log writes leave the response tail.** Production `wp-api` starts `RowQueue` over `PgRowSink`; `Row::write` enqueues and returns. A worker writes FIFO through the existing bounded `Queue`; graceful shutdown stops new rows, drains up to 5 s, then logs remaining/dropped/failed counts and aborts a stuck worker. Test wiring leaves `row_queue: None` so stub assertions stay synchronous.
- **Web routes and shells are lazy.** Console and chat route pages, both layouts, and console `Login`/`Setup`/`Health` load through `React.lazy` with a shared `RouteLoading` fallback. Built initial graph: console entry 7 kB + 406 kB shared helper + vendor chunks, chat entry 4.9 kB + shared chunks; previous single main chunk was 2.15 MB. Dashboard (332 kB), markdown (333 kB), console-layout (478 kB), QuickChat (87 kB) and Login (15 kB) are now separate chunks. `/login` loads no dashboard/chat/layout chunk.

Verified offline: `cargo test --workspace` 572 passed / 1 skipped, `cargo clippy --workspace --all-targets -- -D warnings` clean, `bun run verify` (all six workspace `tsc --noEmit` + 499 tests) clean, `bun run check:crates` 0 failures, `bun run check:budget` 0 failures, Vite production build clean. Live Docker stack not rebuilt for these four changes.

**Pricing, budgets, list queries, search indexes, queue batches and keyset paging (2026-12-18).**
- **Cost and budgets wired in the Rust port.** A shared `PriceCache` (10 s TTL, invalidated after price sync writes; reused by `/models`) resolves the actual provider/model; `Row::write` now records computed cost, distinguishing unpriced from a real free row. A shared `BudgetService` enforces key, user and instance caps (lowest wins) on generation paths, returns protocol-shaped 429 `budget_exceeded` with no `Retry-After`, stamps warn headers on buffered and streamed responses, and invalidates spend/instance caches on policy edits. Instance key matches TS `budget.instance`.
- **Model aliases on Gemini/Ollama.** `/v1beta/models` appends enabled cached aliases in Gemini model shape; `/api/show` resolves enabled aliases to target details and reports 404 for unknown/disabled targets, reading only cached listing data.
- **Set-based admin lists.** User/role/conversation/folder/search list endpoints no longer query per row; joins/lateral grouped counts replace the N+1 loops, and search uses `EXISTS` instead of `DISTINCT` join.
- **Trigram search indexes.** Migration `0003_conversation_search_trgm.sql` enables `pg_trgm` and adds GIN trigram indexes on `lower(conversations.title)` and `lower(conversation_messages.content)`.
- **Skills-only person context.** `personalize:false` now runs only the skills read (skips personalization/memories/knowledge/quick-answer queries); `None`/`true` keep the concurrent five-read path.
- **Request-log queue batches and keyset pagination.** Background queue drains up to 64 FIFO rows per multi-row INSERT, falls back to per-row writes to isolate a failed batch, and preserves drain/timeout behavior. `/tokens/requests` supports opaque cursors `(timestamp,id)` and caps count at 10,000 with `totalCapped`; web UI uses cursor history when fields exist and falls back to legacy offset paging for the TypeScript API.
- **Admin `/models` cache.** Uses the shared price snapshot instead of reloading `model_prices` per request; invalidation and unreadable-snapshot error behavior tested.

Verified offline: `cargo test --workspace` 572 passed / 1 skipped, `cargo clippy --workspace --all-targets -- -D warnings` clean, `bun run verify` 505 tests passed, `bun run check:crates` 0 failures, `bun run check:budget` 0 fail (23 pre-existing warnings), Vite production build clean. Not run live: migration/index build, DB row-cost/budget integration, multi-row insert failure against Postgres; Docker stack not rebuilt.

**Transport TLS moved to post-quantum hybrid-only (2026-12-19).**
Both page containers (`console` and `chat`) now terminate TLS themselves on public `443` (`3000:443`, `3100:443`) and offer **only** TLS 1.3 with the hybrid **`X25519MLKEM768`** key-exchange group and AES-256-GCM-SHA384/ChaCha20-Poly1305 ciphersuites. Built-in HTTP `:80` stays internal for the compose healthchecks and API `/health` probes (not published). HSTS `max-age=63072000` is set at server level and repeated in locations that define their own `add_header` (nginx drops inherited headers there). Compose requires `WAYPOINT_TLS_CERT` / `WAYPOINT_TLS_KEY` (mounted at `/etc/nginx/waypoint/tls/`), defaults both origins to `https://localhost:3000|3100`, and updates OIDC redirect/CORS defaults; `.env.example` documents the vars. `apps/web/Dockerfile` generates a throwaway cert only inside its build `RUN` to run both `nginx -t` validations, then deletes it. `docs/rust-deploy.md` examples use `https`/`-k`.

Verified: `docker build` with nginx 1.31.10 / OpenSSL 3.5.9 passes both config tests; runtime handshake with an OpenSSL 3.5.4 client negotiated `TLSv1.3`, `X25519MLKEM768`, `TLS_AES_256_GCM_SHA384`, cert verification OK. Classical `-groups X25519` and `-ciphersuites TLS_AES_128_GCM_SHA256` were rejected (alert 40); TLS 1.2 was rejected (alert 70); internal HTTP `:80` still serves the console document for probes. `bun run verify` 506 pass / 0 fail (including new TLS scene assertions in `page-documents.test.ts`), `docker compose config --quiet` passes with cert vars set. Limits: certificate signatures are still classical ECDSA/RSA (no ML-DSA CA), internal Docker-network traffic remains plaintext HTTP, and clients without `X25519MLKEM768` are refused by design. Not run live: full compose stack with a real trusted certificate.

**Web TLS keypair now auto-generated in container tmpfs (2026-12-19).** Removed the `WAYPOINT_TLS_CERT` / `WAYPOINT_TLS_KEY` compose bind mounts and env requirements. `apps/web/nginx/docker-entrypoint.d/50-waypoint-tls.sh` runs before nginx, creates `/run/waypoint-tls` mode 700 under `umask 077`, derives SANs from both `CONSOLE_ORIGIN` and `CHAT_ORIGIN`, generates a self-signed ECDSA P-256 certificate (3650 days) with SANs for both hosts, leaves the key mode 600, and regenerates on every start. Compose mounts `/run/waypoint-tls` as a non-persistent `tmpfs` (`rw,nosuid,nodev,noexec,size=1048576,mode=0700`) in both page containers, so no host path, named volume, or image layer holds the key. Runner image keeps `openssl` installed; build-time `nginx -t` still uses a throwaway cert deleted in the same RUN. Runtime image sizes/tests: Docker build config tests pass, container served HTTP internal `:80`, and OpenSSL 3.5.4 negotiated TLS 1.3 / `X25519MLKEM768` / `TLS_AES_256_GCM_SHA384` against the generated cert; certificate showed both SANs, `mounts=0` with tmpfs present, key mode `-rw-------` in a `drwx------` dir. `bun run verify` 507 pass / 0 fail. Limits: self-signed cert means browsers report an untrusted certificate and restarting rotates the keypair; host Docker root can still inspect a running container's tmpfs, and public-CA trust needs a real domain/cert or external TLS terminator.

**Offline test hot path: 141.19 s → 10.54 s (13.4x) (2026-12-19).** Baseline `cargo test --workspace --quiet` took 141,188 ms with a cached build; per-package timing isolated `wp-api` at 132.6 s, then `routes::admin::coverage::gates::the_personal_surfaces_are_open_to_any_signed_in_user` at 130,895 ms. The coverage sweep fires 49 personal routes against `wiring::testing::lazy_pool()`, whose production `acquire_timeout` (5 s) made every missing-database route wait, even though tests deliberately need no DB. Probe after setting the test pool's `acquire_timeout` to 50 ms: that test 2,154 ms (60.8x), workspace 10,540 ms (13.4x). Guardrails: `cargo test --workspace` 574 passed / 1 skipped, clippy workspace clean, `bun run verify` 507 passed, `check:crates` 0 failures, `check:budget` 0 failures (23 pre-existing warnings), Vite build clean. Tried 1 ms first (10.18 s workspace, 1.05 s probe) and restored 50 ms as a safer margin. No production or web change made: measured baselines (initial web JS 645,437 bytes, web build 30,971 ms, verify 13,209 ms) had no comparable hot path isolated, so no 10x claim there. `cargo fmt --all -- --check` is already red across unrelated pre-existing files; the edited file parses under its crate edition.

**Live hot-path probe: cached alias index on `/v1/models`, 3x; analytics parallelization rejected (2026-12-19).** Built two `waypoint-api` images from the same tree with only the edits toggled, recreated the live `api` container, and ran the same warm Bun client against `http://127.0.0.1:3001` in 3x100 sequential + 20x20 concurrent rounds.
- Baseline (`getAliases()` database read per public listing request): `/v1/models` p50 **0.78–0.80 ms**, p95 **1.10–1.26 ms**, concurrent median **2,486 rps** (one round).
- Changed `apps/api/src/routes/models.ts` to read the 10 s `aliasIndex()` cache (same enabled filter/shape; no alias DB query on warm hits). After: p50 **0.26–0.35 ms** (~2.7x), p95 **0.42–0.55 ms** (~2.4x), concurrent median **7,754–8,681 rps** (~3.4x). Rust already carries cached aliases in `CatalogListing`; no change needed there.
- Failed attempt: parallelized the four independent `getAnalytics` SQL reads with `Promise.all` in a new helper and reverted only that change after A/B showed no consistent win (baseline p50 **3.70–4.22 ms** vs parallel **3.47–4.77 ms**; noise dominated because local queries are sub-ms). `apps/api/src/services/analytics.ts` restored; no helper left behind.
- Also changed Rust `routes/admin/ops/usage.rs` `names()` to reuse `AppState.admin.prices` instead of loading every `model_prices` row through `price_store::load` per analytics/requests request; unit/compile checks pass (same cached snapshot and invalidation the admin `/models` page uses).
- Guardrails: `bun run verify` 508 pass / 0 fail (added `hot-path-cache.test.ts` asserting `/v1/models` stays on `aliasIndex`), `cargo test --workspace` pass, `cargo clippy --workspace --all-targets -- -D warnings` clean, `check:crates` and `check:budget` 0 fail. No live benchmark for Rust `/tokens/analytics` because the running stack serves TypeScript; no DB/UI/Chat 100x claim — those paths are already sub-5 ms locally and the initial web graph is 645 KB, so a 100x target is physically inconsistent without dropping features.

**Cached validators, HTTP/3 and stale-while-revalidate (2026-12-19).**
- `/v1/models` (TypeScript) now caches the serialized 43,588-byte JSON keyed on `modelCatalogRevision()` + `modelAliasRevision()` + `MODEL_CATALOG_TTL_MS` (`service/http-cache.ts` owns weak ETag, If-None-Match, Cache-Control). Responses carry `ETag`, `Vary: Accept-Encoding` and `Cache-Control: public, max-age=10, stale-while-revalidate=60` (or `no-store` when the TTL is 0); matching `If-None-Match` returns 304 with an empty body. Rust returns the same headers from a pre-serialized `Bytes` body held in `CatalogListing`, with `W/` SHA-256 ETag, `cache_control_for`, and unit-tested RFC 7232 matching; `wp-api` uses the workspace `bytes` dependency for ref-counted body clones. Live before/after on the TS API: sequential p50 0.26–0.35 ms → 0.24–0.30 ms (near HTTP floor), concurrent median 7,754–8,681 → **14,161–20,190 rps** (~2x); headers verified live (200 + ETag + Cache-Control, 304 empty body).
- Both nginx configs add `http3 on`, `listen 443 quic reuseport` (+ HTTP/2 stays on), `ssl_session_cache shared:WaypointTLS:10m`, `ssl_session_timeout 1d`, `ssl_session_tickets on`, and `Alt-Svc: h3=":443"; ma=86400` repeated on locations that define headers. Compose publishes `3000:443/udp` and `3100:443/udp`. Live: Alt-Svc/HSTS present on HTTP and TLS responses; OpenSSL 3.5.4 resumed with `Reused, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384` using a saved session. HTTP/3 handshake itself was not exercised (no h3 client here; nginx config accepted and UDP published).
- Browser stale-while-revalidate: `useAnalytics`, `useRequests`, `useModelCatalog` now use `staleTime: 10_000` alongside existing `keepPreviousData`/placeholder behavior, so remounts within the server cache window render cached data without an immediate refetch. Not browser-profile-timed.
- Guardrails: `bun run verify` **509 pass / 0 fail**, `cargo test --workspace` pass, `cargo clippy --workspace --all-targets -- -D warnings` clean, `check:crates` 0 failures, `check:budget` 0 failures (23 pre-existing warnings), `docker compose config --quiet` pass, web image built with both `nginx -t` checks, live `console`/`chat`/`api` healthy. CDN cache needs a Cloudflare Cache Rule for `/v1/models` because Cloudflare does not edge-cache JSON by default; origin now supplies ETag/Cache-Control and 304 support.

**Gap closure: HTTP/3 probe, browser stale-time profile, cache-rule setup (2026-12-19).** `aioquic` 1.9.3 completed a real HTTP/3 GET against both published origins (`:3000` and `:3100`): `:status 200`, 43,588-byte body, ETag and Cache-Control present. Alt-Svc now derives the authority from `$http_host` (`map $http_host $waypoint_h3_authority` in `common.conf`) so direct localhost answers `h3="localhost:3000"` while Cloudflare still serves `h3=":443"`. Playwright Chromium on `https://waypoint.wincs.dev` (refresh fulfilled with an admin token; no credential printed) profiled navigation Dashboard → Requests → Dashboard inside 10 s: initial `/auth/me`, `/tokens/analytics`, `/tokens/requests` each 1; to-requests `/tokens/requests` 1; back-dashboard **0** analytics/requests requests, dashboard rendered. Added `apps/web/tests/stale-time.test.ts` guarding `staleTime: 10_000` on the three hooks. `docs/cloudflare-caching.md` records the exact Cache Rule (`GET /v1/models`, respect origin TTL 10 s) and verification steps; live probe still returns `cf-cache-status: DYNAMIC` and no Cloudflare API/zone credential exists on this host, so applying the rule is an external blocked step. Guards: `bun run verify` 512 pass / 0 fail, `cargo test --workspace` pass, clippy clean, `check:crates` 0 fail, `check:budget` 0 fail (23 pre-existing warnings), both images rebuilt, compose config valid, services healthy.

**Origin-outage fallback for `/v1/models` (2026-12-19).** Listing responses now carry `stale-if-error=60` after `stale-while-revalidate=60` in both TS (`http-cache.ts`) and Rust (`catalog_cache.rs`). nginx page containers add a bounded `proxy_cache_path /var/cache/nginx/waypoint-public` and an exact `location = /v1/models` (leaving streaming `/v1/` cache off) keyed by host + Origin + URI with `proxy_cache_lock`, `proxy_cache_background_update`, and `proxy_cache_use_stale error timeout invalid_header updating http_500..504`, reporting `X-Waypoint-Cache` and repeating HSTS/Alt-Svc. Live proof: local GET direct `/v1/models` first `X-Waypoint-Cache: MISS`, next `HIT`, `Cache-Control: public, max-age=10, stale-while-revalidate=60, stale-if-error=60`; stopped `waypoint-api-1`, waited 11 s, GET returned **200 STALE**, 51,010-byte body with catalog intact, status `X-Waypoint-Cache: STALE`; restarted API healthy. Cloudflare full-origin outage already returned 200 `UPDATING` with stale body when console was stopped (Age 15, 43,588 bytes) and `HIT` new ETag after recovery. Guardrails: `bun run verify` 513 pass / 0 fail (page-document test asserts only `/v1/models` has proxy cache + stale rules), `cargo test --workspace` pass, clippy clean, `check:crates` 0 fail, `check:budget` 0 fail (23 pre-existing warnings), compose valid, containers healthy. Caveat: nginx's stale entry can persist while the API remains down as long as it is accessed within its 60 s inactive window; `stale-if-error=60` is an upstream hint for browsers/CDNs, not an nginx cap.

**Account-scoped model catalogues; OpenCode Zen/Go models actually fetched (2026-12-18).**
- **OpenCode Zen and Go now fetch their own `/models` with the account's Bearer key** instead of being custom/unsupported: TS specs `modelsUrl: https://opencode.ai/zen/v1/models` / `.../zen/go/v1/models` with `discovery: bearer`; Rust specs use `models_url: Some(...)` + `DiscoveryKind::Bearer { path: None }`. Live endpoints returned 14/9 ids for the active keys (vs models.dev's 159/70); sync kept 10/7 priced chat models and reported the unpriced/non-chat skips.
- **Removed models.dev as a model-id source.** `catalog-model-ids.ts` and its call from `buildModelCatalog` removed; provider sync writes only fetched/filtered ids and updates **all** accounts of that provider (`updateMany`) rather than a union with every `model_price` id and only the first account. This fixes Codex free accounts advertising OpenAI's whole models.dev catalogue (62 ids / 67 union) and Mistral's 60+;
- **Rust sync** already stored only filtered fetched ids via `filter_sync_models` and built the catalogue only from active `Account.models`; its OpenCode specs now expose the real discovery URL. Removed the false `visibility: "hide"` entitlement filter in both parsers after probing live Codex free-account rows: `gpt-5.6-luna`, `gpt-5.6-terra`, `gpt-reserve` and `codex-auto-review` all answered a one-token completion with HTTP 200. Updated `failures.rs`/`framing.rs`/`dialects.rs` tests and `provider-specs`/`account-scoped-catalog` TS tests.
- **Live cleanup and proof:** rebuilt/recreated `api`, ran `POST /providers/{codex,opencode_zen,opencode_go,groq,mistral}/models/sync` with an admin token: codex `4` (`gpt-reserve`, `gpt-5.6-terra`, `gpt-5.6-luna`, `codex-auto-review`), zen `10`, go `7`, groq `7`, mistral `25` on both Mistral accounts. All four Codex rows passed a one-token test (terra/reserve/auto-review/luna). DB account counts now match exactly; `/v1/models` carries 3 visible Codex rows (operator's existing disabled marker hides `gpt-5.6-terra`), 7 groq, 4+4 visible OpenCode, Mistral hidden by existing per-model switches (disabled markers left untouched). No request errors in sync logs.
- Guardrails: `bun run verify` **515 pass / 0 fail**, `cargo test --workspace` pass, clippy clean, `check:crates` 0 fail, `check:budget` 0 fail (23 pre-existing warnings), web image rebuilt and containers healthy.

**Mistral resold models restored without reopening models.dev pollution (2026-12-19).** Added `catalogueIncludesModelsDevIds(provider)` (`provider-spec.ts`), true only for Mistral: its `/models` omits DeepSeek/GLM/Zai ids that models.dev prices and the API serves. `catalog-model-ids.ts` now extends only flagged providers, provider sync unions the price snapshot only for Mistral and writes the **final merged list** to every provider account after the merge (the initial ordering wrote the 25 fetched ids first, leaving 25 in DB despite a 66-count response), and Rust discovery extends Mistral's `filter_sync_models` output from `model_prices` before `WRITE_MODELS`. Codex/OpenCode Go/Zen remain account-scoped only. Live after sync: both Mistral accounts held **66** ids including `deepseek-v4-1-flash-1017` and 9 GLM/zai ids; `/providers/mistral/models` lists all 66; `/v1/models` shows DeepSeek + 4 GLM (5 other GLM plus first-party ids remain hidden by the operator's old `disabled_models` switches, left untouched). `bun run verify`, `cargo test --workspace`, clippy, `check:crates`, `check:budget` all pass.

**Shared console/chat login and route skeletons (2026-12-19).** Set `AUTH_COOKIE_DOMAIN=.wincs.dev` in the deployment `.env` (compose passes it to `api`) so the `wp_refresh` HTTP-only cookie (`Path=/api/auth`) is sent by both `waypoint.wincs.dev` and `chat.wincs.dev`; recreated `api`/`console`/`chat`. Live Playwright proof with an injected valid `.wincs.dev` refresh cookie and empty localStorage in both origins: console loaded at `/` and chat loaded at `/` with `chat_has_login=False` (no second sign-in). Replaced the bare `Loading...` route placeholder in `apps/web/src/boot.tsx` with `AuthLoadingSkeleton` (login/setup card skeleton) and `AppLoadingSkeleton` (sidebar/header/content blocks); `RequireAuth` and `RequireConsole` now render `RouteLoading` instead of null while checking. Live Playwright with `/api/auth/refresh` held open: skeleton count 25, old `Loading...` absent. Added `apps/web/tests/loading-skeleton.test.ts`; `bun run verify` 521 pass / 0 fail, checks 0 fail. Skipped: none for this UI pass.

**OpenCode Go/Zen client identity spoofing (2026-12-18).** Inference requests now identify as the OpenCode desktop client instead of Waypoint's SDK signature:
- `User-Agent: opencode/latest/2.6.4/desktop`
- `x-opencode-client: desktop`
- `x-opencode-session: ses_<26 base62 chars>`, derived deterministically from the stable conversation prefix (`scope\0system\0opening`) in both TS (`packages/adapters/src/opencode-session.ts`) and Rust (`crates/wp-adapters/src/session/opencode.rs`); both implementations assert the same fixture id `ses_NbuNHXv0kdU16aG3aPKTvkdMa0`, replacing the old `wp-<hex>` id.
- Updated the `opencode` client profile to `opencode/latest/2.6.4/desktop`; provider-own headers still win merge precedence. Tests updated (`opencode-headers.test.ts`, client-profile, Rust session/providers tests) and `bun run verify` 516 pass / 0 fail, Rust workspace tests + clippy clean, checks 0 fail. Live rebuilt API: `opencode_go` model test on `deepseek-v4.1-flash` returned 200 (1172 ms); `opencode_zen` reached provider entitlement (free-limit 429 on `big-pickle`) rather than auth/client rejection. Skipped: paid Zen completion; confirmed identity headers accepted via unit assertions and live Go request.

**Source-correct OpenCode wire spoof from anomalyco/opencode (2026-12-19).** Cloned upstream and read `packages/core/src/session/model-request.ts`, `plugin/provider/opencode.ts`, `app.ts`, and `schema/identifier.ts`. Added every missing official header: `x-opencode-session-id`, `x-session-affinity`, `X-Session-Id`, `x-opencode-project: global`, plus existing `x-opencode-session`, `x-opencode-client: desktop`, `User-Agent` and `Accept: */*`; session ids now match `ses_` + 12 lowercase hex + 14 base62 (fixture `ses_4fc33037e467RcjEJ1hYLlXqKU` across TS/Rust). Free Zen models now send the official client's anonymous `Authorization: Bearer public` only when the account has no credential, while OAuth accounts use their access token and API-key accounts keep their key. `x-opencode-org-id` is sent when the account has an org/workspace id (source `usage-limits.ts`/`voice.ts`); the official device flow is now wired for `opencode_zen`/`opencode_go` (client_id `opencode-cli`, JSON bodies, `/console/auth/device/{code,token}`, `org_id` saved onto the account). Add-account UI makes OAuth the Zen default (API key hidden behind an explicit "Use an API key instead" fallback) while OpenCode Go keeps both OAuth and API key visible; editing an existing account still shows the key field. OpenAI SDK's `x-stainless-*` fingerprint headers are stripped for OpenCode providers. Echo-server check against the TS adapter confirms exact sent headers (`authorization: Bearer public`, no `x-stainless-*`, all session/affinity/project/client/UA headers). Rust tests mirror the same wire headers and free-key selection. Live rebuilt API: `opencode_go` paid model still 200; service-key `opencode_zen` free model (`deepseek-v4.1-flash-free` and `big-pickle`) still returns provider `429 FreeUsageLimitError` even with source-identical headers/public key — the service-account/public anonymous tier is rate-limited server-side; the official client's working free path is its signed-in OpenCode account (OAuth device flow), now offered to users in Add Account → OpenCode Zen/Go. `POST /oauth/opencode_zen/account/start` live returned device code + verification URI and `/oauth/account-flows` lists `opencode_zen`/`opencode_go`. `bun run verify` 517 pass / 0 fail, cargo workspace pass, clippy clean, checks 0 fail.

**About dialog credits refreshed and model cards extended (2026-12-19).** Updated Special Thanks notes to match current usage: models.dev = \Model pricing, metadata, and logos\; Lobe Icons = \Provider and model icons\; shadcn/ui = \Console and chat UI components\; OmniRoute = \Provider, OAuth, and quota reference\. Added \DeepSeek V4.1 Flash 1214\ and \Muse Ember 1.1\ to \MODEL_GROUPS\; \bout.test.ts\ covers both. \un run verify\ 521 pass / 0 fail, \check:budget\ pass, console image rebuilt and healthy.

**Mobile console full-screen navigation search (2026-12-19).** On mobile the shared Sidebar sheet now fills the viewport (w-full! max-w-none!) and shows its close button instead of hiding it; headers pad for the close control. The console sidebar has a Search console row opening ConsoleSearchDialog (console-search.tsx): searches all permission-filtered console pages plus hidden Account/Personalization/API Keys routes, the provider catalogue (/providers) to /providers/<url-name>, and instance settings rows/tabs to /settings?tab=<group>. Live Playwright at 390x844 confirmed sheet box 390x844, close visible, search dialog opened, mistral result navigated to /providers/mistral, and Web search timeout navigated to /settings?tab=Web%20search. Added pps/web/tests/console-mobile-search.test.ts; verify/checks pass.

**Mobile console header cards and real cross-shell cookie fix (2026-12-19).** Console/chat mobile sidebar headers now hide the sheet X and show icon-only Search immediately left of a `PanelLeftCloseIcon` Collapse button aligned with Waypoint; mobile console nav pages render as 3-column card tiles matching the chat plus-menu tiles (icon above label, active border). Search dialog (`ui/command.tsx`) is full-screen top-to-bottom below `md` (`max-md:inset-0 h-dvh max-w-none`), list fills remaining height. Root-caused cross-shell login: `domainAttribute()` returned `; Domain=...`, and the `; ` join produced `Path=/api/auth; ; Domain=wincs.dev`, which browsers rejected/ignored; returning bare `Domain=wincs.dev` fixes `Set-Cookie`. Live Playwright: `/api/auth/refresh` sets clean cookie domain `.wincs.dev` path `/api/auth`, console `/` then chat `/` both load signed in with no localStorage; mobile sheet 390x844, search left of collapse, Waypoint/collapse both y=32, 2 card grids, Providers card present, search dialog box 0,0,390x844, Mistral result found. Password field clip wrapper gets `-m-1 p-1` so the 3px focus ring is not clipped (live clip padding 4px left/bottom). `bun run verify`, `check:budget`, `check:crates` pass.

**Search palette stays a popup on mobile (2026-12-19 correction).** `CommandDialog` no longer goes edge-to-edge below `md`; it is a top-anchored rounded popup with 1rem margins and `calc(100dvh - 2rem)` max height. Live Playwright at 390x844: dialog box `x=16 y=16 w=358 h=812`, 14px radius, Mistral provider search works. `bun run verify` and `check:budget` pass; console/chat rebuilt healthy.

**Compact Configured/Personal provider rows on mobile (2026-12-19).** Extracted `ProviderCompactRow`/`PinButton` in `pages/Providers.tsx` and reused the A–Z catalogue row for the Configured, Personal and Pinned sections below `md`; desktop keeps the card grid. Live Playwright at 390x844: Configured and Personal each show 5 compact rows at 53px height with 0 visible card links; at 1280px each shows 5 card links with 0 compact rows. Added `apps/web/tests/provider-mobile-cards.test.ts`; `bun run verify` and `check:budget` pass; console rebuilt healthy.

**Mobile sidebar polish, compact menu, saved prompts removed, merged composer attach/context (2026-12-19).** Mobile console/chat sidebar selection now closes the sheet (`NavMain` card links and `NavSecondary` buttons/links call `setOpenMobile(false)`); header search/collapse targets are 40px on mobile, cards have `min-h-20` and active states, content has `overscroll-contain`, and header/footer respect safe-area insets. Providers page: fixed the Configured JSX comment leak (`{/* */}`), gave each `ProviderCard` one root wrapper so `divide-y` no longer draws a bottom border after the last row (live: last child border-bottom 0px). Removed saved prompts end-to-end from code: QuickChat section/hooks, `useConversations` SavedPrompt hooks/type, TS `/conversations/prompts/*` routes, Prisma model/relation, Rust prompt routes/model, and table coverage rows (`saved_prompts` DDL left in the historical migration for checksum safety). Merged the composer plus button and context ring into `ComposerMenu`: ring-wrapped plus trigger, one mobile drawer / desktop popover titled "Attach & context" carrying Gallery/Camera/File tiles plus the context breakdown and conversation token stats. Live mobile Playwright: sidebar closes after Models selection, 40x40 header targets, no leaked comment; chat trigger aria `Attach files or view context usage (...)`, 2 ring circles, drawer contains Gallery/Camera/File + System Prompt/Messages/Total input/Output/Cache hit and no saved prompts. Added `composer-menu.test.ts`, updated sidebar/provider tests; `bun run verify`, `check:budget`, `check:crates`, `cargo test --workspace`, clippy all pass; api/console/chat rebuilt healthy.

**Add-account auth method selector and OAuth action (2026-12-19).** Root cause of the missing OAuth button: `/api/oauth/` proxies to the `oauth` container (`waypoint-api` image), which had not been rebuilt after the OpenCode flows landed, so the browser saw only Mistral in `account-flows`. Rebuilt/recreated `api`, `worker`, `oauth`, `console`, `chat`. Replaced the `Use an API key instead` toggle with an Authentication Select (`OAuth` / `API Key`) for flow-capable `api_key` providers (Zen, Go, Mistral); OAuth shows the primary `Sign in with <provider> account` action and hides API Key/Add, API Key shows the key field and footer Add Account and hides sign-in. Live Playwright at 390x844 on Add OpenCode Zen Account: select reads OAuth, sign-in button visible, fallback link absent, no API Key input; switching to API Key shows key field and Add button and hides sign-in; switching back and clicking sign-in opens the device-code panel. Updated `provider-credential-options.test.ts`; `bun run verify`, `check:budget`, `check:crates` pass; console/chat rebuilt healthy.

**Search palette alignment/type and DB-free CI tests (2026-12-19).** Console search provider IDs now use `CommandShortcut` (which hides the trailing check slot) with `max-w-[45%] truncate tracking-normal`, so every provider id ends at the same right edge; settings metadata uses `text-sm tracking-normal`, matching the row label's font/size/letter spacing, normalizing the type. Live Playwright: 10 provider shortcuts right edges all 358px; OIDC metadata cache label and shortcut both `"Inter Variable", sans-serif` 14px normal spacing. CI failed because 15 pure unit-test files transitively imported `services/prisma.ts`, which eagerly constructed PrismaClient and threw without `DATABASE_URL`; `prisma.ts` now lazily creates the client on first property access, so `DATABASE_URL="" bun test apps/api/tests apps/web/tests` passes 526/0 and CI runs without a database. `bun run verify`, `check:budget`, `check:crates` pass; api/worker/oauth rebuilt healthy and live `GET /providers` 200.

**OAuth redirect, OAuth-only fields, mobile dialog/search polish (2026-12-19, uncommitted).** OpenCode device responses use root-relative `/console/device`, so the browser opened the gateway origin and `/console/*` redirected to the dashboard. `absoluteVerificationUri` resolves relative URIs against the provider endpoint origin; live start returns `https://opencode.ai/console/device?user_code=...&client_id=opencode-cli` and clicking Open opens that URL. In OAuth mode the OpenCode Console cookie and Workspace id fields are hidden; Priority and Client identity share one two-column row. Console search popup now has a visible close button (`showCloseButton`, input wrapper padded) for mobile. Console `SidebarInset` uses `h-dvh` on mobile (`md:h-[calc(100dvh-1rem)]`) removing the bottom gap; live Audit layout inset spans 0-844 in an 844px viewport. `bun run verify`, `check:budget`, `check:crates` pass; api/worker/oauth/console/chat rebuilt healthy.

**OAuth sign-in now creates a visible account (2026-12-19, uncommitted).** Root cause: `saveAccount()` looked up `provider + createdByUserId` and updated that row, so completing OAuth for OpenCode Zen/Go overwrote the existing `wcsp2004` account and the Account list still showed one row (DB confirmed no new row after four polls). It now always inserts a fresh account (matching the Rust port); renewals remain on `/oauth/:provider/account/renew` keyed by `accountId`. api/worker/oauth rebuilt healthy; lint/budget/provider-oauth tests pass.

**OpenCode free-model spoof (2026-12-19, uncommitted).** Comparing captured official traffic showed OpenCode's free endpoint gates on payload plus session timestamp: no-tool requests need a system prompt containing OpenCode's title-prompt signature; tool requests need the built-in `<env>` instruction block and a tool named `read`; streaming is mandatory; and the `ses_<12hex><14base62>` time prefix must encode a recent timestamp (hash-only session ids were rejected). Added `packages/adapters/src/opencode-free-signature.ts` (signature constants, marker tool, prompt/tool selectors), adapter support for prepended system signatures/extra tools and stream-buffered `chat()` for non-stream callers, timestamp-encoded session ids stable per UTC day, and wired both OpenCode provider specs. Live `/v1/chat/completions` with `deepseek-v4.1-flash-free`: streaming 200 + "4", non-streaming 200 + "4" (`opencode_zen`, 792ms), tools 200. Rust port not yet mirrored; changes uncommitted. `bun run verify`, `check:budget`, `check:crates` pass.

**Context wheel as border and Errors page (2026-12-19, uncommitted).** Chat composer `ComposerMenu` trigger is now borderless (`variant="ghost" border-0`) with the context progress ring moved to r=13 so the wheel itself is the control's border instead of a ring inside the outline. Added console **Errors** page (`/errors`, nav under Gateway, lazy route, title/search): `/tokens/outcomes?range=...` aggregates requests by effective HTTP status (fallback 200/429/500; `client_abort`/499 cancelled), returns zero-filled time series and folded status rows, and the page renders a stacked outcome bar chart (Succeeded/Failed/Rejected/Cancelled) plus counts, share percentages and a status table; `usage.viewAll` scopes all users, otherwise own requests. Live API returned total 81 with 31 daily buckets; live Playwright at 390x844 loaded `/errors`, 9 chart bars, Succeeded legend and Share column. Added `apps/api/tests/request-outcomes.test.ts`; lint/tests/budget/crates pass.

**Audit page redesigned to match Requests (2026-12-19, uncommitted).** `apps/web/src/pages/Audit.tsx` now uses the request log layout: header target filter hidden on mobile and repeated under the section header, in-page search ("Filter this page"), one-line rows with action tone, actor/target/via/coarse subline, timestamp and action badge, click-to-open ResponsiveDialog with metadata and field diff, cursor Previous/Next paging at 25 per page, and matching loading/error/empty states. Coarse gap label and redacted-value rendering unchanged. Added `apps/web/tests/audit-page.test.ts`; live at 1280x800 `/audit` rendered 25 rows, opened the detail dialog with Client IP, and showed "Nothing matches that filter" for a non-matching query.

**Audit page redo, compact table and descriptions (2026-12-19, uncommitted).** Redesigned `apps/web/src/pages/Audit.tsx` to the reference: title + description only (removed `N recorded` meta), toolbar with search icon input, View submenu filters (Type, Action, Source, Changed by with counts and Clear filters), date range selector (All time / 24h / 7d / 30d / 90d), refresh and CSV download buttons; compact Time / Action / Resource table with human-capitalised labels from `apps/web/src/lib/audit-labels.ts` and a full-width "Show more" cursor button; detail drawer now mirrors the reference layout (action dot + close, resource/timestamp, bordered Changes table with None/On/Off/JSON values and redacted text preserved, Details meta with avatar actor, source, resource type/ID, event ID copy buttons, client IP). Added `apps/api/src/services/audit-description.ts` so new coarse entries store descriptive target types/actions/labels instead of raw `POST /path`, legacy stored labels upgrade on read, and audit list/facets/export support `q`, `actorEmail`, `via`, `range` plus `/audit/export` CSV. Verified live on mobile 390x844: toolbar fits with 0 horizontal overflow, search, View Type filter, date selector, refresh, CSV download, Show more 50→100, drawer and coarse note all work; created/deleted a conversation produced stored `New conversation` / `Conversation` audit rows. `verify`, budget and crates gates pass.

**Audit card spacing and mobile search (2026-12-19, uncommitted).** Audit rows now use the Requests card shape (`divide-y ... rounded-xl border bg-card`, flex rows `gap-3 px-3 py-2.5`, tone bar, title/subline, trailing action badge) so time/resource no longer collide on mobile. Mobile search shows placeholder "Search" in a 92px collapsed field and expands to full row width on focus/text, hiding the other toolbar controls until cleared or blurred; desktop keeps the full "Search audit log" field. Live 390px proof: 0 overflow, 92px → 358px expansion, controls hide/return, row title/badge bounds do not overlap; desktop 1280px search width 681px.

**Audit export/legacy fixes and console header sweep (2026-12-19, uncommitted).** `/audit/export` now streams all filtered rows in 1,000-row cursor batches with no 10,000-row cap; legacy coarse rows are normalized on startup/read (target type, id, label and action) and backfilled in the database so action/target filters and facets match the shown labels. Audit search takes leftover toolbar width on mobile/desktop (`flex-1 min-w-[5.25rem]`, wraps controls on very narrow screens) and still expands to full row width on focus. Swept console pages: removed page-level duplicate headers/ledes on Errors, Requests, Audit, Webhooks and Models; removed filler section descriptions on Account and Users; replaced duplicate tab headers/descriptions and the encryption chip on Personalization with compact toolbars. Live proof: database legacy labels 0 left; export returned 732 lines for 731 rows; `/audit?action=test` returned normalized rows; console sweep checked 14 routes with 0 horizontal overflow and no page errors; Errors has 9 chart bars and no lede; Personalization keeps only the "Style and tone" section heading. Added `apps/web/tests/console-headers.test.ts`; verify, budget and crates gates pass.

**Standard search toolbar and loading skeletons (2026-12-19, uncommitted).** Extracted the Audit toolbar into `apps/web/src/components/search-toolbar.tsx` (icon search, leftover-width flex, mobile "Search" placeholder that expands on focus/text and hides sibling controls) and `date-range-menu.tsx`; Providers, Models, Requests, Audit and Archive now use it. Providers filters moved into a View dropdown; Requests range is the standard date menu; Models moved its provider select, count and Options menu into the toolbar. Added `loading-skeletons.tsx` (`ListSkeleton`, `StackedCardsSkeleton`, `CardGridSkeleton`, `FormCardsSkeleton`, `DetailedCardsSkeleton`, `ChartSkeleton`) and replaced one-off skeleton strips across Audit, Requests, Errors, Providers, ProviderDetail, Users, Webhooks, MCP, Quota, Settings, GatewayKeys, Models, Archive, Personalization, aliases, tenants, budgets, legal, routing, MCP tools, recent requests, usage cards/charts and request pulse. Live 390px proof: Providers/Models/Requests/Audit searches expand to full width, 0 overflow on all 14 console routes plus chat Archive; Audit skeleton rendered 1 bordered card with 32 placeholders under delayed API; tests include `search-toolbar-skeletons.test.ts`; verify, budget and crates pass.

**UI polish batch (2026-12-19, uncommitted).** Chat composer `+` control moved left of Tools (context wheel border preserved); mobile profile popup now a compact bottom Drawer via `nav-user.tsx`. ProviderDetail model cards compacted (`size="sm"` API/Chat switches, smaller copy/test buttons), scroll padding symmetric (removed `pr-3`), viewport capped to `useFillHeight({ fill: 0.12, min: 104 })` (~104px mobile), enabled models sorted first there and in Models catalogue. Quota usage cards put Input/Output/Cache read(/Cache write) in one compact wrapping row. Requests removed unpriced-price note and page/Previous/Next controls; cursor `Show more` uses `useInfiniteQuery` with `nextRequestPageParam` supporting both cursor and legacy page API shapes (live 25→50→62 rows). Webhooks redone: Dashboard-style StatStrip cards without hint text, Overview/Endpoints sections, responsive `ResponsiveDialog` add/edit drawer. Users split Members/Roles/Tenants into animated tabs (reduced-motion safe). Live mobile proof: provider viewport 104px, profile drawer 383px bottom sheet 0 overflow, webhook dialog 512x675 desktop 0 overflow, chat plus left of Tools (x19 vs x59), Requests Show more reaches 62/62; all pages 0 page errors.

**Security fix: removed host environment leak from OpenCode free signature (2026-12-19, uncommitted).** `packages/adapters/src/opencode-free-signature.ts` previously hardcoded the developer's host environment block (`D:\Dev\Projects\waypoint`, `Platform: win32`) in the system prompt for OpenCode free tool requests. That was a privacy leak and made models target a Windows path, which the in-container filesystem MCP server correctly denied ("Access denied - Windows-style path received on a POSIX host") and then wrote only inside the container's `/app/packages`. Replaced with neutral container environment (`/app/packages`, `Platform: linux`), added a regression assertion in `opencode-headers.test.ts`, removed the stray in-container `snake.html`, rebuilt API/worker/oauth, and verified a live free-model tools request still returns 200.

**Users/Chat/Quota polish (2026-12-19, uncommitted).** Users: compact single-line member rows (46.8px mobile), role edit/delete moved beside title on the right, member/role/tenant count texts removed, active-tab add button (Add user / New role / New tenant) portaled to `PageHeaderActions`, and the 3-tab selector supports pointer dragging across Members/Roles/Tenants (live drag selected Tenants). Quota provider usage metrics spread evenly across full card width (`grid auto-cols-fr grid-flow-col`, 106px columns on 390px). Removed count texts: Requests `in range`, Dashboard `in range`, Webhooks `configured`, Personalization saved/entries. Chat drawer title is `Attach & Context` and the usage card now sits under a `Session Context` heading; mobile chat sidebar shows always-visible 40px pin/menu controls, 40px header SidebarTrigger, and closes the sheet on item selection/navigation. Live checks: Users header buttons, role alignment, tab drag, Quota columns, chat drawer title/heading, sidebar controls 40px/visible, 0 page errors.

**Mobile polish revert/fixes (2026-12-19, uncommitted).** Reverted `chat-history.tsx` mobile list restyle back to the original compact hover-reveal rows (removed always-visible 40px pin/menu and mobile row padding/height overrides; kept sidebar close-on-select and 40px header trigger). Mobile profile drawer theme selector is now a pill (`rounded-full bg-background/80 p-1`, 28px round buttons) matching the background. Dashboard/Errors mobile `RangeSelector` gets a `fullWidth` mode so Hours/Days/Months/Total span evenly across the row (358px, four 88px tabs on 390px) instead of sitting left. Live checks: theme radius/bg applied, tab widths equal, 0 overflow; console/chat rebuilt.

**Request metadata, settings/legal, members, misc UI batch (2026-12-19, uncommitted).** Added `request_headers`/`response_headers` JSONB and `client_location` columns (+ migration `0004_request_metadata.sql`), app middleware capturing sanitized request headers (auth/cookies/API keys redacted) and post-handler response headers with a resolved promise awaited by the request-log writer, location derived from Cloudflare/Vercel/generic edge headers, analytics list fields, and Request drawer header/location sections; removed `Not recorded` copy and duplicate drawer title/status block. Live proof: sent a free-model request with `X-Test-Header`, CF location headers and bearer auth; DB showed request_headers with `authorization: [redacted]`, response_headers `application/json`, client_location `Testville, CA, US`; Requests drawer rendered location/headers without duplicates. Settings/Legal optimized for mobile with compact rows, scrollable tabs, shorter copy and project font (live `Inter Variable`, 0 overflow). Users: member limit text moved into a tabbed Spend/Requests limits dialog with icons, role descriptions wrap, seed migrates `Chat only` → `Chat` (DB label now Chat). Misc: InteractiveHtml expanded dialog is full-screen; chat model picker avoids ScrollArea on mobile/desktop when no overflow (live 0 scroll-area roots); mobile theme selector is a full-width 3-column 40px segmented control; webhook dialog copy shortened. Live checks passed with 0 page errors.

**Settings tab UX and concise routing copy (2026-12-19, uncommitted).** Settings tabs reduced to 32px height, now wrap across available width with a collapse/expand chevron: collapsed state shows only the row containing the active tab (live 148px 4-row strip collapsed to 40px row; Budgets row shows Webhooks/Legal/Budgets). Added an `All` tab showing every settings group with a `SectionHeader` per group (Routing, Accounts, Audit, Gateway, Human check, Pricing, Sessions, SSO, Web search, Webhooks, Legal, Budgets); each individual tab also has its group section header. Shortened routing strategy descriptions (default round robin now "Rotate across every capable account, ignoring priority.") and routing-card subtitles. Verified live 0 overflow, concise copy present, no long strategy explanation.

**Settings tab grid/height and toolbar control heights (2026-12-19, uncommitted).** Settings tab selector now uses an auto-fill equal-width grid (`repeat(auto-fill,minmax(5.5rem,1fr))`, 32px triggers, 98px equal columns at 390px) with collapse button matching the 40px tablist row height; collapse shows the active row only. Settings: All tab + per-group section headers, 32px tabs, concise routing text. Models Options trigger changed from 28px (`size=sm`) to 32px to match search/provider select; verified across Providers/Requests/Audit/Dashboard/Errors all search/filter controls are 32px (range tablist 32px) with 0 overflow. Added FEATURES evidence; verify/budget/crates pass.

**Per-page skeletons and header refresh buttons (2026-12-19, uncommitted).** Added `components/page-skeletons.tsx` with distinct skeletons per console page (Requests rows with status/right metrics, Audit compact rows, Models model rows with switches, Users member/role rows, Webhooks stats+endpoints, MCP cards, Quota gauge cards, Settings tabs+form rows, ProviderDetail accounts, Errors chart+status table, Gateway key cards, provider cards, usage rank lists, recent request rows, Archive rows, Personalization variants) and wired pages/components to them. Added `components/app-loading-skeleton.tsx`: console route-aware skeleton map by URL + distinct chat shell skeleton; boot RouteLoading now chooses auth/console/chat skeletons. Dashboard and Errors header slots now include a 32px spinning refresh icon button to the left of the notifications bell (mobile + desktop). Verified live: refresh button at x left of bell on `/` and `/errors`, 0 overflow, delayed `/audit` lazy chunk rendered console shell + route-specific audit skeleton (no chart). Tests updated for distinct page skeletons and loading shell.

**Profile drawer theme/action cards (2026-12-19, uncommitted).** Mobile profile action grid now uses `auto-cols-fr grid-flow-col` so 2 buttons split the full row equally (175px each, right edge matches profile card at 374px) and 3 still split thirds. Theme selector now uses the same compact `Tabs` component as Dashboard range selector (32px high, equal 108.7px segments) instead of custom 40px pill buttons. Verified live 0 overflow; console/chat rebuilt; verify/budget/crates pass.

**Mobile profile theme Select and red logout (2026-12-19, uncommitted).** Mobile profile drawer theme control now uses the standard Select (`System / Light / Dark`, verified switching sets html class and label). Logout button restyled with solid destructive red background, white text, centered icon and 44px height; desktop menu logout gets a subtle red destructive background. Theme/action card grids unchanged. Verified live 0 overflow; console/chat rebuilt.

**Toolbar dropdown theme and strong red logout (2026-12-19, uncommitted).** Extracted `ToolbarRadioMenu` (outline trigger + icon + label + radio menu) shared by Dashboard/Requests date dropdowns and mobile profile Theme: trigger is 32px outline button showing current theme, opening radio options System/Light/Dark (same visual/interaction as Requests date selector). Logout uses explicit solid `bg-red-600` with white text (hover red-700), avoiding dark-theme light destructive tint; desktop menu logout also solid red. Live mobile verified theme trigger 32px, radio options, switch updates html class; 0 overflow; console/chat rebuilt.

**Dashboard custom request graph, audit panel and desktop 2-column data grid (2026-12-19, uncommitted).** Reworked `RequestPulse` from Recharts into a custom 50-bar rail chart matching the reference: 80px muted tracks with foreground fills rising from the bottom and hover tooltips (token/cost normalized max). Dashboard now fetches the latest 6 audit entries (when caller has `settings.manage`) and shows a desktop-only Audit log section with detail link and compact rows. All sections after Overview are in a 2-column desktop grid (Usage over time | Models, Users | Request log, Audit log) collapsing to one column on mobile. Live verified: 50 bars at 80px, desktop sections at x=312/792 equal 456px width, Audit 6 rows desktop visible / mobile hidden, Users and Request log side-by-side, 0 overflow. Dashboard loading skeleton updated to the same grid.

**Dashboard one combined usage chart, header text removed (2026-12-19, uncommitted).** `UsageOverTime` now renders a single `ComposedChart` with token bars (left axis) and cost line (right axis), compact Tokens/Cost legend; removed the metric switch and card title/description. Removed the Dashboard `Usage over time` section header. Live dashboard check: no "Usage over time"/"Input + output tokens" text, 1 composed chart with bars + 1 line, legend present, no metric toggle, 0 overflow.

**Usage chart description, legend spacing, and series filter (2026-12-19, uncommitted).** Restored elegant subtitle `Input + output tokens per {unit}` beside a compact All/Tokens/Cost segmented filter. Legend shows only active series with 16px (`mb-4`) spacing above the chart. Filter switches chart series/axes live (All: bars+line; Tokens: bars only; Cost: line only). Live verified description, 16px legend margin, series counts, 0 overflow; console rebuilt.

**Request graph UI-only tooltip with provider logo (2026-12-19, uncommitted).** `RequestPulse` bars no longer set native `title` (only `aria-label`), so only the custom hover card appears. Tooltip redesigned with provider logo in a bordered tile, model name + provider line, then time · tokens · cost; single tooltip positioned clamped over the chart and hovered bar highlighted. Live verified: 50 bars with `title=None`, hover card contains provider logo image + model/provider/values, 0 overflow.

**Restore Usage over time heading and tighten graph card (2026-12-19, uncommitted).** Restored Dashboard `SectionHeader title="Usage over time"` above the combined chart while keeping the `Input + output tokens per {unit}` subtitle and All/Tokens/Cost filter. Tightened chart card vertical spacing: Card default py-4 removed (`py-0`), CardContent `pt-3 pb-2` (was pt-3 pb-4 + card py-4), trimming both above/below card. Live verified heading + description present, card padding 0/0 with content 12px/8px, 0 overflow; console rebuilt.

**Graph card horizontal spacing removed (2026-12-19, uncommitted).** Usage chart CardContent horizontal padding set to 0 so chart spans full card width (header/legend keep 12px text inset); live CardContent padding 0/0, chart left/right gap 0, 0 overflow; console rebuilt.

**Request tooltip bare provider logo (2026-12-19, uncommitted).** Removed bordered/background wrapper tile around the provider logo in the request graph tooltip; logo renders directly at 20px beside model/provider text. Live verified logo parent is plain flex row; console rebuilt.

**Two-decimal graph costs and container-driven dashboard columns (2026-12-19, uncommitted).** RequestPulse tooltip/aria cost and UsageOverTime cost axis/tooltip now use `toFixed(2)` (live pulse tooltip `$0.00`). Dashboard after-Overview grid switched from viewport `lg:grid-cols-2` to container query `@4xl/main:grid-cols-2`, so it drops to one column when content width shrinks (live 1280: 456px+456px; 1000: 672px single column); dashboard loading skeleton matches.

**Logout color desktop vs mobile (2026-12-19, uncommitted).** Desktop profile dropdown Log out restored to original neutral menu item; only mobile drawer logout keeps solid red background. Live verified desktop background transparent/neutral, mobile red.

**Customizable dashboard widgets (2026-12-19, uncommitted).** Widgets after the fixed Overview (Usage over time, Models, Users, Request log, Audit log) are wrapped by `DashboardWidget`: drag handle (GripVertical) reorders via HTML5 drag-and-drop with drag/drop visual feedback, and a half/full width toggle switches span (`@4xl/main:col-span-2`). Order and spans persist under `waypoint.dashboard.widgets.v1`, normalized against hidden/unknown/missing entries, with a Reset layout button shown only when the layout is customized. Live verified on 1440px: dragging Models onto Usage over time persisted `["models","usage",...]`; full width expanded widget 536px to 1096px (grid 1096px, span 2); reset restored default half/half order and removed the button; 0 overflow.

**Elegant request detail drawer (2026-12-19, uncommitted).** `RequestDetailPanel` rebuilt with a summary card (timestamp, Copy/Download JSON, duration/tokens/cost), soft-tile metadata grid, grouped Timing/Model/Tokens/Cost panels, and monospace divided header blocks with max-height scrolling. Live verified on Requests: dialog opens with 8 sections and no table, all key panels present, 0 horizontal overflow at 1440px and 390px drawer.

**Errors page status cards with real HTTP codes (2026-12-19, uncommitted).** `getOutcomeStats` now returns one row per effective status code (`code` numeric, real label, count, share, category) instead of folding into generic succeeded/cancelled rows; common 2xx/3xx/4xx/5xx labels plus `HTTP <code>` fallback. Errors page replaced the table with responsive status cards (no table), vertical request-style tone bars in cards and chart legend/tooltip, singular/plural request counts. Live verified: cards for 200 OK, 400 Bad request, 429 Rate limited, 502 Bad gateway; no table; bars 2px wide vertical; singular `1 request` correct; 0 mobile overflow.

**Chat skeletons refresh (2026-12-19, uncommitted).** New `chat-skeletons.tsx`: `ChatHistorySkeleton` mirrors Projects/Recents headers and two-line conversation rows; `ChatPageSkeleton` mirrors centered empty state and composer; `ChatShellSkeleton` mirrors inset chat shell (288px sidebar, brand/search header, console link row, user footer, 48px header, main card). Wired into ChatHistory loading, QuickChat picker loading, and RouteLoading chat shell. Live verified with delayed API: sidebar and page skeletons render together (`historyRows=10`, `pageSkeletons=48`, aside 288px), shell skeleton renders with 288px aside during delayed chunk load, then Quick Chat / Projects / Recents load; 0 overflow desktop and 390px.

**Dashboard audit widget on mobile and compact widget lists (2026-12-19, uncommitted).** Removed `hidden lg:block` from the Audit log widget so it renders at every width (mobile 390px verified visible, 1 drag handle, 0 overflow). Request log and Audit log now show the latest 5 rows with a Show more link below (`/requests`, `/audit`); removed the top-right Details buttons, `Newest 50` meta text, and the audit `no field detail` note. Users keeps top 5 with a Show more button opening the full list dialog (label unified). Live verified desktop + mobile: 5 request rows, 5 audit rows, Show more controls with correct hrefs, no Details/Newest 50/no field detail text, 0 overflow.

**Dashboard edit mode with widget visibility (2026-12-19, uncommitted).** Dashboard layout controls now appear only after choosing Customize (header button, icon-only below sm); while editing, a helper banner explains drag reorder, resize and hide, with a Done button and Reset layout visible only in edit mode when the layout is customized. Each widget gets a hide button (EyeOff); hidden widgets persist in layout `hidden` (normalized with old layouts defaulting to `[]`), disappear from the normal dashboard, and appear in edit mode as dashed compact placeholders with drag handle and Show button so they can be restored or reordered. All hidden leaves a "All widgets are hidden" note with Customize hint. Live verified desktop + mobile: no drag/resize/hide controls initially; Customize shows 5 handles/hides/resizes + banner; drag persisted order; hide Audit log persisted hidden and removed it from view after Done and after reload; edit mode showed placeholder, Show restored 5 audit rows; full-width toggle and Reset restored defaults and cleared hidden; 0 overflow at 1440px and 390px.

**Theme selector reuses Requests toolbar dropdown (2026-12-19, uncommitted).** `ToolbarRadioMenu` now accepts per-option icons (merged `triggerClassName`), and the profile Theme row in both the mobile drawer and desktop dropdown uses the same outline icon+label button and radio menu as the Requests date picker. Trigger shows the selected theme's Monitor/Sun/Moon icon and label; each menu choice carries its icon (System monitor, Light sun, Dark moon). Live verified desktop + mobile: trigger System with monitor icon, menu items with matching icons and check indicator; selecting Light/Dark switches `html` class and updates trigger to sun/moon + label; drawer stays open on mobile; 0 overflow; console and chat rebuilt. (The earlier Settings tab typography change was reverted since the clarification was about the theme selector.)

**Request drawer ScrollArea and tighter side insets (2026-12-19, uncommitted).** Requests drawer content now uses the shared shadcn `ScrollArea` as its only vertical scroller (native `overflow-y-auto` wrapper removed; nested panel ScrollArea removed). Drawer/Dialog content set to `gap-0 p-0 max-h-[85dvh]` with a bordered header; body uses `px-3 py-4 sm:px-4 sm:py-5` and ScrollArea adds `pr-3` as the scrollbar gutter instead of padding cards. Live verified mobile 390px and desktop 1280px: card left inset 12px/16px matching header, right edge offset for 10px scrollbar, inner viewport scrolls (0 -> 240), zero root/page horizontal overflow, header status/model and close button present.

**Audit drawer matches Request drawer (2026-12-19, uncommitted).** Audit detail drawer now uses the same shell and layout as Request detail: `max-h-[85dvh] gap-0 p-0 sm:max-w-xl`, bordered compact header with action tone bar + close button, body wrapper with `ScrollArea className="min-h-0 pr-3"` (`data-slot="audit-detail"`) and summary card, changes panel, details tiles (actor, resource/event IDs, client IP) preserving copy controls and all fields. Live verified mobile 390px and desktop 1280px: card left inset 12px/16px, right scroll gutter offset, inner viewport scrolls on overflow, sections Event time/Changes/Details present, close button present, 0 overflow.

**Edit user dialog with write-only password replacement (2026-12-19, uncommitted).** Added `PATCH /users/:id` (`users.manage`) accepting name, email and optional new password, validating password length 8+, email uniqueness, and never selecting/returning `passwordHash`. Password-only resets are audited as `password: [redacted]`; resetting another user's password revokes their active sessions (own password leaves current session alone). Added `useUpdateUser` and Pencil edit dialog on member rows: edits name/email and offers a blank write-only "New password" field (never shows existing password or hash; blank keeps current). Live verified: UI dialog creates no hash exposure and password field type=password empty; API password-only PATCH returns 200, old hash/password no longer matches, new password bcrypt matches, active session row revoked, short password 400, audit row contains redacted password only; users mobile row/dialog 0 overflow.

**Speed test page (2026-12-19, uncommitted).** Added console `/speed-test` page (Gateway nav, Timer icon, lazy route + `SpeedTestSkeleton` shell fallback) measuring browser-to-gateway connection only (no model/provider call). On entry it runs one warm-up ping, five timed pings, one 8 MB raw upload, and reads Cloudflare edge/location metadata. Results show Request latency (median + range), 8 MB upload duration, estimated upload speed, Cloudflare entry, Approximate IP location, with Run again and footnote copy. Backend `speedtestRoutes` (`/speedtest/meta`, `/speedtest/ping`, `/speedtest/upload`) requires dashboard auth; upload streams and discards up to 8 MiB (413 above limit), is excluded from coarse audit, and stores nothing. Live verified through waypoint.wincs.dev: meta `{edge:"MNL",location:"PH"}`; unauth ping 401; ping 200 no-store; upload 8 MiB 200 / +1 byte 413; audit row count unchanged; desktop + mobile page render all five result rows (e.g. 20.1 ms latency, 0.37 s upload, 21.8 MB/s, MNL, PH), Run again works, 0 overflow.

**Request header ScrollArea and Models count text removal (2026-12-19, uncommitted).** Request/Response header blocks in the request detail panel now use the shadcn `ScrollArea` (`viewportStyle` max 15rem, `pr-2.5` gutter) instead of a native `overflow-y-auto` block, so no browser scrollbar shows. Removed the Models toolbar `{filtered} of {total} · {disabled} disabled` count text and its `disabledCount` computation. Live verified: Request headers block shows 12 rows, ScrollArea viewport scrolls (0 -> 80), `scrollbarWidth: none`, visible shadcn vertical scrollbar with thumb, 0 horizontal overflow on desktop/mobile; Models page no longer renders the count or disabled suffix, 0 overflow. Console rebuilt.

**Audit/account/profile batch (2026-12-20, uncommitted).** Audit list rows hide "No field detail" and title entries with action+target task labels (Updated/Created/Deleted user etc) instead of emails; dashboard recent audit uses the same task title and actor name. Audit detail Changed by shows server `actorName` and server `actorAvatar` image (server generates a deterministic SVG data URI or stores a custom avatar), never actor email/ID. Added `User.username` (unique) and `User.avatar` (Prisma + `0005_user_profile.sql` + live DB alter): admin create requires username, setup collects username, login accepts email or username, Account edits name/username/email/avatar/password, account page redesigned into General/Appearance/Password/2FA/Gateway/Sessions cards; sessions show top 5 with Show more (+5) and old retention note removed; no User ID on account page. All technical `font-mono` text now uses Inter via `--font-mono` override (no Consolas). Errors status cards compact on mobile (2 columns, p-3, code text-lg, 80-90px tall). Live verified: audit rows task labels no email/no field detail; detail Changed by Win with data URI avatar and no email/id; account sections and top 5 -> 10 session reveal, no old copy/User ID, theme menu icons; errors 390px 2-col compact 0 overflow; request detail font Inter; create dialog username field; auth/me + users + audit actorName/avatar; create user duplicate username 409; account PATCH username/avatar works; helpers tests pass. Username login route still requires Cap captcha in live config; username lookup itself unit-tested.

**UI/UX polish batch 2 (2026-12-20, uncommitted).** Desktop profile Theme keeps the 3-icon segmented selector while mobile keeps the ToolbarRadioMenu dropdown (live verified desktop group=3 buttons, no dropdown trigger). Dashboard mobile Customize is an icon-only button like refresh; dashboard layout is saved to the per-user settings row and migrated from localStorage (live verified hiding Models in one browser hides it in a fresh browser, reset restores); Dashboard also refreshes analytics/requests/audit every 60s while the tab is visible. All monospace utilities and code/pre elements now use Inter Variable. Speed Test title/sidebar renamed "Speed Test", page content is full width with no inner max-width/title block, mentions "Inspired by the Speed Test in OpenCode", removes the old subtitle, and has expanded helper/API tests. ProviderDetail Models card no longer uses the tiny fill-height cap (live groq card 426px, viewport 318px). Bulk Add Accounts uses add-dialog-style drawer padding and drops both old copy lines. Models: names ending in Free strip the suffix and show a separate Free badge (list, detail, ProviderDetail); detail sheet shows capitalized Free price and icon-tile capabilities + Thinking; live verified no trailing Free names and icon capability tiles. MCP tools sheet and server dialog bodies use shadcn ScrollArea with pr-3 gutter; Type/Command row is grid-cols-[auto_minmax(0,1fr)] gap-2 (live 8px gap). Webhooks dialog/events use shadcn ScrollArea and humanized event labels ("Request refused" etc, live verified no raw request.refused and 0 inline overflow-y-auto). RoleDialog wildcard paragraph removed; Routing settings priority list card and explanatory sentence removed while strategy/retries remain. Tenants renamed Workspaces across UI/code/routes (`/workspaces` + `/tenants` alias, workspaces-card, WorkspacesSection) with new editor (all fields visible, Name label, Research & Development placeholder, rename/delete, footer create), removed old sample copy; live verified Workspaces tab/dialog fields/placeholder/no old copy. About maintainer card links to GitHub profile with GitHub profile-picture icon, email click copies without closing dialog, ScrollArea pr-3 gutter (live verified href github.com/meltartica, avatar img, copy stays, padding-right 12px). Tests added/expanded across model display, speed test, user profile, account, workspaces, errors mobile, UI polish batch; verify/check:budget/check:crates green; api/console/chat rebuilt.

**Dashboard/status/account/keys polish batch 3 (2026-12-20, uncommitted).** Usage chart right margin/axis width adjusted (right 12, cost axis 44) so cost tick right edge 834 aligns with selector right edge 833 inside card (0 overflow). Dashboard adds an Errors widget after Audit log (default order usage,models,users,requests,audit,errors; old layouts normalized) with shared OutcomeGraph and View errors link; 60s refresh includes outcomes. Status page moved to own status container (`apps/web/status.html`, `src/status.tsx`, nginx status.conf, compose `status` service port 3200, standalone Vite input, nginx -t); console `/status` shows Health and `/health` redirects to `/status`; Health adds bottom legend (No data/Outage/Degraded/Operational) and Inference API card; API `/health` probes `/v1/models` and stores inference_status (migration 0006 applied live; live health inference ok). Provider Models card gap reduced (17px), viewport max-h min(40rem,65dvh), card ~458px; per-row API/Chat switches replaced by single SurfaceMenu tri-state trigger + dropdown two switches (live verified one-surface -> half state and back). Bulk/model etc prior. Account page full width, Appearance removed, password opens AccountPasswordDialog responsive modal, role shows Admin, 0 overflow. Interactive HTML preview inner frames report height to parent shadcn ScrollArea (inline + expanded) with max-height and pr gutter; sidebar ScrollArea scrollbar z-20 with right gutter (live chat sidebar zIndex 20, thumb present, 0 overflow). GatewayKeys Create/Edit dialog rebuilt with max-h gap-0 p-0, bordered header, ScrollArea pr-3 body, fixed footer; restricted models now model-catalog dropdown multi-select with Whitelist/Blacklist policy backed by compatible `allowedModels` JSON (`all` | string[] | `{mode:"deny",models}`), enforced in protocol-auth incl aliases; removed old expiration copy/dividers; live verified dialog no horizontal overflow, policy controls/dropdown present on Access tab. Tests expanded across usage, dashboard layout/widgets, outcome graph, provider surfaces, account/password, status/page-docs, gateway keys/policy; verify/check:budget/check:crates green; api/console/chat/status rebuilt healthy.

**Status monitoring rules, public /api/status and /data analytics (2026-12-20, uncommitted).** Health sampling now defaults to every 60s, runs in background work (worker/all) even without page visits, and stores request-outcome health (`outcome_status`, migration 0007) from the previous five minutes. Classification counts real failures, partial stream failures and slow starts (>15s TTFT) as degraded/down, while excluding policy refusals (budget/balance/quota/usage limits/schedule) and client aborts. Provider plans follow the six most-used non-free models over the past week, with provider status derived from those models. Service worker map: `status-monitor.ts`. Public `GET /api/status` (no auth) returns overall/current statuses, recent request summary, incidents grouped from degraded/down samples over 7 days, 56 three-hour history buckets, and providers. Status page adds a Recent requests card. Public `GET /api/data` (no auth) aggregates the last 30 days of requests: summary (requests/tokens/cost/cost per 1M tokens/cache ratio/avg cost), top models ranking, model speed, session cost (30-min inactivity sessions), 8-week weekly retention, provider market share, and geographic breakdown (country label). New public `/data` page renders those sections in a responsive gateway dashboard with loading/error/empty states. Live verified: `/api/status` 200 with keys/56 history buckets/current services; `/api/data` 200 with 87 requests, 12 top models, 10 speed rows, 8 retention cohorts, market/geographic data; `/data` page sections render desktop/mobile 0 overflow; console `/status` shows Recent requests + legend + Inference API. Tests added for status outcome classification/incidents/provider plans, public data helpers, data page and updated status-page tests; verify/check:budget/check:crates green; api/console/chat/status rebuilt healthy.

**Sidebar Analysis group, profile badges/borders and email hover card (2026-12-20, uncommitted).** About maintainer copy-email trigger now uses shadcn HoverCard (`Click to copy email` / `Copied`, no native title tooltip) and still copies without closing the dialog (live hover verified after open delay). Console sidebar groups Requests, Errors, Speed Test, and Audit under a new Analysis section; Gateway keeps Dashboard, Providers, Models, Quota, MCP Servers, Admin keeps Users, Webhooks, Settings. Page header and sidebar rename Audit log -> Audit. Sidebar profile triggers (desktop dropdown and mobile drawer trigger), dropdown header and mobile profile card now carry the same `rounded-xl border border-border bg-card shadow-xs` border as stat cards, and show a role Badge (Admin/Viewer/Chat etc) beside the user's name; live verified desktop/mobile border 1px solid, badge Admin, 0 overflow. Tests updated in about/ui-polish/sidebar suites; verify/check:budget green; console/chat rebuilt healthy.

**Data redesign: company/model pages, grouped leaders and stacked graphs (2026-12-20, uncommitted).** Removed weekly user retention from `/api/data` and `/data`. Cross-provider requests now aggregate into one `models` array keyed by clean display identity (Free suffix stripped, human catalog names shown, company author mapped: DeepSeek, GLM, Xiaomi, Subquadratic, Meta, OpenAI, etc.). Added `model-authors.ts` and split `public-data-models.ts`/`public-data.ts` with public routes `/api/data`, `/api/data/:company`, `/api/data/:company/:model`. `/data` shows Top Models stacked daily bar graph with custom hover (date, total, per-model name/percentage/token usage) and legend links; horizontally scrollable model leaderboard; Market Share by Company stacked graph + company leaderboard; per-model Cache Ratio, Token Cost, Session Cost, Model Speed lists; geographic breakdown. Added public `/data/:company` and `/data/:company/:model` pages (stats, graphs, leaderboard, provider breakdown). Live verified APIs 200: 15 grouped models, 5 companies, human names, company/model endpoints; `/data`, company and model pages render with 2/1/1 charts, 2 horizontal scrollables, 0 overflow; hover tooltip works with percentage/name/tokens. Tests updated for model authors, public data, API credentials allowlist and data pages; verify/check:budget 0 fail.

**Custom usage graph and horizontal metric graphs (2026-12-20, uncommitted).** Replaced the Recharts bar graph on `/data` (and company/model pages) with a custom DOM stacked bar component (`components/usage-graph.tsx`). Same visual grammar (stacked daily columns, dashed grid, axis ticks, palette, legend links) with custom behavior: staggered rise-in animation, active-column spotlight with sibling columns dimmed, glowing active stack, clamped hover card with date/total/per-model rows, click to pin (Pinned badge, `aria-pressed`), Arrow/Home/End/Escape keyboard navigation and legend-hover segment highlight. Moved formatters to `lib/data-format.ts`; `/data` no longer imports Recharts. Cache Ratio, Token Cost and Session Cost lists now use full-width horizontal bars matching Model Speed, with cached/input, total/tokens and tokens/session subtexts. Live verified at 1440 and 390: `/data` has 0 Recharts wrappers, 2 custom graph groups, animation `usage-bar-rise`, sibling dim 0.3, active spotlight/glow, pinned tooltip stays, arrow-key focus moves, legend fades nonmatching segments, tooltip stays inside plot, 0 page overflow, cache/token/session bars visible on mobile; company/model pages custom graph 1, Recharts 0, overflow 0. Tests added for axis scale, custom graph source and horizontal metric bars; verify/check:budget/check:crates pass.

**Data detail polish: breadcrumb, provider rows, model logos, compact cards, pin-only popover (2026-12-20, uncommitted).** Added `components/data-breadcrumb.tsx` (42px pill, text-sm, arrow + chevrons) and `components/model-logo.tsx` (LobeHub company marks for DeepSeek, GLM/Zhipu, Xiaomi MiMo, Meta, OpenAI, Qwen, Anthropic, Google, Mistral, xAI, Moonshot, MiniMax; initials tile fallback). Company/model pages now use the breadcrumb and company/model header logo; model page Providers list uses ProviderTile + `providerLabelFor` (live `OpenCode Go` / `OpenCode Zen`, no raw ids) with requests/tokens/cost. ModelLeaderboard cards are w-48 compact with logo/rank overlay and only requests + tokens (plus company/share), share bar; metric lists include 20px model logos. UsageGraph legend removed; pin click clears hover highlight so pinned state only keeps the popover and stops column spotlight/dimming. Live verified desktop + 390px: no console errors, 0 Recharts wrappers, hover spotlight 1/sibling 0.3, pin spotlight missing/sibling 1, pinned tooltip stays after mouse leaves, mobile cards 192x103, 47 logos on /data, provider rows show OpenCode Go/Zen with 2 tiles, breadcrumb 42px/14px and 0 overflow.

**Data/Models/Provider usage-trend + readability pass (2026-12-20, uncommitted).** Added `services/usage-trend.ts` (`/tokens/trend?provider=&model=`, `usage.view`) returning 14 zero-filled UTC days; Models page and ProviderDetail show a compact `UsageTrendCard` using the custom `UsageGraph` (permission-gated by `usage.view`, provider filter on Models). Data detail pages removed generated/aggregated footers. Models and Provider card headers use `DataCardHeader` icon tiles; metric lists now use readable inset rows (`RankedRow`, `RANK_LIMIT=6`, 14px names, 16px values, xs details) with accent bars and bare model logos (no tile). Session Cost renders side-by-side `Cost / session` and `Tokens / session` panels (`grid-cols-2`) sorted lowest-first with model logos and rose/sky bars; `formatUsd` keeps micro-cost precision. Market Share graph is normalized to 100% per day (axis 0-100%, tooltip percent-only, equal 100% stack heights) and API `companyValues` includes every company; company cards copy compact leaderboard cards with model logos and rank badges. Verified live: 671 tests pass; Models `/models` and Provider `/providers/opencode-zen` render 14-column custom trend graph (0 Recharts, 0 overflow, desktop/mobile); `/data` session values readable and panels x=32/201 at 390px, cache logos bare (no tile class), market axis 0%-100% and stacks both 244px, tooltips percent-only, footers gone; company/model pages 0 overflow.

**Data page polish round 2 (2026-12-20, uncommitted).** Reworked `DataBreadcrumb`: back pill (`← Data`) stands alone and the trail wraps naturally with no horizontal clipping/scrollbar. Removed decorative icon tiles/tones from `DataCardHeader` and all section call sites (`/data`, company/model detail, usage trend). Added `DataPageShell` wrapping all public data pages (`/data`, `/data/:company`, `/data/:company/:model`) in a full-height `ScrollArea` (`h-dvh`, outer viewport scrolls; horizontal leaderboards remain nested ScrollAreas). Session Cost is now a single model leaderboard: each row shows model logo/name on the left and two side-by-side graphs on the right, `Cost / session` (rose) and `Tokens / session` (sky), same model row, sorted lowest cost first. Verified live at desktop/390: headers have 0 svg icons, session row columns at x=45/157/255 on mobile with both bars, outer ScrollArea content 4383px vs 844px viewport scrolls, breadcrumb wraps to second line with 0 overflow, company/model subpages install ScrollArea, horizontal ScrollAreas=2 on /data and 1 on company, no console errors. Model/Provider trend unchanged. Tests updated; verify/check:budget/check:crates pass.

**Data hero header and bare provider marks (2026-12-20, uncommitted).** Replaced the plain `/data` header with a rounded bordered hero card, primary blur glow, 30-36px title, pill `Last 30 days` badge and refreshed copy; removed header Refresh buttons from `/data`, company and model pages (internal retry only for Data load error). Provider rows on model pages use bare `ProviderIcon` (`IMG` transparent, no tile/box), vendor labels unchanged. Verified live desktop/390: hero 1376x131/358x119, title 36/30px, 0 header buttons, no Refresh text, 0 overflow; provider mark 20x20 IMG with transparent background and 0 radius; 0 console errors. Tests updated; verify/check:budget/check:crates pass.

**Header revert + mobile 30-day status history (2026-12-20, uncommitted).** Reverted `/data` hero card back to the plain `Gateway Data` header (no panel/glow, no refresh button, 3xl/4xl title + secondary badge + subtitle). Status page `ServiceGraph` now uses `useIsMobile()`: desktop keeps 90-day uptime bars/percent and `90 days ago`, mobile shows the latest 30 bars, 30-day uptime percentage and `30 days ago`. Live rebuilt and verified: `/data` header plain with no Refresh/header buttons and 0 overflow, `/status` at 390px renders 30 bars per card with `30 days ago` and desktop 90 bars/`90 days ago`. Tests updated; verify/check:budget/check:crates pass.

**Status cleanup, sidebar badges, account popup/Security, standard API-key dialog (2026-12-20, uncommitted).** Removed the Status page Recent requests card. Chat/Console sidebar badges moved from the brand button to the right header row between Search and the collapse menu button (left of collapse). Removed bordered profile-card wrapper from account trigger, mobile account header, desktop account popup label and loading placeholder (old borderless style; role badge retained). Account page merged Password and Two-factor authentication into one `Security` section (still separate cards inside). Refactored GatewayKeys create/edit dialog to the standard `ResponsiveDialog` layout used by MCP server dialog: `snapPoints={[0.92]}`, default close button, standard header/footer (no custom border/padding/close), grid row body with ScrollArea viewport `pe-3` + `overflowX: hidden`; no horizontal scrollbar. Live verified desktop/mobile: `/status` cards API/Inference/Database/Console/Chat/Version/Uptime (no Recent requests); `/account` headings General/Security/Gateway/Sessions; console sidebar Console badge x=280 between Search x=236 and Collapse x=341; chat sidebar Chat badge x=297 between Search x=253 and Collapse x=341; account popup profile/trigger have no border classes; API Key dialog viewport scrollWidth=clientWidth (480/358), no horizontal bar, standard p-4/gap-4 header/footer, close button present. Tests updated; verify/check:budget/check:crates pass.

**MCP dialog gutter, dialog focus rings, workspace multi-select + copy/move (2026-12-20, uncommitted).** Removed asymmetric `pr-3` on MCP server dialog body; now symmetric `-mx-1`/`px-1` gutter around its ScrollArea (live dialog left/right field gaps 16/16, viewport 424/424, name/slug/title/footer align). Dialog body scroll regions are ring-safe with `overflow-x-hidden` plus symmetric negative-margin/padding gutter (`sm:-mx-2 sm:px-2`): CreateUserDialog, EditUserDialog, WorkspaceEditor, AddAccountDialog, BulkAddAccountsDialog; live CreateUserDialog input focus ring fits inside scroll box on desktop/mobile with no horizontal scroll. Workspaces editor now targets the workspace being created/edited implicitly: no workspace selector and no assign buttons. Users are a checkbox multi-select saved on create/update; accounts are a multi-select with Move/Copy segmented action. Edit computes adds/removes for users/accounts; new workspace creates then assigns/moves/copies selected rows; copy uses new `POST /workspaces/:id/accounts/:accountId/copy` (duplicates credentials into target workspace, audit `copiedFrom`). `/users` list and `/accounts` GET include `tenantId` for membership display. Verified live: workspace dialog 0 selects, checkbox lists, Move/Copy aria-pressed state and 2-selected user state; copy route returns 404 for missing workspace (exists); tests/gates pass.

**Dashboard Errors widget cards + Show more (2026-12-20, uncommitted).** `OutcomeGraph` now renders compact status cards (HTTP code, category, label, count, share) from `outcomes.statuses` in a 2/3-column grid, removed the `Total outcomes` + count header, and renamed its footer link to `Show more` with the same /errors link. Live desktop: 4 cards (200 OK 76, 400 Bad request 4, 429 Rate limited 1, 502 Bad gateway 6), no Total outcomes/87 text, Show more only, 0 overflow; mobile 2-col 358px grid, 0 page overflow. Tests updated; verify/check:budget/check:crates pass.

**Dashboard rail errors graph, borderless mobile customize, responsive sidebar badge/border (2026-12-20, uncommitted).** Replaced the Recharts/shims Errors widget graph with a RequestPulse-style CSS rail (`h-20`, 3px gaps, muted tracks, stacked outcome fills, hover ring + clamped custom tooltip), removed the outcome totals legend, kept status cards (200/400/429/502) and `Show more`. Removed the editing-layout banner/card. Mobile Customize is now a 32px borderless icon button (desktop keeps the bordered Customize button); entering edit mode shows a bordered `Done` button with text on mobile too. Sidebar `Console`/`Chat` badges are inside the brand next to Waypoint on mobile (`md:hidden`) and right-side after Search on desktop (`md:inline-flex`). Restored bordered rounded sidebar profile triggers/loading placeholder while account popup/profile interiors stay borderless. Live desktop/mobile: Errors widget 31 rail tracks, 9 stacked fills, 4 status cards, 0 Recharts, tooltip `Dec 4 | Succeeded 11 | Failed 0...`, no Editing layout banner; mobile Customize 32px border 0, Done 76x32 border 1 text Done; mobile sidebar brand includes Console badge at x135, Search x297, hidden desktop badge, Collapse x341; profile trigger border 1px radius 14px; 0 overflow/errors. Tests/gates pass.

**Interactive modal sizing, Tasks/Role dialogs, Errors rail on page, Audit email, Models graph removal (2026-12-20, uncommitted).** Interactive HTML expanded preview is now a bounded `h-[85dvh] max-h-[85dvh] sm:max-w-5xl` rounded modal with p-0/overflow-hidden and overlay close button, not `inset-0 h-dvh w-full max-w-none` fullscreen. Scheduled task New/Edit and last-run inspect dialogs use standard `ResponsiveDialog` `snapPoints={[0.92]}`, `sm:max-w-xl`, `ScrollArea` with symmetric gutter, standard footer and explicit labels (Name/Prompt/Schedule/Model/Provider); verbose helper paragraphs removed. Role add/edit/view uses standard responsive drawer/modal with tabs (General/Permissions + count), ScrollArea body and standard footer; helper paragraphs removed. Full `/errors` page now uses the shared `OutcomeRail` CSS rail (same as dashboard Errors widget/Request log design), no Recharts/chart wrappers, no legend, compact p-3/p-4 card; status cards unchanged. Models console page no longer renders `UsageTrendCard`. Audit detail Changed by shows `actorEmail` under actor name. Live: `/errors` 0 Recharts, 31 rail tracks, 9 stacked fills, no legend, 4 cards, 0 overflow; `/models` no Usage graph; RoleDialog tabs General/Permissions count and ScrollArea 552/552; Tasks mobile drawer 390x748, 358px inputs at x16..374, ScrollArea 366/366, labels Name/Prompt/Schedule/Model/Provider, no helper text; audit detail email hi@wincs.dev; 0 console errors. Tests/gates pass.

**Interactive modal, standard Tasks/Role drawers, full Errors rail, Models graph removal, audit email (2026-12-20, uncommitted).** Interactive preview is bounded (`h-[85dvh] max-h-[85dvh] sm:max-w-5xl`, centered overlay close) instead of full-screen. Schedule task create/edit and last-run inspect dialogs now use standard `ResponsiveDialog` `snapPoints={[0.92]}`, `sm:max-w-xl`, symmetric ScrollArea, labeled Name/Prompt/Schedule/Model/Provider fields, standard footer, no helper paragraphs. Role add/edit/view uses standard responsive drawer/modal, General/Permissions tabs with count, ScrollArea body and standard footer. Full Errors page uses shared `OutcomeRail` (31 tracks, 9 stacked fills, no Recharts, no legend) with compact p-3/sm:p-4 card; Models page UsageTrendCard removed. Audit detail Changed by now shows actorEmail under name (live hi@wincs.dev). Live verified 0 console errors, 0 overflow; RoleDialog desktop dialog with tabs/scroll; Tasks mobile drawer labels + 366px scroll area; tests 673 pass.

**Symmetric drawer/dialog gutters + content-sized MCP drawer + full Errors rail (2026-12-20, uncommitted).** Replaced right-only `pr-3`/`pr-2.5` gutters with symmetric `-mx-1`/`viewportClassName="px-1"` on every console drawer/dialog ScrollArea: MCP tools sheet, Requests detail, Audit detail, Webhooks dialog/events, About, Legal, request-detail header blocks. MCP server add/edit dialog drops forced 92% snap height, sizing its phone drawer to content (495px vs 748px; 16px between last card and footer) while keeping symmetric 16/16 page margins. Remaining drawer bodies (Account password, aliases, model detail, conversation settings, Plugins) use ring-safe symmetric `sm:-mx-2 sm:px-2` gutter. Errors page now uses shared OutcomeRail (0 Recharts/legend), Models graph removed, Audit detail shows actor email. Live mobile: tools cards 16/16 inside 366px ScrollArea; MCP drawer inputs/card 16/16 and footer gap 16; Requests + Audit drawer cards 12/12 inside 374px ScrollArea; 0 overflow/errors. Tests 673 pass; gates green.

**Scrollbar offset to card edge across drawers/modals (2026-12-20, uncommitted).** Standard scroll gutters in drawers/modals changed from `-mx-1`/`px-1` to asymmetric root margins plus gutter padding (`-ms-1 -me-2.5`, `ps-1 pe-2.5`), reserving the 10px Base UI scrollbar outside the card so its left edge lands exactly on the card's right edge while content keeps matching 16/12px left padding. Applied to MCP tools sheet, Requests detail, Audit detail, Webhooks dialog, About, Legal, MCP server dialog, Tasks form/inspect, Role dialog and Request detail header blocks; Gateway Keys body viewport gutter changed `pe-3` -> `pe-2.5`; About inner horizontal padding removed. Geometry from measured live baseline (card right 374, bar left 368 at 390px) becomes card right 374, bar 374-384; Requests/Audit card right 378, bar 378-388. Tests updated (673 pass), check:budget/check:crates pass, local Vite build succeeds. Live Docker rebuild blocked: Docker Desktop API returns 500 on `_ping`/`version`, so console/chat images could not be rebuilt during this change.

**Docker engine recovered; offset scroll gutters rebuilt and live-verified (2026-12-20, uncommitted).** `docker desktop restart` restored Docker API after the 500 outage; console/chat/status images rebuilt and recreated healthy, `/api/healthz` 200 (502 cleared). Live mobile geometry confirms the reserved scrollbar sits outside the card touching it: MCP tools card [16,374] + vertical bar [374,384] gap 0; Audit detail card [12,378] + bar [378,388] gap 0; Requests outer detail same pattern with nested header ScrollArea bookkeeping aligned to its own content edge; MCP server drawer content-sized height 495 with slug input right 374. All drawers now use asymmetric root margins + `ps-1 pe-2.5` gutter; Gateway Keys body `pe-2.5`. 673 tests + budget/crates green.

**Models ScrollArea, helper copy cleanup, audit Target removal (2026-12-20, uncommitted).** Models list card now scrolls through shadcn `ScrollArea` (`-ms...` not; `min-h-0 flex-1`, viewport `pe-2.5` gutter) instead of native `overflow-y-auto`; live rows 27 / content 2099px inside 829px viewport, 0 horizontal overflow. Request headers card already uses shared `ScrollArea`: live `maxHeight 240px`, `overflowY scroll`, 12 rows content 395px inside 240px viewport with 10px vertical bar; Response headers fits at 65px. Removed Speed Test latency/media helper paragraphs. Removed redundant Audit detail `Target` block, keeping `Resource type`/Source. Removed EditUserDialog "Existing passwords..." helper and CreateUserDialog role helper ("A Chat role..." / role description). Tests + FEATURES updated; 673 tests, budget, crates green.

**Users: role selector moved into Edit user drawer; Role description textarea (2026-12-20, uncommitted).** Member rows no longer render inline role Select; they show a compact role Badge and pass `roleItems` into EditUserDialog. Edit user now contains Role Select at the end (same position/style as Add user), saves role changes through `useAssignRole` alongside profile/password via `Promise.all`, and disables while pending; Users page no longer owns assignRole. Role add/edit Description changed from Input to shadcn Textarea rows=3. Live: Win row "You/Admin" badges, 0 selects in row; Edit user labels Name/Username/Email/New password/Role, 1 Role select showing Admin; RoleGeneral tab has textarea#role-desc rows=3 and no input#role-desc. Tests/gates pass; console rebuilt.

**Plugins work in chat shell: personalization injected into runs + load_skill tool (2026-12-20, uncommitted).** Moving chat generation to server-owned runs skipped `personalPrompt`, so installed plugin skills (and profile, memories, knowledge, quick answers) never reached chat turns; the model fell back to probing the filesystem MCP and failed. `/conversations/:id/runs` now calls `personalPrompt(userId, lastUserText(messages), { personalize: true })` and prepends `personal.system` before `DOCUMENT_INSTRUCTION`. Added gateway built-in `load_skill` (`services/skill-tool.ts`), advertised when active skills exist, dispatched through `agent-builtins.ts`, and the skill index now tells the model to call it (with `/skill <slug>` fallback). QuickChat lets `/skill` pass through instead of rejecting it as an unknown local command, and skill cards show the real `/skill <slug>` hint. Live proof: temp conversation on `gpt-5.6-luna` (codex) asked "Make a billiards game with aim"; run ended `done`, model called `load_skill({"slug":"browser-games"})`, the result carried the browser-games skill, and the reply contained a fenced html code block with the playable game. `apps/api/tests/plugin-chat-wiring.test.ts` guards the wiring; 680 tests pass, budget/crates gates 0 fail, temp conversation deleted.

**Interactive HTML expanded preview fullscreen again (2026-12-20, uncommitted).** Tapping Expand now opens the preview as a true fullscreen takeover (`inset-0 top-0 start-0 h-dvh max-h-dvh w-full max-w-none translate-x-0 translate-y-0 rounded-none p-0 ring-0 sm:max-w-none`), not the bounded 85dvh modal. The expanded iframe fills the viewport (`h-full w-full`) and controls its own scroll instead of using the inline content height, so a game no longer stops short with an empty dark area below it. Only the inline iframe posts height updates now, so closing the fullscreen view cannot resize the chat card. Live mobile 390x844: popup and iframe both 0,0 390x844, radius 0px, close button 350,12 28x28. Tests updated; 680 pass.

**Instant chat streaming over SSE with live thought markers (2026-12-20, uncommitted).** Server-owned runs used a 750ms DB flush plus a 500ms poll, so reasoning appeared late and often already finished, and `normaliseRunSegments` dropped the live marker so rows showed "Thought" instead of "Thinking…" while the model was still reasoning. Runs now publish snapshots on every provider event (40ms throttle, immediate on tool call/result) through `conversation-run-live.ts` to a new `GET /conversations/:id/runs/:runId/stream` SSE route (in-process subscriber, with 250ms DB fallback for another replica); DB flush is 250ms. QuickChat watches via `lib/run-stream.ts` (fetch + bearer token, SSE parser) and keeps the poll loop only as fallback; thought live markers survive normalisation, and `applyEvent` closes a live thought when text or a tool starts. Live proof: DeepSeek V4.1 Flash created a temp conversation, stream frames arrived at 0.32s (running), first live thought at 5.36s, terminal done at 5.53s with thought+text, temp conversation deleted. Tests: `conversation-stream.test.ts`; 683 pass, budget/crates gates 0 fail; api/chat/console rebuilt.

**Provider-qualified `/v1/models` ids for OpenCode discovery (2026-12-21, uncommitted).** OpenCode's `openai` gateway discovery reads only each model's `id` and resolves its display name, limits, tools and efforts from the matching models.dev catalog entry (by `<provider>/` prefix, then bare id, then maker catalog). Our listing published bare ids from every provider (`mimo-v2.6-flash-free`, `openai/gpt-oss-20b`, `muse-ember-1.1`), so OpenCode's lookup missed and showed raw ids; duplicates like `subq-savant-1.4-free` also collapsed. `/v1/models` now maps each catalog entry to `${modelsDevProvider}/${model}`: `opencode/...` for OpenCode Zen, `opencode-go/...` for Go, `groq/openai/...` for Groq, `openai/gpt-5.6-luna` for Codex, `mistral/...`; aliases stay as-is. Added `services/model-reference.ts` and moved alias/qualified resolution out of `provider.ts`: requests accept both qualified and legacy bare ids, resolving the prefix against configured provider catalogs and pinning the candidate providers that list the raw id (so a Groq id containing `/` is not misread), across chat and streaming paths; `protocol-auth` policy checks both names via the same resolver. Live: `/v1/models` returns 22 qualified ids; executing OpenCode's `catalogModel` algorithm over live models.dev resolves 21/22 names/limits (`mistral/zai-glm-5` is not in the current models.dev mistral catalog; it is named `zai-glm-5-3` there); qualified request `groq/openai/gpt-oss-20b` and legacy bare `openai/gpt-oss-20b` both routed to provider `groq` with no error. Tests: `model-reference.test.ts`; 686 pass, budget/crates gates 0 fail; api rebuilt.

**Shell badge beside Waypoint on both mobile and desktop (2026-12-21, uncommitted).** AppSidebar and ChatSidebar each carried a mobile-only badge inside the brand button and a second desktop badge after the search button. Removed the duplicate desktop badge and the responsive hide: the single Console/Chat badge now sits directly after the Waypoint text at every width, leaving Search and collapse on the right. Updated `ui-polish-batch.test.ts`. Live geometry: desktop Waypoint right 135 -> badge 143..200 -> Search 244..272; mobile Waypoint right 127 -> badge 135..192 -> Search 297..337; 0 page errors. chat/console rebuilt; 9 tests pass in the focused files.

**Removed Usage over time from console provider detail (2026-12-21, uncommitted).** ProviderDetail no longer mounts UsageTrendCard (the daily tokens graph); its top-level usage.view check and hook call were removed while the Accounts and Models cards stay. Models page already had none. Live: `/providers/opencode-zen` has Accounts and Models, 0 "Usage over time" text, 0 console errors. Tests updated; console rebuilt.

**Zhipu AI Coding Plan provider fixed (2026-12-21, uncommitted).** Added a real `zhipuai_coding_plan` ProviderSpec (models.dev id `zhipuai-coding-plan`, label "Zhipu AI Coding Plan", api_key) with three selectable endpoints: `https://api.z.ai/api/anthropic`, `https://api.z.ai/api/coding/paas/v4`, `https://api.z.ai/api/v1` (default coding plan); removed the duplicate promoted catalogue row and added the id to ProviderName. Catalog-backed labels/endpoints now store under `normalizeProviderName` keys, Add Account matches the selected provider by normalized name, and ConsoleLayout subscribes to `useProviders` on provider routes so the header/tab title updates from raw slug to the catalog label after load. Live: `/providers/zhipuai-coding-plan` h1 and document title "Zhipu AI Coding Plan"; Add Account dialog shows API Key password input and Endpoint select with the three labels; Edit Account dialog shows current endpoint "API v1" and API Key input; `/api/providers` row lists the 3 URLs; price sync now writes 3 `zhipuai-coding-plan` model_prices rows. Tests: `zhipuai-coding-plan.test.ts`; 689 pass, budget/crates gates 0 fail; api + console rebuilt.

**Gateway key dialog: content-sized mobile sheet, no horizontal scrollbar, named model picker with provider logos, shadcn spacing (2026-12-21, uncommitted).** Create/Edit API Key dropped the forced `snapPoints={[0.92]}`: mobile drawer now sizes to its content (Basics 387px tall vs 748px forced; ScrollArea 178/178). The horizontal scrollbar came from the Switch's `after:-inset-x-3` hit area overflowing the 10px gutter by 1px (scrollWidth 359 vs 358); the body viewport uses the standard 12px `pe-3` gutter, so scrollWidth now equals clientWidth (358) and no horizontal bar renders on Basics or Access. FieldGroup gap overrides removed so tabs use shadcn's default vertical rhythm. Model Access options now render catalog display `name` and provider `ProviderIcon` on the left (e.g. GPT-5.6 Luna with Codex logo, GPT OSS 20B with Groq logo), and selected badges show the same label/logo while storing the model id. Live mobile: Basics drawer y457 h387, viewport 358/358, hbar null; Access hbar null; menu options named with 1 logo img each; 0 console errors. Tests updated; console rebuilt.

**Settings tabs and buttons match the dashboard range bar height (2026-12-21, uncommitted).** Replaced the wrapping auto-fill tab grid (76px over two rows on desktop, plus the 40px collapse button) with a single 32px horizontal strip: `h-8 w-full overflow-x-auto p-[3px]`, triggers `flex-none` and the default inner `h-[calc(100%-1px)]`, matching RangeSelector's 32px bar / 25px trigger. Removed the now-unused collapse measurement state/effects. Save/Discard (`h-8 rounded-full`) and the reset icon (`size-8`) are 32px at every width. Live: desktop/mobile tab bar h32, trigger h25, reset button 32x32, no collapse button, 0 console errors. New test `settings-tabs-height.test.ts`; console rebuilt.

**Settings collapsible tab selector restored; only heights matched (2026-12-21, uncommitted).** Reverted the single-row replacement. Settings keeps its wrapping auto-fill tab grid (13 tabs, two rows on desktop, 76px) with the Collapse/Expand setting tabs chevron button and row measuring state. Only heights changed: TabsTrigger stays 32px (`h-8`), collapse button is `size-8` (32px, was 40), Save/Discard are `h-8` (32px, was 36/28), and the reset icon is `size-8` (32px, was 36/32), all matching the 32px dashboard date selector bar. Live desktop: list 76px, trigger 32px, collapse 32x32; clicking collapse hides other rows (11 visible of 13 remaining on active row), label flips to Expand setting tabs; 0 errors. Console rebuilt; 691 tests pass.

**Collapsed Settings tab selector matches the 32px collapse button (2026-12-21, uncommitted).** When collapsed, the active tab row drops padding/gap (`gap-0 p-0`) so the selector height is 32px, equal to the `size-8` collapse/expand button; expanded keeps the wrapping two-row grid with `p-1 gap-1`. Live desktop: expanded list 76px, collapsed list 32px aligned with button 32px; button label flips to Expand setting tabs. Console rebuilt; tests pass.

**Settings tabs sized like dashboard range bar, 32px rows, animated collapse (2026-12-21, uncommitted).** Tab rows are 32px (`auto-rows-[2rem]`, same as the 32px collapse button) with a 25px selected-tab overlay matching the dashboard date selector; triggers use padding/text sizing from the compact controls and no longer stretch the overlay to 32px. Wrapped the grid in a height-transitioning clip (`transition-[height] duration-300 ease-out`) with the list translating between rows (`translateY(-row*36px)`) and inactive tabs fading (`opacity`, `pointer-events-none`, `aria-hidden`, `tabIndex -1`), so expand/collapse animates while the collapsed row stays 32px aligned with the button. Live desktop: expanded wrapper 68px with rows 32px, triggers 25px; collapsed wrapper 32px, button 32px; mobile same heights; console rebuilt; tests pass.

**Settings selected-tab overlay inset from container edge (2026-12-21, uncommitted).** The tab grid keeps 32px rows and 25px selected pill but gains `px-[3px]` (no vertical padding) so the selected overlay sits 3px in from the left/right edge instead of touching it, matching the range selector's 3px inset; wrapper heights and collapse alignment unchanged. Live mobile: selected pill left gap 3px, top gap 4px, list height 176px, wrapper 176px expanded, button 32px; console rebuilt.

**API key dialog gutter: scrollbar moved outside content, symmetric side spacing (2026-12-21, uncommitted).** The form body ScrollArea now uses the shared drawer gutter (-ms-1 -me-3 with ps-1 pe-3) instead of padding the viewport by pe-3 inside the card: content left/right edges stay at 16px from the dialog edge, and the 10px scrollbar sits to the right of the card (x376..386 at 390px viewport) without reducing field width. Live mobile: Basics input/field x16..374, left gap 16, right gap 16, viewport scrollWidth==clientWidth (374), no horizontal bar; Access vertical scrollbar outside field right edge, no horizontal bar; 0 errors. Console rebuilt; tests pass.

**Settings expand/collapse animation optimized (2026-12-21, uncommitted).** Shortened the height and row-transform transitions from 300ms to 200ms on a shared ease-out curve, isolated the clip wrapper with `contain: layout paint` and `will-change: height/transform`, removed the per-tab opacity fade and heavy `transition-[color,background-color,box-shadow,opacity]` (now `transition-colors duration-150` only), and avoided redundant row-measure state updates. Live mobile mid-collapse: wrapper animating at 43px with 0.2s height transition, list transform mid-way (-33.4px → -36px), contain layout paint, no errors. Console rebuilt; tests pass.

**Single-tier route skeletons, provider page skeletons, right-side provider filter check, visible request-header scrollbar (2026-12-21, uncommitted).** First-load skeleton chain fixed: `useAuthVerdict` + console gate now keeps one `RouteLoading` across session and console-permission checks instead of remounting a second shell skeleton; `ConsoleLayout`/chat `Layout` are static imports; nested lazy pages use body-only fallbacks (`ConsoleBodySkeleton`, `ChatPageSkeleton`/`ChatRouteSkeleton`) instead of a full shell inside the layout. Provider pages share `ProvidersSkeleton`/`ProvidersListSkeleton` (toolbar + Configured/Personal rows on mobile, cards on desktop) and `ProviderDetailSkeleton` (header actions, accounts and models columns); `ProviderDetail` returns the detail skeleton while accounts load and ModelsCard shows three model-row skeletons while `/models` loads. Provider View filter uses `DropdownMenuCheckboxItem` so the check sits at the right (`svg x1380..1396` in an item `1220..1404`) like the request date menu. Request/Response header ScrollArea drops the negative right margin (inside-card scrollbar visible: card `465..975`, vertical bar `964..974`, content `527px` in `240px`). Live: ProviderDetail skeleton showed 22 skeleton nodes with no Accounts heading then 0 skeletons after load; provider View filter check sits at the right of its menu item; request headers card `465..975` with vertical scrollbar `964..974` and `527px` content in `240px`; 0 errors. Console and chat rebuilt; 693 tests pass.

**Request drawer uses standard ResponsiveDialog header (2026-12-21, uncommitted).** Removed the custom header row, border-b divider, custom X button and showCloseButton={false} from Requests detail; it now uses ResponsiveDialogHeader + ResponsiveDialogTitle with the status badge and model name centered on mobile (`justify-center md:justify-start`), standard Dialog close on desktop, standard Drawer handle/backdrop on mobile, and the same body padding pattern as the MCP tools drawer. Live mobile: header border-bottom 0, centered title, customClose 0, request-header scrollbar inside card; desktop standard dialog-close present. GPT check: direct `/v1/chat/completions` with `openai/gpt-5.6-luna` and a valid token returned 200 via provider codex (`ok`); the screenshot's 401 is the client's missing/invalid Waypoint API key. Console rebuilt; 693 tests pass.

**Drawer scroll gestures no longer dismiss the sheet (2026-12-21, uncommitted).** Shared `ScrollArea` root carries `data-base-ui-swipe-ignore`, which Base UI Drawer checks on touch targets; dragging inside scrollable drawer content scrolls it and never triggers swipe-to-dismiss (handle/header/backdrop still dismiss). Live mobile CDP touch drag: opened request drawer, scrolled detail to bottom (`scrollTop 1330`), dragged downward 260px inside content; scrollTop moved back to `1085` and the drawer stayed open; 0 errors. Console/chat rebuilt; tests pass.

**Gateway key tab spacing balanced (2026-12-21, uncommitted).** The Tabs gap in the Create/Edit API Key dialog increased from 8px to 12px (`gap-3`), matching the 12px space above the tab selector; the selected pill stays 4px from top and bottom inside its 32px bar. Live mobile: title->tabs 12px, tabs->fields 12px, pill top/bottom 4px each. Console rebuilt; tests pass.
