/**
 * The cross-shell link is a URL, and a URL carries a hostname.
 *
 * `localhost` and `127.0.0.1` are two origins to a browser, exactly like two
 * ports are. So an operator who configures `CONSOLE_ORIGIN=http://localhost:3000`
 * but browses `127.0.0.1:3100` would cross into a console with a different
 * localStorage, find no session and appear signed out - the split would look
 * broken on the one machine it is developed on. `alignHost` rewrites only the
 * loopback spellings; a real domain is left alone, because only the operator
 * knows how those two hosts relate.
 */
import { describe, expect, test } from "bun:test";
import { alignHost, siblingOrigin } from "../src/lib/origins";

describe("alignHost", () => {
  test("follows the viewer between the loopback spellings", () => {
    expect(alignHost("http://localhost:3000", "127.0.0.1")).toBe("http://127.0.0.1:3000");
    expect(alignHost("http://127.0.0.1:3100", "localhost")).toBe("http://localhost:3100");
    expect(alignHost("http://[::1]:3100", "localhost")).toBe("http://localhost:3100");
  });

  test("leaves a configured origin alone when the host already matches", () => {
    expect(alignHost("http://localhost:3000", "localhost")).toBe("http://localhost:3000");
    expect(alignHost("https://waypoint.example.com", "waypoint.example.com")).toBe(
      "https://waypoint.example.com",
    );
  });

  test("never rewrites a hostname it was not told to rewrite", () => {
    // Two real hosts are the operator's decision, not ours: a gateway behind a
    // proxy may serve chat on a domain the console page cannot guess.
    expect(alignHost("http://localhost:3000", "waypoint.example.com")).toBe(
      "http://localhost:3000",
    );
    expect(alignHost("https://chat.example.com", "localhost")).toBe("https://chat.example.com");
  });

  test("passes through what is not a URL and what is empty", () => {
    expect(alignHost("")).toBe("");
    expect(alignHost("/chat", "localhost")).toBe("/chat");
  });
});

/*
 * The sibling subdomain rule.
 *
 * docker compose bakes `http://localhost:3000` / `:3100` in as the DEFAULT for
 * `CONSOLE_ORIGIN` / `CHAT_ORIGIN`. A deployment that never overrides them would
 * otherwise send every cross-shell link to the visitor's own loopback, which is the
 * failure this rule exists to prevent: the two hostnames of one deployment differ only
 * in their first label, so the browser can derive the other one itself.
 */
describe("siblingOrigin", () => {
  const here = (hostname: string, protocol = "https:", port = "") => ({ hostname, protocol, port });

  test("swaps the labels this app actually uses, keeping scheme and domain", () => {
    // The deployment this rule exists for: the dashboard is `waypoint.<domain>`, not
    // `console.<domain>`, so deriving `console.wincs.dev` from `chat.wincs.dev` would
    // produce a hostname that answers nothing.
    expect(siblingOrigin("console", here("chat.wincs.dev"))).toBe("https://waypoint.wincs.dev");
    expect(siblingOrigin("chat", here("waypoint.wincs.dev"))).toBe("https://chat.wincs.dev");
  });

  test("a console.<domain> deployment still derives its chat host", () => {
    expect(siblingOrigin("chat", here("console.wincs.dev"))).toBe("https://chat.wincs.dev");
  });

  test("keeps a port when there is one", () => {
    expect(siblingOrigin("chat", here("console.example.com", "http:", "8080"))).toBe(
      "http://chat.example.com:8080",
    );
  });

  test("nothing is derived from a host that does not carry the convention", () => {
    // A bare domain, an IP, localhost, and a dashboard on its own label all have no
    // sibling to guess - the operator's configured origin has to answer.
    expect(siblingOrigin("console", here("localhost", "http:", "3100"))).toBe("");
    expect(siblingOrigin("console", here("192.168.1.10", "http:", "3100"))).toBe("");
    expect(siblingOrigin("console", here("example.com"))).toBe("");
    expect(siblingOrigin("console", here("gw.example.com"))).toBe("");
  });

  test("the label has to be one this app uses, not merely the first", () => {
    expect(siblingOrigin("console", here("app.example.com"))).toBe("");
  });
});
