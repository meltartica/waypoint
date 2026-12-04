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
| T2-6 | Prompt cache (exact match only) | 2 | done | done | DONE - the semantic layer was cut, see "Scope cut" at the end |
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
| Semantic prompt cache (T2-6, half) | `CACHE_SEMANTIC_THRESHOLD`, `CACHE_EMBED_MODEL`, `cosineSimilarity()` and the semantic scan, `PromptCacheEntry.embedding` and `.semanticHits`, the semantic counters on the dashboard card | Exact-match caching is KEPT and unchanged: the `sha256` of the normalised request, `temperature: 0` only. `PromptCacheEntry` is now one row per request hash and one indexed read |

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
