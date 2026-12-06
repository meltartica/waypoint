# Handoff: Waypoint

Self-hosted multi-provider LLM gateway plus two dashboard shells (console and chat), and a parallel
Rust port under `crates/`. This file is the state of the working tree as of 2026-12-05, written from
commands run in that session. It lives in `docs/` because the root is already dense; `AGENTS.md` holds
the invariants, `FEATURES.md` holds the dated proof, this file holds *where the work is*.

## Where it stands

- Branch `main`, last commit `97b5310 2026-11-10 20:44:58 +0800 feat!: rebuild the composer as controls, and move search, tasks and skills into the chat shell`.
- **Nothing since that commit is committed.** `git status --short` lists ~60 modified and ~30 untracked paths; the two-origin split, the human-check feature and the console/chat container rename all live only in the working tree.
- The stack is the app: `docker compose ps` shows 10 containers, every one `Up (healthy)`.

| Container | Published | Health |
|---|---|---|
| `waypoint-console-1` | 3000 | healthy |
| `waypoint-chat-1` | 3100 | healthy |
| `waypoint-api-1` | none (`expose: 3001`) | healthy |
| `waypoint-oauth-1` | 3001, 1455 | healthy |
| `waypoint-worker-1` | none (`expose: 3001`) | healthy |
| `waypoint-postgres-1` / `waypoint-redis-1` | 5432 / 6379 | healthy |
| `waypoint-cap-1` | none | healthy |
| `waypoint-searxng-1` | 8888 | healthy |
| `waypoint-sandbox-python-1` | none (`expose: 3988`) | healthy |

- `waypoint-migrate-1` reads `Exited` after every `up`. That is the migration one-shot finishing, not a failure.
- `.env` carries 16 keys; `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are `EMPTY`, everything else is `set` (`CAP_*`, `JWT_SECRET`, `ENCRYPTION_KEY`, `PERSONALIZATION_KEY`, `POSTGRES_PASSWORD`, `REDIS_URL`, `DATABASE_URL`, `CORS_ORIGIN`, `VITE_API_URL`, `NODE_ENV`, `PORT`, `CAP_ADMIN_KEY`). No Turnstile keys and no `OIDC_*` keys are set, so SSO is off and the human check runs as `cap-local`.
- Seven docs live in `docs/` (`code-conventions.md`, `rust-backend-migration-plan.md`, `rust-deploy.md`, `rust-port-status.md`, `rust-port-findings.md`, `rust-porting-guide.md`, `HANDOFF.md`); `AGENTS.md` is 73,347 bytes, `FEATURES.md` 2,861 lines.

## What works

**Two origins, which is the round that just finished.** `console` on 3000 and `chat` on 3100, one image
(`waypoint-web`), two nginx main configs, one sign-in each. `apps/web/nginx/console.conf` serves
`index.html` at `/` and has no `/chat` proxy at all; `apps/web/nginx/chat.conf` serves `chat.html`
at `/` and never serves `index.html`. Neither origin has a path prefix: they are two hostnames, so
each shell owns its root. Both include
`apps/web/nginx/proxies.conf` (`/api`, `/v1`, `/v1beta`, `/cap`, `/mcp/*`) because both need them.
`docker-entrypoint.d/40-document-origins.sh` writes `origins.js` from `CONSOLE_ORIGIN` / `CHAT_ORIGIN`
at container start, and `apps/web/src/lib/origins.ts` reads it before the bundle runs
(`documentUrl`, `homePath`, `loginPath`, `alignHost`, `CrossDocument` in `apps/web/src/boot.tsx`).

**Human check is three options.** `auth.humanCheck` is a `choice` instance setting
(`apps/api/src/services/human-check-setting.ts`) with `off` / `cap-local` / `cap-remote` / `turnstile`;
`apps/api/src/services/human-check.ts` resolves it, `apps/api/src/services/captcha.ts` dispatches the
siteverify call (Cap: JSON, 5s; Turnstile: form-encoded, 10s), and `GET /auth/captcha` returns
`{enabled, provider, siteKey, apiEndpoint, assetsBase, scriptUrl, misconfigured}`. The Settings page
renders it as a `Select` generated from the registry. Live: `{"provider":"cap","siteKey":"22ef54e637","apiEndpoint":"/cap/22ef54e637/","assetsBase":"/cap/assets/","misconfigured":false}`.

**The datastores are two containers, not three.** `cap-redis` is gone: Cap points at `redis://redis:6379/1`, the gateway's leases and pub/sub stay in db 0, and the single `redis` service now runs `--appendonly yes` with a `redis_data` volume. The old `cap_redis_data` volume was migrated key by key (`MIGRATE … COPY REPLACE`), then deleted after a full `--force-recreate` of `redis` proved the 16 keys and the site key survived. AGENTS.md section 7 and trap 31 carry the reasoning; FEATURES.md carries the dated evidence.

**The MCP page is a list, not a table.** Console `/mcp` shows one row per server: transport tile, name with a `Local`/`Remote` badge, the endpoint as a click-to-copy line, tool count plus reachability dot, one `enabled` switch, and an options menu (Settings, Copy endpoint, Check now, Remove). The app header carries `Connect` and a bulk check button. Model access moved from a table column to a switch in the dialog, with a `Model` badge left in the row so the flag stays visible. The dialog takes arguments and environment variables as repeated rows (env masked until revealed) instead of two text mini-languages, and a remote server carries credentials: bearer token, basic auth, custom prefix, as-entered, or a header map, stored in `McpServer.auth` and never returned to the dashboard (the API sends an `authInfo` summary). OAuth for remote servers is built as a redirect flow into DB-backed single-use state (`mcp_oauth_states`): discovery via RFC 9728 + RFC 8414, dynamic client registration, PKCE S256 as a hard gate, RFC 8707 `resource` on both requests, and a lazy refresh at the transport's single outbound choke point. The callback is unauthenticated by design (the state row is what authenticates it) and always redirects into `/mcp?oauth=…` on the console origin. The callback URL follows the request's own origin (`Host` + `X-Forwarded-Proto` through nginx), falling back to `CONSOLE_ORIGIN` and then to `MCP_OAUTH_REDIRECT_URI` when set explicitly, so a deployment on a real hostname no longer registers a localhost callback. No live provider has been contacted yet. The row's tool count opens a `ResponsiveDialog` (Drawer with snap points `[0.5, 0.92]` on mobile, Dialog on desktop) listing the server's tools with `name: type` parameter chips, fetched on open from `GET /mcp/:id/tools`. The server form itself is a `ResponsiveDialog` (drawer with a 0.92 snap point on mobile, dialog on desktop) with a scrollable body and a fixed footer. The per-server page is not built yet.

**SSO survives the split.** `OIDC_REDIRECT_URI` is a comma-separated list and
`redirectUriFor(config, origin)` in `apps/api/src/services/oidc-config.ts` picks the callback for the
origin the flow started on, so a chat login no longer completes on the console origin.

**The request path, agent loop, python sandbox, web search, aliases, budgets, webhooks,
audit and scheduled tasks are unchanged and were green before this round** (`AGENTS.md` sections 6 and 9
describe the invariants; `FEATURES.md` carries the dated evidence for each).

**The Rust port** builds as 12 crates under `crates/` (`wp-core`, `wp-api`, `wp-db`, `wp-auth`,
`wp-oauth`, `wp-stream`, `wp-proto`, `wp-types`, `wp-adapters`, `wp-admin`, `wp-features`, `wp-cli`)
with `docker-compose.rust.yml` and `docs/rust-port-status.md` as its state of truth.

## What's tested

`bun run test` (`bun test apps/api/tests apps/web/tests`), run twice in this session (2.88s, then 1.62s):

```
 226 pass
 0 fail
 795 expect() calls
Ran 226 tests across 20 files. [2.88s]
```

- 12 API suites: `auth-refresh`, `billing-replay`, `captcha`, `instance-settings`, `keyword-match`, `legal`, `oidc-redirect`, `policy`, `provider-drift`, `provider-mapping`, `provider-specs`, `routing-plan`.
- 8 web suites: `about`, `api-credentials`, `citations`, `document-origins`, `legal-footer`, `login-retry`, `page-documents`, `qr-code`.
- `bun run lint` (`tsc --noEmit` per workspace): all 6 workspaces exit 0.
- `bun run check:budget`: `167 files scanned, 35 over the 300-line budget (35 allowlisted), 0 fail, 21 warn`.
- New this round: `apps/api/tests/oidc-redirect.test.ts` (9 checks, per-origin callback resolution),
  `apps/web/tests/document-origins.test.ts` (4 checks, loopback host alignment),
  `apps/web/tests/page-documents.test.ts` (13 checks, the two-origin contract).
- `bun test` needs no DB, network, credential or Docker by design.

Hand-checked, not automated:

- `:3000/` → `<title>Waypoint</title>`; `:3000/providers`, `:3000/mcp`, `:3000/console` → 200 (the SPA redirects `/console/*` to the bare path client-side); `:3100/` → `<title>Waypoint Chat</title>` with **no** `Location` header; `:3100/chat` → 200 (the SPA redirects it).
- Both documents answer `Cache-Control: no-store`; `/origins.js` on both containers names
  `http://localhost:3000` and `http://localhost:3100`; no built bundle contains either literal.
- `/api/health` reports `api: ok`, `database: ok`, `console: ok`, `chat: ok`, the last two on their own
  origins (`WEB_ORIGIN=http://console:80`, `CHAT_WEB_ORIGIN=http://chat:80`), both probed at `/`.
- In Chrome at `http://127.0.0.1:3100/`: the chat origin redirects to its own `/login`, sets
  `document.documentElement.dataset.document === "chat"`, and holds an empty `persist:waypoint-auth`
  (it cannot see the `127.0.0.1:3000` session). No console errors on load.
- Cloudflare siteverify round trip was checked earlier with Cloudflare's public test keys
  (`1x…` pass, `2x…` fail, `3x…` spent token) through `verifyHumanCheck`; the Turnstile widget itself
  has not been rendered in a browser because no Turnstile keys are configured here.

## What's left

Ordered by what unblocks something else. Nothing is blocking on a decision from me; two items need a
human.

1. **Commit the working tree** (human decision, nothing else can move until it is agreed). ~90 paths are
   uncommitted across weeks of work, including the whole two-origin split. One commit is too coarse and
   nine are work; decide the split before any rebase touches these files.
2. **Turnstile end to end in a browser** (needs a human: Cloudflare account + two keys). Put
   `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` in `.env`, switch `auth.humanCheck` to `turnstile` in
   Settings, then confirm the widget renders (explicit render + reset after a failed submit) and that a
   spent token produces `CAPTCHA_FAILED` rather than a 503.
3. **SSO on two origins against a real IdP** (needs a human: register both callbacks). Set
   `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and
   `OIDC_REDIRECT_URI=http://localhost:3000/api/auth/oidc/callback,http://localhost:3100/api/auth/oidc/callback`,
   then sign in once on each origin and confirm each lands back on its own shell.
4. **`apps/web/tests/page-documents.test.ts:86` is a 122-line `test()`** (budget warn, not a fail).
   Splitting it into one `describe` with four cases would clear the warn and make a failure name its
   contract.
5. **Decide whether the Rust gates join `bun run verify`** (`cargo clippy --workspace --all-targets --
   -D warnings` and `bun run check:crates`). Two toolchains in one gate is still an unmade decision;
   `docs/rust-port-status.md` records it as open.
6. **A signed-in pass over the chat shell** (needs a human: credentials). Everything above was checked
   logged out; the transcript, composer, jump rail and the cross-shell "Back to Console" link have not
   been exercised against `:3100` since the split.

## Gotchas

**The runtime is built images, not your source tree.** `console` and `chat` serve `dist` from the
`waypoint-web` image; `api` runs built JS. A source edit is invisible until
`docker compose up -d --build console chat` (or `api`). Vite on 5173 is a different origin and does not
prove what the stack does. Symptom of forgetting: "I fixed it and it is still broken".

**A browser caches documents heuristically, so a changed page can come back from cache.** Both confs
send `no-store` on `location /` and `location = /mcp`, and one year `immutable` on hashed assets, which
is the correct pair. If a *user* reports a page that "came back" after a deploy, ask for one hard reload
before debugging: `no-store` cannot retroactively clear a response that was already cached.

**`localhost` and `127.0.0.1` are different origins, and so is a port.** `alignHost()` keeps cross-shell
links on the loopback spelling the viewer is using, but the session itself does not travel: an account
signed in on `127.0.0.1:3000` is signed out on `localhost:3000`. Pick one spelling per browser and stay
on it, or the split will look like a login bug.

**`check:budget` is a ratchet.** A new file over 60 non-blank lines must open with a `/** */` docblock
*on line 1* (before imports), files are capped at 300 non-blank lines and functions at 80, and an
allowlisted file may only shrink. `apps/api/src/services/oidc.ts` hit 508 lines this round and was split
(`setting-values.ts`, `human-check-config.ts`, `human-check-setting.ts`, `oidc-config.ts` are the result);
adding to an allowlisted file fails the gate rather than warning.

**`bun test` writes its summary to stderr.** Piping it through PowerShell makes the exit code look like
1 with `0 fail`; read the counts, not the pipeline's code. Verifying with a token against an endpoint
also cannot catch a `fetch("/api/...")` that sends no credentials: `apps/web/tests/api-credentials.test.ts`
is the guard, and only a real browser session exercises it.

**Compose must not read `${DATABASE_URL}`.** The host `.env` holds the dev URL (`localhost:5432`);
container URLs come from the compose-scoped `WAYPOINT_DATABASE_URL`. Interpolating the host value points
the container at itself and `prisma` fails with `P1001`.

**nginx cannot resolve an upstream that is written literally.** Every proxied block uses
`resolver 127.0.0.11 valid=10s` plus a *variable* `proxy_pass` (`$api_upstream`, `$cap_upstream`), which
is what makes `--scale api=3` work; a variable means nginx no longer appends the URI, so the
prefix-strip blocks need their `rewrite ^/api/(.*)$ /$1 break`. Every generation block also sets
`proxy_buffering off`, or SSE arrives as one lump at the end.

**Ports on this machine:** console 3000, chat 3100, oauth 3001 + 1455, postgres 5432, redis 6379,
searxng 8888. `api` publishes nothing (nginx and the containers reach it as `api:3001`). Adding a
service that wants 3001 on the host collides with the oauth container, not the API.

**Editing `AGENTS.md` is expensive:** every write makes the harness re-emit the whole 73 KB file into
context. Batch the edits; do not loop on one line at a time.

**On Windows, do not patch TypeScript with a PowerShell here-string.** A `Replace()` argument containing
an apostrophe or a multi-line block fails with `ParserError: Missing ')' in method call`, and a
half-applied patch is silent. Read the anchor, then use the editor's literal replace.
