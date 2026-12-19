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

# THREE main configs, one image, three ORIGINS.
#
# The console, chat and status documents run as three containers from this
# image, and they are separate origins (`3000:443`, `3100:443`, `3200:443`
# externally, internal HTTP `:80`), so neither console/chat localStorage is
# reachable from another origin. nginx picks a whole main config with `-c`,
# which is why the directory holds three of them plus the parts they share:
# common.conf (http-level) and proxies.conf (the API surfaces, included by
# EACH origin, because each origin calls the API on its own behalf). The
# compose services differ in nothing but `command` and published port.
#
# All three configs are validated at build time. A broken include is otherwise a
# container that starts, logs one line and exits, and the exit is invisible to
# anyone reading the image build. The runtime certificate is generated inside
# each container's tmpfs at start (never mounted from or persisted to the host);
# a throwaway self-signed pair exists here only inside this RUN so `nginx -t`
# can validate the TLS config, then is deleted. `openssl` stays for that
# per-start generation.
COPY apps/web/nginx/ /etc/nginx/waypoint/
RUN apk add --no-cache openssl \
 && mkdir -p /run/waypoint-tls \
 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -days 1 -subj "/CN=localhost" \
      -keyout /run/waypoint-tls/privkey.pem \
      -out /run/waypoint-tls/fullchain.pem >/dev/null 2>&1 \
 && nginx -t -c /etc/nginx/waypoint/console.conf \
 && nginx -t -c /etc/nginx/waypoint/chat.conf \
 && nginx -t -c /etc/nginx/waypoint/status.conf \
 && rm -rf /run/waypoint-tls

# The per-deployment half of the two origins: `/origins.js` carries the absolute
# URL of the OTHER document, which the client needs to cross shells. It is built
# from the environment at start (the nginx image runs every script in
# /docker-entrypoint.d before exec'ing the command), because the address is a
# deployment fact and a baked-in one is wrong everywhere but the dev laptop.
COPY apps/web/nginx/docker-entrypoint.d/ /docker-entrypoint.d/
RUN chmod +x /docker-entrypoint.d/*.sh

# The default config would answer :80 with an empty html dir if a container ever
# started without a command override. Removing it makes that mistake a failed
# start instead of a page that is 200 and blank.
RUN rm -f /etc/nginx/conf.d/default.conf
EXPOSE 80 443
CMD ["nginx", "-c", "/etc/nginx/waypoint/console.conf", "-g", "daemon off;"]
