/**
 * Pure HTTP-cache helpers for the public model listing.
 *
 * The listing is identical for every caller and changes only when the model or
 * alias caches are invalidated, so a serialized body can be reused and addressed
 * by a weak ETag (nginx may gzip the representation). No database or Hono types
 * live here, so the comparison rules can be unit tested directly.
 */
import { createHash } from "node:crypto";

/** Revalidation hint for edge caches; the body cache TTL remains 10 s by default. */
export function listingCacheControl(ttlMs: number): string {
  if (!(ttlMs > 0)) return "no-store";
  const maxAge = Math.max(1, Math.floor(ttlMs / 1000));
  return `public, max-age=${maxAge}, stale-while-revalidate=60, stale-if-error=60`;
}

/** Weak ETag over the exact serialized body; gzip/br keep the same validator. */
export function weakEtag(body: string): string {
  return `W/"${createHash("sha256").update(body).digest("base64url")}"`;
}

/** RFC 7232 If-None-Match: comma list, weak comparison, or `*`. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (value: string) => value.trim().replace(/^W\//, "");
  const wanted = strip(etag);
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || strip(value) === wanted;
  });
}
