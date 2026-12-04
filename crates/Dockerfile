# syntax=docker/dockerfile:1.7
#
# The Rust gateway, as a container. **One binary, three shapes**, chosen by
# `WAYPOINT_ROLE` at run time:
#
#   api     the HTTP gateway on port 3001, the role the TypeScript `apps/api`
#           container played.
#   worker  the five once-only loops (price snapshot, scheduled tasks, session
#           retention, credential expiry, OIDC sweep) behind a liveness listener
#           on `WORKER_PORT` (3003).
#   all     both, in one process, which is what a single-container deployment gets.
#
# The Codex sign-in callback is **not** a shape: whichever process is given
# `CODEX_OAUTH_PORT` (1455) opens a second listener for it. It used to be its own
# binary in this image, and that binary existed for a reason that no longer
# applies — its pending sign-in was a module-level `Map`, so one process had to
# own the port. The state is a row in `codex_sign_ins` now, and the store and the
# claims already live in this crate tree, so a second binary was a second copy of
# a wiring decision.
#
# ## Why a multi-stage build and not `cargo install`
#
# The runtime image must not contain a compiler, a registry cache or the source.
# A gateway that ships `rustc` is a gateway where a remote-code-exploitation bug
# has a toolchain waiting for it. The builder stage below is thrown away.
#
# ## Why `--locked`
#
# `Cargo.lock` is committed. `--locked` makes the image fail loudly when the lock
# file and the manifests disagree, instead of silently resolving a newer version
# inside the image than the one every test in `crates/` was run against. A build
# that upgrades a dependency without anyone deciding to is the same class of
# problem as a build that silently drops a feature flag.
#
# ## Why Node is in a Rust image
#
# The gateway's `stdio` MCP transport runs a process an operator registered, and
# every registration in the wild names a package runner (`bunx -y <pkg>`,
# `npx -y <pkg>`). The TypeScript image supplied that runner for free because Bun
# *was* the runtime; this image has no interpreter at all, so every `stdio` server
# failed with `could not start bunx: No such file or directory (os error 2)` — a
# live `mcp_servers` row answered `status: error`, and the console showed an MCP
# server that could not start. Copying the Node runtime in is the smallest thing
# that makes that transport work again; it is not here to run the gateway.
#
# `bunx` is a two-line shim in front of `npx` rather than a database migration.
# The stored commands were written when the runtime was Bun, and `bunx -y <pkg>
# <args>` and `npx -y <pkg> <args>` mean the same thing; rewriting operator data
# to match an implementation change is how a registration silently becomes a
# different command.
#
# ## The C-toolchain question
#
# `docs/rust-porting-guide.md` §3 forbids crates whose build script compiles C,
# because `ring`'s build script could not spawn `cl.exe` on the Windows dev box.
# That constraint is about the *host*, not about Linux: `native-tls` here is
# OpenSSL, so the builder needs `libssl-dev`/`pkg-config` and the runtime needs
# `libssl3`. Nothing else in the tree compiles C.

FROM rust:1-bookworm AS build

WORKDIR /src

# OpenSSL headers, for `native-tls` (which is deliberately not rustls: see the
# workspace manifest). `pkg-config` is how the `openssl-sys` build script finds
# them.
RUN apt-get update \
    && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*

# Only the manifests and the crates. Copying the whole context would drag in
# `apps/web/node_modules` and the host's `target/` directory, which is slower
# than the build itself and lets host artifacts clobber the image.
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates

# The registry cache is a BuildKit cache mount, so a second build re-downloads
# nothing. It is NOT applied to `target/`: a cached target directory is not part
# of the image layer, so `COPY --from=build` could not read the binary out of it.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    cargo build --release --locked --bin wp-api

FROM node:22-bookworm-slim AS node

FROM debian:bookworm-slim AS runtime

# `ca-certificates` for outbound TLS to twelve providers; `libssl3` for
# `native-tls`; `curl` so the compose healthcheck is one command and an operator
# can reproduce it by hand inside the container.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libssl3 curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 --shell /usr/sbin/nologin waypoint

# The Node runtime, taken from the official image rather than from apt: Debian
# bookworm ships Node 18, and the packages operators register (`shadcn@latest`)
# declare Node 20 or newer. Only the runtime and npm are copied — no compiler, no
# yarn.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && printf '#!/bin/sh\n# The stored MCP registrations predate this image and name bunx. bunx and npx\n# agree on `-y <pkg> <args>`, which is the only shape in use here.\nexec npx "$@"\n' > /usr/local/bin/bunx \
    && chmod +x /usr/local/bin/bunx

COPY --from=build /src/target/release/wp-api /usr/local/bin/wp-api

# The registered `filesystem` MCP server points at `/app/packages`: that is the
# directory an operator handed the model when the TypeScript image copied its
# source to `/app`. The directory is here for that registration, not for the
# gateway — the gateway never reads it, and it is the only non-binary content in
# this image. Without it the server exits with `None of the specified directories
# are accessible`, which is an MCP server that looks broken rather than unused.
COPY packages /app/packages

# `shadcn`'s MCP server reads `components.json` from its working directory, which
# for a `stdio` registration is `/app`. Without it every registry query answers
# "no registries are configured", which reads as a broken server and is really a
# server that does not know which UI stack to search. The dashboard's own file is
# the truthful answer: its `style`, aliases and base color are what this repo uses.
COPY apps/web/components.json /app/components.json
# Not root. The process reads request bodies and runs nothing local except MCP
# servers an operator registered, but a gateway is internet-facing by definition
# and uid 0 buys it nothing. `python` is deliberately absent: the sandbox is
# another container, and a local interpreter here would be a second boundary to
# audit.
USER waypoint
WORKDIR /home/waypoint

# 3001 is the gateway, 3003 a worker's health listener, 1455 the Codex loopback
# callback (the only port OpenAI will redirect to).
EXPOSE 3001 3003 1455

# SIGTERM is what `docker compose down` sends, and `main.rs` turns it into a
# graceful stop: listeners close, then the loops are aborted, so the usage and
# audit queues are not clipped.
ENTRYPOINT ["/usr/local/bin/wp-api"]
