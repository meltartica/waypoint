/**
 * Pure helpers for the console connection speed test.
 *
 * Only the browser-to-gateway path is measured; no provider credential or model
 * request is involved.
 */
export const SPEEDTEST_UPLOAD_BYTES = 8 * 1024 * 1024;

/**
 * Cloudflare colo code from a `cf-ray` header (`<hex>-<COLO>`, e.g. `...-SIN`).
 * Null when the request did not come through Cloudflare or the shape is unknown.
 */
export function cfEdgeFromRay(cfRay: string | null | undefined): string | null {
  const ray = cfRay?.trim();
  if (!ray) return null;
  const match = /^[0-9a-f]+-([a-z]{3})$/i.exec(ray);
  return match ? match[1].toUpperCase() : null;
}
