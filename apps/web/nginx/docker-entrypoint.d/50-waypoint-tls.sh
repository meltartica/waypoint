#!/bin/sh
# Generate this container's TLS keypair in RAM before nginx starts.
#
# The key lives only in the tmpfs at /run/waypoint-tls: it is never mounted
# from the host, never persisted in the image layer, and is overwritten on every
# start. The certificate carries SANs for both configured document origins so
# either container validates against the same hostnames. Self-signed, so clients
# are not authenticated by a public CA; run a trusted RSA/ECDSA certificate at an
# external TLS terminator if browser trust is required (keep this container's
# port private then, or the external edge must still offer X25519MLKEM768).
set -eu

tls_dir="${WAYPOINT_TLS_DIR:-/run/waypoint-tls}"
umask 077
mkdir -p "$tls_dir"
chmod 700 "$tls_dir"
rm -f "$tls_dir/privkey.pem" "$tls_dir/fullchain.pem"

host_of() {
  origin="${1%/}"
  case "$origin" in
    *://*) origin="${origin#*://}" ;;
  esac
  origin="${origin%%/*}"
  case "$origin" in
    \[*\]:*) origin="${origin#\[}"; origin="${origin%%\]*}" ;;
    \[*\]) origin="${origin#\[}"; origin="${origin%\]}" ;;
    *:*) origin="${origin%%:*}" ;;
  esac
  [ -n "$origin" ] || origin=localhost
  printf '%s' "$origin"
}

san_of() {
  case "$1" in
    *[!0-9.]*) case "$1" in *:*) printf 'IP:%s' "$1" ;; *) printf 'DNS:%s' "$1" ;; esac ;;
    *) printf 'IP:%s' "$1" ;;
  esac
}

console_host="$(host_of "${CONSOLE_ORIGIN:-http://localhost:3000}")"
chat_host="$(host_of "${CHAT_ORIGIN:-http://localhost:3100}")"
san="$(san_of "$console_host")"
if [ "$chat_host" != "$console_host" ]; then
  san="$san,$(san_of "$chat_host")"
fi

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -sha256 -days 3650 -subj "/CN=$console_host" \
  -addext "subjectAltName=$san" \
  -keyout "$tls_dir/privkey.pem" -out "$tls_dir/fullchain.pem" >/dev/null 2>&1
chmod 600 "$tls_dir/privkey.pem"
chmod 644 "$tls_dir/fullchain.pem"
echo "waypoint-tls: generated ephemeral certificate for $san"
