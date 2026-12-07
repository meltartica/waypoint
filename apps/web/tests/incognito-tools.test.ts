/**
 * Incognito keeps its private transcript, not its hands tied: the same tool switches are sent, and the
 * Tools control is not disabled while private mode is on.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const chat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const incognito = readFileSync("apps/web/src/lib/incognito.ts", "utf8");

describe("incognito tools", () => {
  test("sends the three switches to the incognito route", () => {
    expect(incognito).toContain("webSearch?: boolean");
    expect(incognito).toContain("mcp?: boolean");
    expect(incognito).toContain("python?: boolean");
    expect(chat).toContain("webSearch: useSearch");
    expect(chat).toContain("mcp: useMcp");
    expect(chat).toContain("python: usePython");
  });

  test("does not disable the Tools menu in private mode", () => {
    expect(chat).not.toContain("disabled={incognito}");
    expect(chat).not.toContain("Off in incognito");
  });
});
