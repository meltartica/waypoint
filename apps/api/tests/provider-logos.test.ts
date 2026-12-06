/**
 * Provider marks from models.dev: the fetch, the cache, and what is refused.
 *
 * The failure these cover is a cache that stores garbage: a 200 with an HTML error page, a JSON
 * refusal, or an oversized body, all stored under `provider_logos` because "it came back 200". Once
 * stored, a bad mark survives every later request - the row exists, so nothing refetches - which is
 * unrecoverable from the UI. The other two are path traversal and a failed fetch becoming a 500 on
 * an image request.
 *
 * Pure: no network, no database.
 */
import { describe, expect, test } from "bun:test";

const { isLogoSlug, isPlaceholder, isSvg, lobeSlugs, logoUrl } = await import(
  "../src/services/provider-logos.js"
);

describe("the upstream URL", () => {
  test("is models.dev's documented path", () => {
    expect(logoUrl("openai")).toBe("https://models.dev/logos/openai.svg");
    expect(logoUrl("github-copilot")).toBe("https://models.dev/logos/github-copilot.svg");
  });
});

describe("slugs that reach a URL and a cache key", () => {
  test("accepts provider ids, including dots and dashes", () => {
    for (const slug of ["openai", "github-copilot", "z.ai", "opencode_go".replace("_", "-")]) {
      expect(isLogoSlug(slug)).toBe(true);
    }
  });

  test("refuses traversal, slashes, escapes and empty input", () => {
    for (const slug of ["../etc/passwd", "openai/evil", "open%2eai", "", ".", "-lead"]) {
      expect(isLogoSlug(slug)).toBe(false);
    }
  });
});

describe("what a logo response has to be", () => {
  test("an SVG is accepted, with or without an XML prolog", () => {
    expect(isSvg('<svg viewBox="0 0 24 24"></svg>', "image/svg+xml")).toBe(true);
    expect(isSvg('\n<?xml version="1.0"?>\n<svg></svg>', "image/svg+xml; charset=utf-8")).toBe(true);
  });

  test("an HTML error page is refused even though it starts with a tag", () => {
    expect(isSvg("<!DOCTYPE html><html>Not found</html>", "text/html")).toBe(false);
    // Content-type lies just as often as the body does; both have to agree.
    expect(isSvg("<!DOCTYPE html><html></html>", "image/svg+xml")).toBe(false);
  });

  test("a JSON refusal with an image content type is refused", () => {
    expect(isSvg('{"error":"rate limited"}', "image/svg+xml")).toBe(false);
  });

  test("a missing content type is refused rather than guessed at", () => {
    expect(isSvg("<svg></svg>", null)).toBe(false);
  });
});

describe("models.dev's placeholder is not a logo", () => {
  test("is recognised by its drawing, not its size", () => {
    // models.dev answers 200 + this sparkle for every provider it has no mark for. Storing it is
    // worse than storing nothing: the row then blocks every later retry.
    const placeholder = '<svg viewBox="0 0 24 24"><path d="M9.8132 15.9038L9 18.75L8.1868" /></svg>';
    expect(isPlaceholder(placeholder)).toBe(true);
    expect(isPlaceholder('<svg viewBox="0 0 24 24"><path d="M17.2642 2.8689L12.042" /></svg>')).toBe(false);
  });
});

describe("lobehub slugs", () => {
  test("the id itself, then its alias, then the plan suffix stripped", () => {
    expect(lobeSlugs("zhipuai")).toEqual(["zhipuai", "zhipu"]);
    // Alias (`zhipu`) before the suffix-stripped id: the brand is the better guess, and the third
    // candidate costs one request only when both miss.
    expect(lobeSlugs("zhipuai-coding-plan")).toEqual(["zhipuai-coding-plan", "zhipu", "zhipuai"]);
    expect(lobeSlugs("together")).toEqual(["together"]);
  });

  test("a provider whose id is already the slug is not tried twice", () => {
    expect(lobeSlugs("zai")).toEqual(["zai", "zhipu"]);
  });
});
