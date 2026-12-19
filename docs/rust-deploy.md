# Running the Rust gateway on the existing Docker Desktop stack

The Rust port runs as the `api` service, behind the same nginx, on the same Postgres,
alongside the TypeScript pieces that were not ported. Nothing about the existing stack
is replaced except the process answering `:3001`.

This file is the runbook that was actually executed on this machine: every command
below was run in order and the output was read, not assumed.

## What ends up running

| Service | Image | Why it is that image |
|---|---|---|
| `api` | **`waypoint-api-rust:latest`** (`crates/Dockerfile`) | the port itself; applies the schema on boot from `crates/wp-db/migrations` |
| `console` | `waypoint-web:latest` | nginx + the built SPA; unchanged |
| `postgres`, `redis`, `searxng`, `cap`, `sandbox-python` | upstream | dependencies, unchanged |
| `worker` | **`waypoint-api-rust:latest`** | `WAYPOINT_ROLE=worker`: the five loops, liveness on `:3003` |
| `oauth` | **`waypoint-api-rust:latest`** | a second API replica that also answers the Codex callback on `:1455`, because `CODEX_OAUTH_PORT` is set |

There is no `migrate` service. The schema has one owner and that owner is the image that
reads it: every Rust role calls `wp_db::pool::migrate` as the first boot step, which applies
`0001_init.sql` and `0002_schema_parity.sql` under sqlx's Postgres advisory lock. A database
the TypeScript stack created is **adopted** — every object `0001` creates is already there,
so the row is recorded as applied instead of the file being re-run — and `0002` then adds
the six tables and nine columns that schema never had.

`docker-compose.rust.yml` is an **overlay**. Compose merges it fieldwise, so `api` keeps
the 40-variable `environment` anchor, `expose: ["3001"]`, `restart`, `stop_grace_period`
and its dependency edges, and only `image`, `build.dockerfile` and `healthcheck` change.
Restating the environment block in the overlay is how one container ends up with a stale
`JWT_SECRET`.

The healthcheck changes with the image for an obvious reason: the TS image probes with
`bun -e`, and there is no Bun in a `debian:bookworm-slim` runtime. The Rust one uses
`curl` on the same `/healthz`, which is a liveness route with no database access.

### The image is not Node-free, on purpose

`mcp_servers.command` is `bunx` for both servers registered on this instance, because the
TypeScript image **was** Bun and supplied the runner for free. A runtime with no interpreter
turned every `stdio` MCP server into `could not start bunx: No such file or directory
(os error 2)` — a red server in the console and no tools for any model.

`crates/Dockerfile` therefore copies the Node 22 runtime from `node:22-bookworm-slim` (not
from apt: bookworm ships Node 18 and the registered packages declare 20 or newer) and installs
a two-line `bunx` shim in front of `npx`. The shim is the interesting half: rewriting the
stored command to `npx` would have fixed this instance and changed what every registration
*means*, so the runner stays an implementation detail of the image instead of a row an
operator has to re-read. `packages/` is copied to `/app/packages` for the same class of
reason — the registered `filesystem` server was pointed at that path, and the gateway itself
never reads it.

If you would rather not ship Node, the honest alternative is to delete the `stdio`
registrations and use remote `http` MCP servers, which need no local process at all. What does
not work is leaving the rows in place: a `stdio` row in an image without an interpreter is a
server that fails at every probe.

## Run it

```sh
# 1. the schema. One owner: `crates/wp-db`. The Rust image applies its embedded
#    migrations on boot (`wp_db::pool::migrate`, before any listener opens), so there
#    is no separate migrate step and nothing runs `prisma db push`. A database the
#    TypeScript stack created is adopted rather than rebuilt: `0001` is recorded as
#    applied (it already is), and `0002` adds the six tables and nine columns the old
#    schema was missing.
#
# 2. the datastores. Nothing to apply first: `api` brings the schema with it.
docker compose up -d postgres redis cap searxng sandbox-python

# 3. build the Rust image (multi-stage; the build stage is the only one with cargo)
docker compose -f docker-compose.yml -f docker-compose.rust.yml build api

# 4. start the three Rust services; each applies the schema under sqlx's advisory lock,
#    so a worker starting beside the api waits instead of racing it
docker compose -f docker-compose.yml -f docker-compose.rust.yml up -d --no-deps api oauth worker

# 5. nginx, so :3000 proxies /api to the container. It terminates TLS 1.3 with
#    hybrid PQ X25519MLKEM768 only. Each container generates a self-signed
#    keypair on tmpfs at start; no host certificate variables are needed.
docker compose up -d --no-deps web
```

`docker compose ps api` must read `Up … (healthy)`; the boot log is
`docker compose logs api` and starts with `starting wp-api role=api port=3001`.

## Verify it, rather than trusting the log

```sh
curl -s localhost:3001/healthz                     # liveness, no DB
curl -sk https://localhost:3000/api/healthz        # the same through nginx
curl -sk https://localhost:3000/api/v1/models | head -c 300 # the real catalogue from Postgres
curl -sk https://localhost:3000/api/prices         # 401 without a token: the route exists
```

A 401 is the answer that proves routing: it means the path reached the app and the guard
refused it. A 404 would mean the route is missing, and a 405 usually means the path was
matched by a different template.

With an admin bearer token (`Authorization: Bearer …`):

```sh
curl -sk -H "Authorization: Bearer $TOKEN" https://localhost:3000/api/prices        # now 200
curl -sk -X POST -H "Authorization: Bearer $TOKEN" https://localhost:3000/api/prices/sync
```

The second call is exactly what the dashboard's **Refresh prices** button does. Expected
afterwards: `SELECT COUNT(*) FROM model_prices` grows by the rows the payload added and
does not shrink — a refresh never prunes, because rows from provider metadata and from
aliases are not in the models.dev payload and deleting them makes those models
unnameable, and an unnameable model is not routable.

## Roll back to the TypeScript API

```sh
docker compose up -d --build api oauth worker   # no overlay: the TS images
```

The database is untouched by either direction: both binaries read the same Prisma
schema, and the price refresh writes the same rows the TypeScript writes.

## Verify the three roles, not just the gateway

```sh
# the worker's own liveness: 503 when a loop has stopped, 200 with a loop map otherwise
docker exec waypoint-worker-1 curl -sS http://127.0.0.1:3003/healthz
# -> {"loops":{"credentials":"running","oidc":"running","prices":"running",
#             "sessions":"running","tasks":"running"},"role":"worker","status":"ok"}

# the Codex callback, from the host: an unknown state is a 400 page, not a 404
curl -s -o /dev/null -w '%{http_code}\n' 'http://localhost:1455/auth/callback?state=x&code=y'

# and the dashboard's own probe, through nginx, with an admin token
curl -sk -H "Authorization: Bearer $TOKEN" https://localhost:3000/api/oauth/codex/callback-status
# -> {"data":{"listening":true,"port":1455,...},"success":true}
```

`POST /api/oauth/codex/start-callback-server` then `POST .../poll-callback` is the whole
flow in two calls: the first writes a `codex_sign_ins` row and answers an `authUrl` with a
PKCE challenge, the second answers `{"status":"pending"}` until the browser hits 1455.

## Verify the public MCP endpoint, which is not the dashboard's

The dashboard's `/api/mcp` is CRUD; the endpoint an MCP client uses is `/mcp/<slug>`, mounted
on the same app with no auth (possession of the slug is the capability). It answers its own
protocol, so a browser will never exercise it:

```sh
H='-H Content-Type:application/json -H Accept:application/json,text/event-stream'

# initialize -> 200 with the registered server's own serverInfo
curl -sk $H -X POST https://localhost:3000/mcp/<slug> \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"p","version":"1"}}}'

# tools/list -> the tools that server advertises
curl -sk $H -X POST https://localhost:3000/mcp/<slug> -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# a notification -> 202 with a zero-length body, not 200 and not a JSON-RPC answer
curl -sk -o /dev/null -w '%{http_code}\n' $H -X POST https://localhost:3000/mcp/<slug> \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

# GET -> 405 (this gateway holds no server-initiated stream); unknown slug -> 404
curl -sk -o /dev/null -w '%{http_code}\n' https://localhost:3000/mcp/<slug>
curl -sk -o /dev/null -w '%{http_code}\n' $H -X POST https://localhost:3000/mcp/no-such-slug -d '{}'
```

A `stdio` row that reports a red status is an image problem, not a code problem: the runtime
must contain an interpreter for `mcp_servers.command` (see "The image is not Node-free").
Probe it with `POST /api/mcp/<id>/probe` — `{"ok":true,"toolCount":7}` means the process
started, spoke `initialize` and listed its tools.

Both are answered by the `oauth` container, which is why the row and the listener live in
the same process.

## Known gaps, as deployed

- **The catalogue timer and quarantine sync are not ported.** Both are per-replica loops
  over in-process state: the catalogue cache is rebuilt on read, so a timer would only
  pre-warm it, and the quarantine set is applied per request from the account rows.
- **`boot complete settings=0` is normal here.** `stored_count()` counts *registry*
  settings that came from the database, and this instance's only stored setting is
  `routing.instance`, which is not in the registry.
- **Pooling is a mode, not a URL.** Set `WAYPOINT_POOL_MODE=pgbouncer` when
  `DATABASE_URL` points at PgBouncer (the `pooling` profile), which turns the
  prepared-statement cache off; and set `WAYPOINT_DIRECT_DATABASE_URL` to the Postgres URL,
  because migrations take a session-scoped advisory lock and apply DDL that a
  transaction-mode pooler cannot promise. Both are read at boot and nothing else reads them.
- **No Redis.** The Rust binary opens no Redis client at all: cross-replica catalogue
  invalidation, bench propagation and the TypeScript `scheduled-task` lease were not
  ported, and the lease module that briefly existed here was deleted once the loops were
  shown to claim their own row instead. Each loop claims its own row in the
  statement that reads it - so a multi-replica Rust deployment still cannot run a task
  twice. What is genuinely absent is cross-replica cache invalidation, which costs at most
  `MODEL_CATALOG_TTL_MS` (10 s) of stale catalogue per replica.
- **The schema belongs to `crates/wp-db`.** There is no `migrate` service, and no image applies
  DDL except the Rust one: `apps/api/docker-entrypoint.sh` now only `exec`s its command. The
  first Rust role to boot records `0001` as applied on a database that already has it, runs
  `0002`, and every later role sees both as done under sqlx's advisory lock.
  `prisma/schema.prisma` is still what the TypeScript image generates its client from while it
  runs, but it is no longer a migration path: running `prisma db push` by hand drops
  `_sqlx_migrations`, and the next boot records `0001` again (the baseline is never re-run) and
  re-applies `0002`, which is written entirely as `IF NOT EXISTS`.

## Why the image builds without `ring`

`docs/rust-porting-guide.md` §3 forbids crates whose build script compiles C, because
`cc-rs` cannot spawn `cl.exe` on this Windows host. That constraint is a **host**
constraint, not a Linux one: inside `rust:1-bookworm` the compiler works normally, which
is why the Dockerfile can keep `native-tls` (OpenSSL) and does not need `rustls` or
`ring`. The `libssl-dev` / `libssl3` pair exists for exactly that reason.
