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
FROM oven/bun:1 AS base
WORKDIR /app

# ── deps ──
FROM base AS deps
COPY . .
RUN bun install --frozen-lockfile || bun install

# ── build ──
FROM base AS builder
COPY --from=deps /app ./
RUN bun run --filter @waypoint/web build

# ── runner: static files behind nginx ──
FROM nginx:alpine AS runner
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
