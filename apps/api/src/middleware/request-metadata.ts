/**
 * Per-request metadata stored on the request log: sanitized headers and a coarse
 * client location.
 *
 * Captured by an app-level middleware and kept in a WeakMap keyed by the raw
 * `Request`, so mounted protocol routers (`requireCaller`/`callerOf`) see the same
 * values as the parent app. The response headers are a promise resolved after the
 * handler returns; buffered request-log rows await it before inserting so the
 * columns are present rather than raced.
 */
import type { Context, Next } from "hono";

export type HeaderMap = Record<string, string>;

export interface RequestMetadata {
  requestHeaders: HeaderMap;
  /** Resolves after the handler returns, with the response headers it produced. */
  responseHeaders: Promise<HeaderMap>;
  clientLocation: string | null;
}

const SECRET_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-api-key",
  "x-goog-api-key",
  "proxy-authorization",
  "set-cookie",
]);
const MAX_HEADERS = 64;
const MAX_HEADER_VALUE = 1024;

/** Plain object of headers, secret values redacted, bounded in count and length. */
export function sanitizeHeaders(headers: Headers): HeaderMap {
  const out: HeaderMap = {};
  let count = 0;
  headers.forEach((value, key) => {
    if (count >= MAX_HEADERS) return;
    const name = key.toLowerCase();
    const safe = SECRET_HEADERS.has(name)
      ? "[redacted]"
      : value.length > MAX_HEADER_VALUE
        ? value.slice(0, MAX_HEADER_VALUE)
        : value;
    out[name] = safe;
    count++;
  });
  return out;
}

/** Normalize a stored Prisma JSON value into a header map. */
export function headerRecord(value: unknown): HeaderMap | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const out: HeaderMap = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function edgeHeader(headers: Headers, names: string[]): string | null {
  for (const name of names) {
    const value = headers.get(name)?.trim();
    if (value) return value;
  }
  return null;
}

/** Coarse location from edge/CDN headers: "City, Region, Country" or null. */
export function clientLocationFromHeaders(headers: Headers): string | null {
  const city = edgeHeader(headers, ["cf-ipcity", "x-vercel-ip-city", "x-city"]);
  const region = edgeHeader(headers, [
    "cf-region",
    "cf-region-code",
    "x-vercel-ip-country-region",
    "x-region",
  ]);
  const country = edgeHeader(headers, ["cf-ipcountry", "x-vercel-ip-country", "x-country-code"]);
  return [city, region, country].filter((part): part is string => Boolean(part)).join(", ") || null;
}

const metadataByRequest = new WeakMap<Request, RequestMetadata>();

export function requestMetadataFor(request: Request): RequestMetadata | null {
  return metadataByRequest.get(request) ?? null;
}

/**
 * App-level middleware. Captures request headers/location before the handler and
 * resolves the response-headers promise after it returns (or rejects, so a failed
 * request never leaves a pending promise in the request-log queue).
 */
export function captureRequestMetadata() {
  return async (c: Context, next: Next) => {
    const requestHeaders = sanitizeHeaders(c.req.raw.headers);
    const clientLocation = clientLocationFromHeaders(c.req.raw.headers);
    let resolveResponse!: (headers: HeaderMap) => void;
    const responseHeaders = new Promise<HeaderMap>((resolve) => {
      resolveResponse = resolve;
    });
    metadataByRequest.set(c.req.raw, { requestHeaders, responseHeaders, clientLocation });

    let captured: HeaderMap = {};
    try {
      await next();
      try {
        if (c.res?.headers) captured = sanitizeHeaders(c.res.headers);
      } catch {
        // Best effort: never let header capture fail a request that succeeded.
      }
    } finally {
      resolveResponse(captured);
    }
  };
}

/** Wait for the response headers, then return only the columns worth storing. */
export async function persistedRequestMetadata(
  requestHeaders: HeaderMap | null | undefined,
  responseHeaders: HeaderMap | Promise<HeaderMap> | null | undefined,
  clientLocation: string | null | undefined,
): Promise<{ requestHeaders?: HeaderMap; responseHeaders?: HeaderMap; clientLocation?: string }> {
  let resolved: HeaderMap | null = null;
  if (responseHeaders) {
    try {
      resolved = (await responseHeaders) ?? null;
    } catch {
      resolved = null;
    }
  }
  return {
    ...(requestHeaders ? { requestHeaders } : {}),
    ...(resolved ? { responseHeaders: resolved } : {}),
    ...(clientLocation ? { clientLocation } : {}),
  };
}

/** Prisma `select` fragment for the stored metadata columns. */
export const requestMetadataSelect = {
  requestHeaders: true,
  responseHeaders: true,
  clientLocation: true,
} as const;

/** Normalize the stored metadata columns for the request-list payload. */
export function requestMetadataFields(row: {
  requestHeaders?: unknown;
  responseHeaders?: unknown;
  clientLocation?: string | null;
}): { requestHeaders: HeaderMap | null; responseHeaders: HeaderMap | null; clientLocation: string | null } {
  return {
    requestHeaders: headerRecord(row.requestHeaders),
    responseHeaders: headerRecord(row.responseHeaders),
    clientLocation: row.clientLocation ?? null,
  };
}
