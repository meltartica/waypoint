#!/bin/sh
# Apply the database schema, then start whatever this container is for.
#
# This repo has no committed prisma/migrations (the directory is gitignored), so
# the schema is applied with `db push` rather than `migrate deploy`. Without this
# a fresh stack would come up against an empty database and every query would
# fail with "relation does not exist".
#
# Two variables, because the schema and the process are now separate concerns:
#
#   SKIP_DB_PUSH=1  this container does not apply the schema; `migrate` did.
#                   Set on every long-lived service, so that `--scale api=3` is
#                   three servers rather than three processes racing to run DDL on
#                   the same database at the same moment.
#   MIGRATE_ONLY=1  apply the schema, then exit 0. This is the `migrate` service:
#                   a one-shot that must finish before anything else starts, so a
#                   schema change and the code that expects it cannot overlap.
set -e

if [ "${SKIP_DB_PUSH:-0}" != "1" ]; then
  echo "[entrypoint] applying schema with prisma db push..."
  # Push against DIRECT_DATABASE_URL when one is set.
  #
  # `db push` applies DDL, and transaction-mode pooling (PgBouncer) hands a
  # connection to a client only for the duration of a transaction, so anything
  # needing session state across statements can break. A push with nothing to
  # change does succeed through the pooler (measured: "already in sync"), so this
  # is not a proven failure - it is removing the risk from the one path that
  # cannot be retried safely, by applying the schema straight to Postgres while
  # the app talks through the pooler. Without a pooler the two URLs are the same
  # and this is a no-op.
  if [ -n "${DIRECT_DATABASE_URL:-}" ]; then
    PUSH_URL="$DIRECT_DATABASE_URL"
  else
    PUSH_URL="$DATABASE_URL"
  fi
  # Retry: postgres may report healthy just before it accepts connections.
  # Note: Prisma 7's `db push` has no --skip-generate flag (only --config,
  # --schema, --url, --accept-data-loss, --force-reset), so it is not passed.
  i=0
  until DATABASE_URL="$PUSH_URL" bunx prisma db push --accept-data-loss; do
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

if [ "${MIGRATE_ONLY:-0}" = "1" ]; then
  echo "[entrypoint] MIGRATE_ONLY=1: schema is up to date, exiting."
  exit 0
fi

exec "$@"
