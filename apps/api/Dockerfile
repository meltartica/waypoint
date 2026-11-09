# ─────────────────────────────────────────────────────────────────────
# Waypoint API
#
# Bun workspace notes that shape this file:
#  - `bun install` creates per-workspace node_modules holding SYMLINKS to the
#    sibling packages (apps/api/node_modules/@waypoint/adapters ->
#    ../../../../packages/adapters), plus symlinks to the hoisted deps. The
#    runner therefore copies BOTH the root and apps/api node_modules, or the
#    compiled API cannot resolve `@waypoint/*` at runtime.
#  - Workspace packages point their "main" at raw TypeScript (src/index.ts), so
#    packages/ must ship in the runner too; Bun transpiles them at startup.
#  - `prisma generate` writes the client into node_modules (no node_modules/.prisma
#    exists in this layout), so it must run before the copy to the runner.
#  - The build is `tsc`, which passes, so the image typechecks as it builds.
#
# Deliberately NOT splitting install into a manifests-only stage: that stage
# omitted files bun install needs and failed with "Cannot find type definition
# file for 'node'". Installing over the real context is slower but correct.
# ─────────────────────────────────────────────────────────────────────
# PINNED, not oven/bun:1. A floating minor tag silently changes the runtime a rebuild
# produces: :1 resolved to 1.4.4 while .bun-version (and therefore CI) pins 1.4.0, so the
# container that runs the code and the runtime that typechecks and tests it were two
# different Bun versions with no file saying so. Keep this tag and .bun-version in step;
# they are the same decision written in two places, and a bump is a deliberate commit to both.
FROM oven/bun:1.4.4 AS base
WORKDIR /app

# ── deps ──
FROM base AS deps
COPY . .
RUN bun install --frozen-lockfile || bun install

# ── build ──
FROM base AS builder
COPY --from=deps /app ./
RUN bunx prisma generate
RUN bun run --filter @waypoint/api build

# ── runner ──
FROM oven/bun:1.4.4 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001

# Both node_modules trees are required: the root holds the hoisted deps and the
# Bun virtual store, while apps/api/node_modules holds the @waypoint symlinks.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/package.json ./apps/api/
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./
COPY --from=builder /app/package.json ./

# Apply the schema on startup (no committed migrations in this repo) then serve.
# CRLF is stripped so the script runs under the image's /bin/sh.
COPY apps/api/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
 && chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 3001
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["bun", "run", "apps/api/dist/index.js"]
