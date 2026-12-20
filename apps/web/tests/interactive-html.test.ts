/**
 * An html fence is an app, not a code sample. The renderer must stay sandboxed: scripts run, but the
 * frame cannot reach the dashboard, read cookies, or make a network request.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const markdown = readFileSync("apps/web/src/components/markdown.tsx", "utf8");
const view = readFileSync("apps/web/src/components/interactive-html.tsx", "utf8");
const chat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");

describe("interactive html", () => {
  test("markdown sends a language-html fence to the app renderer", () => {
    expect(markdown).toContain('lang === "html"');
    expect(markdown).toContain("<InteractiveHtml");
  });

  test("the frame is opaque-origin and cannot reach the network", () => {
    expect(view).toContain('sandbox="allow-scripts allow-forms"');
    expect(view).toContain("connect-src 'none'");
    expect(view).toContain("form-action 'none'");
    expect(view).toContain("base-uri 'none'");
    expect(view).toContain("referrerPolicy=\"no-referrer\"");
    expect(view).not.toContain("allow-same-origin");
  });

  test("an html document artifact is previewed, not only downloaded", () => {
    expect(chat).toContain('document.format === "html"');
    expect(chat).toContain('downloadName={`${document.title}.html`}');
  });

  test("expanded preview is a bounded modal, not a full-screen takeover", () => {
    expect(view).toContain('className="h-[85dvh] max-h-[85dvh] grid-rows-[minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-5xl"');
    expect(view).not.toContain("inset-0 top-0 start-0 h-dvh w-full max-w-none");
    expect(view).not.toContain("h-dvh w-full max-w-none");
    expect(view).toContain("absolute top-3 end-3 z-10");
  });
});
