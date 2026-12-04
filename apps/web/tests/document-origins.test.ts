/*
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
import { alignHost } from "../src/lib/origins";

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
