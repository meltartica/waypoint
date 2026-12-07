/**
 * A page's own preview: its `og:image`, title and description, for the chat's hover cards.
 *
 * The cards already show the URL, which tells a reader where a citation goes but not what it is. A
 * thumbnail does that in one glance, and it is the one fact a link cannot carry.
 *
 * Two things this deliberately does:
 *
 *  - **The image is PROXIED, never hotlinked.** `og:image` is a URL the page chose, fetched from the
 *    reader's browser: it would leak their IP and Referer to every site a reply cites, and a dead
 *    image would render as a broken box. Serving the bytes from the gateway also lets the response be
 *    cached once for every reader.
 *  - **Both fetches go through the same address guard as `fetch_url`.** The URL comes from a model's
 *    tool result, so it is untrusted input; without `assertFetchable` a cited link could point at
 *    `postgres:5432` and turn a hover into an internal request.
 *
 * What it does NOT do: render JavaScript (an SPA with no meta tags simply has no preview), or fetch
 * anything until a card is actually opened - the client asks lazily, because a transcript full of
 * links must not become a burst of outbound requests on render.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { logger } from "@waypoint/utils";
import { jwtSecret } from "./auth.js";
import { assertFetchable } from "./web-fetch-guard.js";

/**
 * A hard ceiling on how much HTML a preview will read, not a guess at where the head ends.
 *
 * The preview only ever wants `<head>`, so the reader stops at `</head>` - but "the head is small" is
 * false on the sites people cite most: YouTube's meta tags sit **866 KB** into the document, behind
 * eight hundred kilobytes of inline scripts. A 256 KB prefix missed its `og:image`, its `og:title` and
 * even its `<title>`, so a YouTube link showed no thumbnail, no title and no description.
 */
const MAX_HEAD_BYTES = 1.5 * 1024 * 1024;

/** A thumbnail, not a photograph: the card is 288px wide. */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;

/**
 * A real browser's user agent, not a bot-shaped one.
 *
 * Ordinary CDNs answer `Waypoint-LinkPreview/1.0` with 403 (`mi.com` did, with an Akamai "Access
 * Denied" page), so a perfectly previewable page arrived with no title, no icon and no thumbnail. The
 * request is one public page read with no cookies; identifying as a browser is what lets the page
 * answer at all.
 */
const PREVIEW_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Some hosts reject a browser UA (`facebook.com` answers 400), so the identifying UA is still worth
 * trying. One retry, and only when the first answer was not OK; a 200 page is never fetched twice.
 */
const FALLBACK_UA = "Waypoint-LinkPreview/1.0";

async function fetchWithPreviewUAs(target: string, accept: string): Promise<Response> {
  let last: Response | null = null;
  for (const userAgent of [PREVIEW_UA, FALLBACK_UA]) {
    last = await fetch(target, {
      redirect: "follow",
      headers: { accept, "user-agent": userAgent },
      signal: AbortSignal.timeout(8_000),
    });
    if (last.ok) return last;
    await last.body?.cancel().catch(() => {});
  }
  return last as Response;
}

export interface LinkPreview {
  url: string;
  title: string | null;
  description: string | null;
  /** A signed same-origin path that serves the bytes, or null when the page has no image. */
  image: string | null;
  /** The site's own icon, signed the same way. Falls back to `/favicon.ico`. */
  icon: string | null;
}

/*
 * The image bytes are served to an `<img src>`, which sends no `Authorization` header - the access token
 * lives in memory, not in a cookie. Requiring auth there made every thumbnail a 401 and a broken box,
 * which is exactly what it looked like: the preview existed and no picture appeared.
 *
 * So the URL is SIGNED instead of authenticated: only addresses this gateway has already vetted (and
 * only for an hour) can be fetched through the proxy, and an unauthenticated route cannot be turned into
 * an open image proxy by a stranger who found the URL.
 */
const ASSET_TTL_MS = 60 * 60 * 1000;

function assetSignature(url: string, expires: number): string {
  return createHmac("sha256", jwtSecret()).update(`${url}\n${expires}`).digest("base64url");
}

export function signAsset(url: string): string {
  const expires = Date.now() + ASSET_TTL_MS;
  const query = new URLSearchParams({ url, exp: String(expires), sig: assetSignature(url, expires) });
  return `/link-preview/image?${query.toString()}`;
}

/** The URL a signed asset path names, or null when the signature, the expiry or the path is wrong. */
export function verifyAsset(query: Record<string, string | undefined>): string | null {
  const url = query.url ?? "";
  const exp = Number(query.exp ?? 0);
  const sig = query.sig ?? "";
  if (!url || !sig || !Number.isFinite(exp) || exp < Date.now()) return null;

  const expected = Buffer.from(assetSignature(url, exp));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return url;
}

interface CacheEntry {
  at: number;
  value: LinkPreview;
}

const cache = new Map<string, CacheEntry>();

function remember(key: string, value: LinkPreview): LinkPreview {
  cache.set(key, { at: Date.now(), value });
  // A plain size cap with a reset: the entries are tiny and an unbounded map keyed by URL is a leak.
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return value;
}

/** The first meta tag whose property/name matches, by either `property` or `name`. */
function metaContent(html: string, names: string[]): string | null {
  for (const name of names) {
    const pattern = new RegExp(
      `<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']+)["']`,
      "i",
    );
    const match = pattern.exec(html);
    if (match?.[1]) return decodeEntities(match[1]);
    // `content` before `property` is just as common in hand-written heads.
    const reversed = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${name}["']`,
      "i",
    );
    const other = reversed.exec(html);
    if (other?.[1]) return decodeEntities(other[1]);
  }
  return null;
}

/** The handful of entities a title or description actually contains. */
function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .trim();
}

/**
 * The page's own icon, from its `<link rel="…icon…">`.
 *
 * Read out of the head we already have, so a favicon costs no extra request. `/favicon.ico` is the
 * fallback because most sites have one even when they declare nothing; when even that 404s the card
 * draws the host's monogram instead.
 */
function iconHref(html: string, finalUrl: string): string | null {
  const link = /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]*href=["']([^"']+)["']/i.exec(html)
    ?? /<link[^>]+href=["']([^"']+)["'][^>]*rel=["'][^"']*icon[^"']*["']/i.exec(html);
  try {
    if (link?.[1]) return new URL(decodeEntities(link[1]), finalUrl).toString();
    return new URL("/favicon.ico", finalUrl).toString();
  } catch {
    return null;
  }
}

/** Read the head: stop at `</head>`, or at the ceiling, whichever comes first. */
async function readHead(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder();
  let html = "";
  let total = 0;
  while (total < MAX_HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    html += decoder.decode(value, { stream: true });
    const end = html.toLowerCase().indexOf("</head>");
    if (end !== -1) {
      void reader.cancel().catch(() => {});
      return html.slice(0, end);
    }
  }
  void reader.cancel().catch(() => {});
  return html;
}

/** Read the page up to the size cap, then stop - a preview never needs the whole document. */
async function readCapped(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    total += value.byteLength;
  }
  void reader.cancel().catch(() => {});
  return Buffer.concat(chunks).subarray(0, limit);
}

/**
 * The preview for a URL, or a bare one with no title/image.
 *
 * Never throws: a card with only its host is the correct degradation, and an exception here would be
 * a failed request on a hover.
 */
export async function previewFor(rawUrl: string): Promise<LinkPreview> {
  const empty: LinkPreview = { url: rawUrl, title: null, description: null, image: null, icon: null };

  let target: string;
  try {
    target = await assertFetchable(rawUrl);
  } catch {
    return empty;
  }

  const hit = cache.get(target);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  try {
    const response = await fetchWithPreviewUAs(target, "text/html,application/xhtml+xml");
    if (!response.ok) return remember(target, empty);

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("html")) return remember(target, empty);

    const html = await readHead(response);
    const image = metaContent(html, ["og:image", "og:image:url", "twitter:image", "twitter:image:src"]);
    const title = metaContent(html, ["og:title", "twitter:title"]) ?? /<title>([^<]+)<\/title>/i.exec(html)?.[1] ?? null;
    const description = metaContent(html, ["og:description", "twitter:description", "description"]);

    /*
     * The image is resolved against the FINAL url, not the one asked for: a redirect to a different
     * host is common (http→https, a locale split) and a relative `og:image` would otherwise point at
     * the wrong origin.
     */
    const finalUrl = response.url || target;
    const proxied = await signIfFetchable(image, finalUrl);
    const icon = await signIfFetchable(iconHref(html, finalUrl), finalUrl);

    return remember(target, {
      url: target,
      title: title ? decodeEntities(title).slice(0, 200) : null,
      description: description ? decodeEntities(description).slice(0, 300) : null,
      image: proxied,
      icon,
    });
  } catch (err: any) {
    logger.warn(`link preview for ${target} failed: ${err?.message ?? err}`);
    return remember(target, empty);
  }
}

/** Resolve against the final URL, vet it, and sign it - or null, because a preview is never fatal. */
async function signIfFetchable(candidate: string | null, base: string): Promise<string | null> {
  if (!candidate) return null;
  try {
    const absolute = new URL(candidate, base).toString();
    await assertFetchable(absolute);
    return signAsset(absolute);
  } catch {
    return null;
  }
}

/**
 * The image bytes, for the proxy route.
 *
 * `image/*` only and a hard size cap: this route is the one place the gateway will stream bytes from
 * an address a model found, so it has to be useless for anything but an image.
 */
export async function fetchPreviewImage(rawUrl: string): Promise<{ body: Buffer; contentType: string } | null> {
  let target: string;
  try {
    target = await assertFetchable(rawUrl);
  } catch {
    return null;
  }

  try {
    const response = await fetchWithPreviewUAs(target, "image/*");
    if (!response.ok) return null;

    /*
     * `image/*` normally, but an `.ico`/`.svg`/`.png` served as `application/octet-stream` is common
     * enough among favicons that refusing it would read as "this site has no icon".
     */
    const declared = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const looksLikeImage = /\.(ico|svg|png|jpe?g|webp|gif)$/i.test(new URL(target).pathname);
    const contentType = declared.startsWith("image/")
      ? declared
      : looksLikeImage && declared === "application/octet-stream"
        ? declared
        : "";
    if (!contentType) return null;

    const body = await readCapped(response, MAX_IMAGE_BYTES);
    return body.byteLength > 0 ? { body, contentType } : null;
  } catch {
    return null;
  }
}
