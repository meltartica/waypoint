# ─────────────────────────────────────────────────────────────────────
# Waypoint Web
#
# Builds the SPA with Vite, then serves it from nginx with the API proxied.
# `apps/web` build = `tsc && vite build`, so the image typechecks as it builds.
#
# Installs over the full context rather than a manifests-only stage: the
# per-workspace node_modules (with @waypoint symlinks) and devDependencies such
# as @types/node are needed by tsc, and a partial tree breaks them.
# ─────────────────────────────────────────────────────────────────────
# Pinned to the same version as .bun-version and pps/api/Dockerfile; see the note there.
# This stage only builds the SPA (the runner is nginx), so the pin matters less here, but a
# version that differs per Dockerfile is a trap for the next person.
FROM oven/bun:1.4.4 AS base
WORKDIR /app

# ── deps ──
FROM base AS deps
COPY . .
RUN bun install --frozen-lockfile || bun install

# ── build ──
FROM base AS builder
# The About dialog reports this build's commit count and SHA, which the
# `waypoint:about-manifest` plugin reads from `.git` (copied in by the deps
# stage). The base image ships no git binary, so without this the dialog tells
# every visitor the build has 0 commits and no hash.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app ./
RUN bun run --filter @waypoint/web build

# ── runner: static files behind nginx ──
FROM nginx:alpine AS runner
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
