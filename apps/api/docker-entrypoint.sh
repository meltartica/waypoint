#!/bin/sh
# Apply the database schema, then start the API.
#
# This repo has no committed prisma/migrations (the directory is gitignored), so
# the schema is applied with `db push` rather than `migrate deploy`. Without this
# a fresh stack would come up against an empty database and every query would
# fail with "relation does not exist".
#
# Set SKIP_DB_PUSH=1 to skip (e.g. when the schema is managed elsewhere).
set -e

if [ "${SKIP_DB_PUSH:-0}" != "1" ]; then
  echo "[entrypoint] applying schema with prisma db push..."
  # Retry: postgres may report healthy just before it accepts connections.
  # Note: Prisma 7's `db push` has no --skip-generate flag (only --config,
  # --schema, --url, --accept-data-loss, --force-reset), so it is not passed.
  i=0
  until bunx prisma db push --accept-data-loss; do
    i=$((i + 1))
    if [ "$i" -ge 10 ]; then
      echo "[entrypoint] prisma db push failed after $i attempts" >&2
      exit 1
    fi
    echo "[entrypoint] push failed (attempt $i); retrying in 3s..."
    sleep 3
  done
  echo "[entrypoint] schema applied."
fi

exec "$@"
