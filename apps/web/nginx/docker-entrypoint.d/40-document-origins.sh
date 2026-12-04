#!/bin/sh
# ─────────────────────────────────────────────────────────────────────
# Write `/origins.js` from the container environment.
#
# The console and chat documents are served from two different origins, and the
# client needs the absolute URL of the other one to cross between them. The
# address is deployment-specific (a port in compose, a domain behind a proxy),
# so it cannot be baked into the bundle and it cannot be a request-time JSON
# call either: a redirect that has to wait for `/api` before it can build a URL
# shows a dead click.
#
# So it is generated here, once, before nginx starts. The nginx image runs every
# `/docker-entrypoint.d/*.sh` in order and then execs the `command`, which for
# this image is the main config to use - so both containers build this file from
# their own environment, and `public/origins.js` (empty values) stays the
# default in dev and in any run without these variables.
#
# Trailing slashes are stripped because the client concatenates a path onto
# these strings: `http://localhost:3100/` + `/chat` would ask for `//chat`, which
# nginx answers with a 301 to a different origin spelling than the one the
# operator configured.
# ─────────────────────────────────────────────────────────────────────
set -eu

target="${ORIGINS_FILE:-/usr/share/nginx/html/origins.js}"

console_origin="${CONSOLE_ORIGIN:-}"
chat_origin="${CHAT_ORIGIN:-}"
console_origin="${console_origin%/}"
chat_origin="${chat_origin%/}"

# `umask` first: the file is served to browsers, and root-owned 600 would have
# nginx answering 403 for it while looking perfectly healthy in a `cat`.
umask 022
cat > "$target" <<EOF
window.__DOCUMENT_ORIGINS__ = {
  console: "${console_origin}",
  chat: "${chat_origin}",
};
EOF

echo "document origins: console=${console_origin:-<same-origin>} chat=${chat_origin:-<same-origin>}"
