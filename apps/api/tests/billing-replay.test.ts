/*
 * Money and data-shape invariants.
 *
 * An export is a claim about money and about who did what, so the failures here
 * are silent corruption rather than crashes: a CSV that mis-quotes a field shifts every
 * column after it, and a month window that is inclusive at both ends counts a request
 * twice across two statements.
 */
process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:5432/unused";

import { describe, expect, test } from "bun:test";

const { csvValue, csvRow, monthWindow, monthOf, exportColumns } = await import("../src/services/billing.js");
const { diff, isSecretField } = await import("../src/services/audit.js");
const { replayableBody, REPLAY_BODY_MAX_BYTES } = await import("../src/services/request-replay.js");

describe("CSV escaping", () => {
  test("a comma, a quote and a newline are all quoted, and quotes are doubled", () => {
    expect(csvValue("plain")).toBe("plain");
    expect(csvValue("a,b")).toBe('"a,b"');
    expect(csvValue('say "hi"')).toBe('"say ""hi"""');
    expect(csvValue("line\nbreak")).toBe('"line\nbreak"');
    // Leading or trailing space is quoted too: a spreadsheet trims it otherwise, and an
    // error message that lost its trailing space is a different message.
    expect(csvValue(" padded ")).toBe('" padded "');
  });

  test("a missing value is empty, never the word null", () => {
    expect(csvValue(null)).toBe("");
    expect(csvValue(undefined)).toBe("");
    expect(csvValue(0)).toBe("0");
    expect(csvValue(false)).toBe("false");
  });

  test("column order follows the declared header, so a row cannot shift", () => {
    const columns = ["a", "b", "c"];
    expect(csvRow({ c: 3, a: 1, b: 2 }, columns)).toBe("1,2,3");
    expect(csvRow({ a: 1 }, columns)).toBe("1,,");
  });

  test("the request export declares a stable column list", () => {
    expect(exportColumns("requests")).toContain("cost");
    expect(exportColumns("requests")).toContain("gateway_key_prefix");
    expect(exportColumns("models")).toContain("unpriced");
  });
});

describe("the statement window", () => {
  test("it is half-open, so adjacent months cannot both count a boundary request", () => {
    const august = monthWindow("2026-08")!;
    const september = monthWindow("2026-09")!;
    expect(august.to.getTime()).toBe(september.from.getTime());
    // A request at exactly midnight on the 1st belongs to the NEWER month only.
    expect(august.from.getTime() <= new Date("2026-08-01T00:00:00").getTime()).toBe(true);
    expect(new Date("2026-09-01T00:00:00").getTime() >= september.from.getTime()).toBe(true);
  });

  test("a malformed month is refused rather than silently defaulted", () => {
    expect(monthWindow("2026-13")).toBeNull();
    expect(monthWindow("not-a-month")).toBeNull();
    expect(monthWindow("2026-1")).toBeNull();
  });

  test("monthOf round-trips what the picker sends", () => {
    expect(monthOf(new Date(2026, 8, 15))).toBe("2026-09");
    expect(monthOf(new Date(2026, 11, 1))).toBe("2026-12");
  });
});

describe("audit redaction", () => {
  test("credential-shaped names are redacted and counters are NOT", () => {
    // The first version used a loose "session" substring, which redacted `maxSessions` -
    // a real setting whose change then looked like a credential rotation.
    expect(isSecretField("apiKey")).toBe(true);
    expect(isSecretField("keyHash")).toBe(true);
    expect(isSecretField("sessionCookie")).toBe(true);
    expect(isSecretField("maxSessions")).toBe(false);
    expect(isSecretField("maxOutputTokens")).toBe(false);
  });

  test("a field REMOVED while others change is still recorded", () => {
    // The first version only handled a whole-record delete, so clearing an account's
    // endpoint while renaming it recorded the rename and silently omitted the removal.
    const changes = diff({ nickname: "old", priority: 3 }, { nickname: "new" })!;
    expect(changes.priority).toEqual({ from: 3, to: null });
    expect(changes.nickname).toEqual({ from: "old", to: "new" });
  });

  test("a whole-record delete describes everything that was there", () => {
    const changes = diff({ nickname: "gone", priority: 1 }, null)!;
    expect(Object.keys(changes).sort()).toEqual(["nickname", "priority"]);
    expect(changes.nickname).toEqual({ from: "gone", to: null });
  });

  test("no change at all is null, not an empty object", () => {
    expect(diff({ a: 1 }, { a: 1 })).toBeNull();
  });

  test("a secret's VALUE never appears in a diff", () => {
    const changes = JSON.stringify(diff({ apiKey: "sk-secret" }, { apiKey: "sk-other" }));
    expect(changes).not.toContain("sk-secret");
    expect(changes).not.toContain("sk-other");
    expect(changes).toContain("[redacted]");
  });
});

describe("what a replay may store", () => {
  test("attachments are replaced by a NAMED placeholder, and counted", () => {
    const stash = replayableBody({
      model: "m",
      messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:x" } }] }],
    } as never)!;
    const body = JSON.stringify(stash.body);
    expect(stash.strippedParts).toBe(1);
    // Named rather than dropped: a replay that silently omitted an image would look like
    // the model ignored it.
    expect(body).toContain("omitted from the replay");
    expect(body).not.toContain("data:x");
  });

  test("transport state is not replayable", () => {
    const stash = replayableBody({
      model: "m",
      temperature: 0,
      signal: new AbortController().signal,
      mcp: true,
      webSearch: true,
      callerUserId: "u1",
      messages: [{ role: "user", content: "hi" }],
    } as never)!;
    const body = stash.body as Record<string, unknown>;
    expect(body.signal).toBeUndefined();
    expect(body.mcp).toBeUndefined();
    expect(body.webSearch).toBeUndefined();
    expect(body.callerUserId).toBeUndefined();
  });

  test("an oversized body is stored truncated and flagged, not half-parsed", () => {
    const stash = replayableBody({
      model: "m",
      messages: [{ role: "user", content: "x".repeat(REPLAY_BODY_MAX_BYTES + 100) }],
    } as never)!;
    expect(stash.truncated).toBe(true);
    expect(stash.body.messages).toEqual([]);
  });

  test("a request with no messages has nothing to replay", () => {
    expect(replayableBody({ model: "m", messages: [] } as never)).toBeNull();
  });
});