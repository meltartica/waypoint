/**
 * Hot-path structural rules for the public listing.
 *
 * `/v1/models` is unauthenticated and called by every client on startup; reading
 * the alias row from the database per request was a needless round trip when
 * `aliasIndex()` already caches it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { etagMatches, listingCacheControl, weakEtag } from "../src/services/http-cache.js";

const models = readFileSync("apps/api/src/routes/models.ts", "utf8");

describe("hot-path reads", () => {
  test("the public model listing uses the cached alias index and pre-serialized body", () => {
    expect(models).toContain("aliasIndex()");
    expect(models).not.toContain("getAliases()");
    expect(models).toContain("bodyCache");
    expect(models).toContain("if-none-match");
    expect(models).toContain("Cache-Control");
  });

  test("listing validators are weak and Cache-Control follows the TTL", () => {
    const body = JSON.stringify({ object: "list", data: [] });
    const tag = weakEtag(body);
    expect(tag.startsWith('W/"')).toBe(true);
    expect(weakEtag(body + " ")).not.toBe(tag);
    expect(etagMatches(tag, tag)).toBe(true);
    expect(etagMatches(tag.slice(2), tag)).toBe(true);
    expect(etagMatches(`"other", ${tag}`, tag)).toBe(true);
    expect(etagMatches("*", tag)).toBe(true);
    expect(etagMatches('"other"', tag)).toBe(false);
    expect(etagMatches(undefined, tag)).toBe(false);
    expect(listingCacheControl(0)).toBe("no-store");
    expect(listingCacheControl(10_000)).toBe(
      "public, max-age=10, stale-while-revalidate=60, stale-if-error=60",
    );
  });
});
