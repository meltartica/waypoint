/**
 * `fetch_url`: the address guard, the HTML-to-text step, and the tool result.
 *
 * The guard is the reason this file exists. `fetch_url` is the only gateway tool that
 * makes a request to an address the MODEL chose, from inside the cluster, so "does it
 * refuse `redis:6379`" is a security assertion, not a nicety. The extraction test is the
 * other half: a page that parses to an empty string must be reported as unreadable rather
 * than handed to the model as an empty answer.
 *
 * No network: every case here is a pure function over strings.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isBlockedAddress, isBlockedHostname } from "../src/services/web-fetch-guard.js";
import { pageToToolText, readableHtml, type FetchedPage } from "../src/services/web-fetch.js";

describe("the address guard", () => {
  test("container service names are refused - they are single-label", () => {
    for (const host of ["redis", "postgres", "api", "cap", "searxng", "sandbox-python", "localhost"]) {
      expect(isBlockedHostname(host)).toBe(true);
    }
  });

  test("private, loopback, link-local and CGNAT literals are refused", () => {
    for (const host of [
      "127.0.0.1",
      "127.1.2.3",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
    ]) {
      expect(isBlockedHostname(host)).toBe(true);
    }
  });

  test("IPv6 loopback, unique-local, link-local and IPv4-mapped forms are refused", () => {
    for (const host of ["::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1"]) {
      expect(isBlockedHostname(host)).toBe(true);
    }
  });

  test("suffixes that mean 'this machine' are refused", () => {
    for (const host of ["a.localhost", "printer.local", "metadata.internal", "x.home.arpa"]) {
      expect(isBlockedHostname(host)).toBe(true);
    }
  });

  test("public hosts and public addresses are allowed", () => {
    for (const host of ["example.com", "sub.example.co.uk", "8.8.8.8", "1.1.1.1", "2606:4700::1111"]) {
      expect(isBlockedHostname(host)).toBe(false);
    }
    // A trailing root dot is still the same host.
    expect(isBlockedHostname("Example.COM.")).toBe(false);
  });

  test("the address table itself answers for both families", () => {
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("172.15.255.255")).toBe(false); // just below the private block
    expect(isBlockedAddress("172.32.0.0")).toBe(false); // just above it
    expect(isBlockedAddress("2606:4700::1111")).toBe(false);
    expect(isBlockedAddress("not-an-ip")).toBe(true);
  });
});

describe("HTML to readable text", () => {
  const article = `<!doctype html><html><head><title>The Title</title>
    <script>window.tracker = "do not keep me";</script>
    <style>.x{color:red}</style></head>
    <body>
      <nav><a href="/">Home</a><a href="/about">About</a></nav>
      <article>
        <h1>The Title</h1>
        ${"<p>This is a sentence of the article body, long enough to be worth extracting.</p>".repeat(6)}
      </article>
      <footer>Copyright nobody, all rights reserved.</footer>
    </body></html>`;

  test("the article survives, the chrome does not", () => {
    const { title, text } = readableHtml(article, "https://example.com/post");
    expect(title).toContain("The Title");
    expect(text).toContain("sentence of the article body");
    expect(text).not.toContain("do not keep me");
    expect(text).not.toContain("color:red");
  });

  test("a document Readability cannot parse falls back to its visible text", () => {
    // No <p>, no article: this is the shape Readability declines.
    const html = `<html><head><title>Plain</title></head><body>Just one line of text.</body></html>`;
    const { title, text } = readableHtml(html, "https://example.com/x");
    expect(title).toBe("Plain");
    expect(text).toContain("Just one line of text.");
  });

  test("an empty document yields empty text rather than throwing", () => {
    expect(readableHtml("", "https://example.com").text).toBe("");
    expect(readableHtml("<html></html>", "https://example.com").text).toBe("");
  });
});

describe("the tool result the model reads", () => {
  const base: FetchedPage = {
    url: "https://example.com/a",
    finalUrl: "https://example.com/a",
    title: "A page",
    text: "Body text.",
    truncated: false,
  };

  test("a refusal names the URL and forbids invention", () => {
    const text = pageToToolText({ ...base, text: "", note: "Not a text page (application/pdf)" });
    expect(text).toContain("https://example.com/a");
    expect(text).toContain("application/pdf");
    expect(text).toContain("do not invent");
  });

  test("a page carries its final URL, so a redirect is visible", () => {
    const text = pageToToolText({ ...base, finalUrl: "https://example.com/moved" });
    expect(text).toContain("https://example.com/moved");
    expect(text).toContain("cite the URL");
    expect(text).not.toContain("Excerpt cut here");
  });

  test("a clipped page says it was clipped", () => {
    expect(pageToToolText({ ...base, truncated: true })).toContain("Excerpt cut here");
  });
});

/*
 * Wiring, asserted structurally.
 *
 * `fetch_url` is only useful if the agent loop treats it as the GATEWAY's tool. A tool the
 * gateway advertises but classifies as the client's is the failure this codebase already
 * had once: the model calls it, nothing runs it, the client cannot either, and the turn
 * ends with `finish_reason: tool_calls` and an empty reply. That is invisible to every
 * unit test of the tool itself, so it is checked where the decision is made.
 */
describe("the agent loop treats it as a gateway built-in", () => {
  /*
   * Two files, one decision. The dispatch bodies live in `agent-builtins.ts` and the loop in
   * `mcp-agent.ts` reads `GATEWAY_BUILTIN_NAMES` from it, so partitioning and dispatching cannot
   * drift apart - which is the bug this describe block exists for.
   */
  const agent = readFileSync("apps/api/src/services/mcp-agent.ts", "utf8");
  const builtins = readFileSync("apps/api/src/services/agent-builtins.ts", "utf8");
  const provider = readFileSync("apps/api/src/services/provider.ts", "utf8");

  test("partitioned as a gateway call, beside search and python", () => {
    expect(agent).toContain("GATEWAY_BUILTIN_NAMES.has(call.name)");
    for (const constant of ["WEB_SEARCH_TOOL", "FETCH_URL_TOOL", "PYTHON_TOOL"]) {
      expect(builtins).toContain(`call.name === ${constant}.name`);
    }
  });

  test("dispatched before the MCP lookup", () => {
    const dispatch = agent.indexOf("await gatewayBuiltin(call, args, scope)");
    const mcp = agent.indexOf("await executeMcpTool(");
    expect(dispatch).toBeGreaterThan(-1);
    // Before, or the MCP executor answers "Not an MCP tool name" for it.
    expect(dispatch).toBeLessThan(mcp);
    expect(builtins).toContain("call.name === FETCH_URL_TOOL.name");
  });

  test("advertised on the surface, and counted so the loop continues", () => {
    expect(provider).toContain("FETCH_URL_TOOL as ToolDefinition");
    expect(provider).toContain("wantsFetch");
  });
});
