/**
 * Request metadata captured for the request log: sanitized headers and a coarse
 * client location, plus the response-headers promise the log writer awaits.
 */
import { describe, expect, test } from "bun:test";
import {
  captureRequestMetadata,
  clientLocationFromHeaders,
  headerRecord,
  requestMetadataFor,
  sanitizeHeaders,
} from "../src/middleware/request-metadata.js";

describe("sanitizeHeaders", () => {
  test("redacts secret headers regardless of case", () => {
    const headers = new Headers({
      Authorization: "Bearer secret",
      Cookie: "session=secret",
      "X-Api-Key": "secret",
      "X-Goog-Api-Key": "secret",
      "Proxy-Authorization": "Basic secret",
      "Set-Cookie": "a=b",
      "User-Agent": "test/1.0",
    });
    const out = sanitizeHeaders(headers);
    for (const name of [
      "authorization",
      "cookie",
      "x-api-key",
      "x-goog-api-key",
      "proxy-authorization",
      "set-cookie",
    ]) {
      expect(out[name]).toBe("[redacted]");
    }
    expect(out["user-agent"]).toBe("test/1.0");
  });

  test("truncates long values and caps header count", () => {
    const longHeaders = new Headers({ "x-long": "a".repeat(2000) });
    expect(sanitizeHeaders(longHeaders)["x-long"].length).toBe(1024);

    const many = new Headers();
    for (let i = 0; i < 80; i++) many.set(`x-header-${i}`, "v");
    expect(Object.keys(sanitizeHeaders(many)).length).toBe(64);
  });
});

describe("clientLocationFromHeaders", () => {
  test("reads Cloudflare, Vercel and generic edge headers", () => {
    expect(
      clientLocationFromHeaders(
        new Headers({ "cf-ipcity": "Tel Aviv", "cf-region": "Central", "cf-ipcountry": "IL" }),
      ),
    ).toBe("Tel Aviv, Central, IL");
    expect(
      clientLocationFromHeaders(
        new Headers({
          "x-vercel-ip-city": "Paris",
          "x-vercel-ip-country-region": "IDF",
          "x-vercel-ip-country": "FR",
        }),
      ),
    ).toBe("Paris, IDF, FR");
    expect(
      clientLocationFromHeaders(new Headers({ "x-city": "Berlin", "x-country-code": "DE" })),
    ).toBe("Berlin, DE");
  });

  test("returns null when no edge headers are present", () => {
    expect(clientLocationFromHeaders(new Headers({ "user-agent": "test" }))).toBeNull();
  });
});

describe("headerRecord", () => {
  test("keeps string entries and drops malformed values", () => {
    expect(headerRecord({ a: "1", b: 2 })).toEqual({ a: "1" });
    expect(headerRecord(null)).toBeNull();
    expect(headerRecord(["a"])).toBeNull();
  });
});

describe("captureRequestMetadata", () => {
  test("resolves response headers after the handler returns", async () => {
    const raw = new Request("http://localhost/v1/chat/completions", {
      headers: { Authorization: "Bearer secret" },
    });
    const ctx = { req: { raw }, res: undefined as Response | undefined };
    await captureRequestMetadata()(ctx as never, async () => {
      ctx.res = new Response("ok", { headers: { "x-upstream": "one", "set-cookie": "s=1" } });
    });
    const metadata = requestMetadataFor(raw)!;
    expect(metadata.requestHeaders.authorization).toBe("[redacted]");
    const responseHeaders = await metadata.responseHeaders;
    expect(responseHeaders["x-upstream"]).toBe("one");
    expect(responseHeaders["set-cookie"]).toBe("[redacted]");
  });

  test("resolves an empty map when the handler throws", async () => {
    const raw = new Request("http://localhost/v1/chat/completions");
    const ctx = { req: { raw } };
    await expect(
      captureRequestMetadata()(ctx as never, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const metadata = requestMetadataFor(raw)!;
    expect(await metadata.responseHeaders).toEqual({});
  });
});
