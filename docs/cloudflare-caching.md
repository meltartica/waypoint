# Cloudflare edge cache for `/v1/models`

The origin answers `GET /v1/models` with a weak `ETag`,
`Cache-Control: public, max-age=10, stale-while-revalidate=60, stale-if-error=60`
and `304` on a matching `If-None-Match`. The Cloudflare Cache Rule below is
applied on this deployment; Cloudflare does not edge-cache JSON paths by
default, so the rule is required.

Cache Rule (zone → Rules → Cache Rules):

- **Name:** Waypoint - Cache Public Model Listings
- **Expression:**

  ```
  (http.request.uri.path eq "/v1/models" and http.request.method eq "GET")
  ```

- **Cache eligibility:** Eligible for cache
- **Edge TTL:** Respect origin
- **Browser TTL:** Respect origin (10 s; without this Cloudflare sends max-age=14400)
- **Vary:** default (the API sends `Vary: Accept-Encoding, Origin`)
- **Serve stale content while revalidating:** enabled (the UI toggle
  "Do not serve stale content while updating" stays **OFF**)
- **Origin error page pass-through:** off, so an unreachable origin can use the
  stale entry rather than a Cloudflare 5xx page
- Do not broaden the rule to `/v1/chat/*` or `/mcp/*`.

## Origin-outage fallback

Two layers serve the last good listing when upstream is unavailable:

1. **Cloudflare (full origin outage):** with a cached entry older than 10 s,
   the edge returns `200`, `cf-cache-status: UPDATING` and the previous body
   while it retries the tunnel; the next request after recovery is `HIT`.
2. **nginx page container (API outage while the page container is up):**
   `proxy_cache_path ... waypoint_public` in `common.conf` and the exact
   `location = /v1/models` in `proxies.conf` cache the listing and use
   `proxy_cache_use_stale error timeout invalid_header updating http_500
   http_502 http_503 http_504` with background refresh. A direct request while
   `api` is stopped returns the last good body with
   `X-Waypoint-Cache: STALE` (or `UPDATING`), not 502.

`stale-if-error=60` is also on the response so conditional clients may reuse a
stale body on an origin error inside the 60 s window.

```sh
curl -sI https://waypoint.wincs.dev/v1/models | grep -iE 'cf-cache-status|age|cache-control|etag'
# first request: MISS; repeat within 10 s: HIT, cf-cache-status HIT, age present
```

Then verify conditional origin responses still work:

```sh
ETAG=$(curl -sI https://waypoint.wincs.dev/v1/models | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\r')
curl -s -o /dev/null -D - -H "If-None-Match: $ETAG" https://waypoint.wincs.dev/v1/models | head -1
# 304, or 200 with a new ETag once the 10 s window rolled and Cloudflare revalidated
```
