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
});
