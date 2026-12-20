import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  commitUrlFor,
  formatBuildDate,
  githubAvatarFor,
  githubProfileFor,
  markSize,
  MARK_SIZES,
  MODEL_GROUPS,
} from "../src/lib/about.js";

/*
 * The About dialog is the one screen that claims what this build IS, so its data is worth
 * pinning: a model that silently disappears from the list, a row whose mark resolves to
 * nothing, or a date that renders as "Invalid Date" all ship as a quiet lie on the page.
 *
 * The dialog itself cannot be imported here (it pulls `?raw` SVG assets and the icon package,
 * neither of which loads outside Vite), which is why the data and the derivations live in
 * `src/lib/about.ts` and the component only renders them.
 */

const componentSource = readFileSync(
  join(import.meta.dir, "../src/components/about-dialog.tsx"),
  "utf8",
);

/** The body of one of the dialog's mark registries, e.g. `BRAND_ICONS`. */
function registry(name: string): string {
  const start = componentSource.indexOf(`const ${name}`);
  if (start < 0) return "";
  const open = componentSource.indexOf("= {", start);
  const close = componentSource.indexOf("\n}", open);
  return open < 0 || close < 0 ? "" : componentSource.slice(open, close);
}

const REGISTRIES = ["BRAND_ICONS", "BRAND_SVGS", "BRAND_ASSETS", "BRAND_MARKS"].map(registry);

/**
 * A mark is only drawable if the component registers it. The match is token-bounded on
 * purpose: `XiaomiMiMo` must not count as a registration of `Xiaomi`, or a row whose mark was
 * renamed would keep passing while rendering the sparkle fallback.
 */
function isRegistered(mark: string): boolean {
  const escaped = mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const token = new RegExp(`(^|[^\\w.-])${escaped}([^\\w.-]|$)`);
  return REGISTRIES.some((body) => token.test(body));
}

function marksIn(groups: typeof MODEL_GROUPS): string[] {
  return [
    ...new Set(
      groups
        .flatMap((group) => [group.mark, ...group.models.map((model) => model.mark)])
        .filter((mark): mark is string => mark !== null),
    ),
  ].sort();
}

describe("MODEL_GROUPS", () => {
  test("lists the models this instance routes", () => {
    const names = MODEL_GROUPS.flatMap((group) => group.models.map((model) => model.name));
    expect(names).toContain("DeepSeek V4.1 Flash 1017");
    expect(names).toContain("DeepSeek V4.1 Flash 1214");
    expect(names).toContain("Muse Ember 1.1");
    expect(names).toContain("GLM 5.3");
    expect(names).toContain("GLM 5.3 Flash");
  });

  /*
   * A model belongs to the company that makes it. Adding a row to the wrong group is easy to
   * do by hand and impossible to notice in the rendered dialog, because both cards look alike.
   */
  test("files each model under its own company", () => {
    const byCompany = Object.fromEntries(
      MODEL_GROUPS.map((group) => [group.company, group.models.map((model) => model.name)]),
    );
    expect(byCompany.DeepSeek).toContain("DeepSeek V4.1 Flash 1017");
    expect(byCompany.DeepSeek).toContain("DeepSeek V4.1 Flash 1214");
    expect(byCompany.Muse).toContain("Muse Ember 1.1");
    expect(byCompany.Zhipu).toContain("GLM 5.3");
    expect(byCompany.Zhipu).toContain("GLM 5.3 Flash");
    expect(byCompany.Zhipu).not.toContain("DeepSeek V4.1 Flash 1017");
  });

  /*
   * Every row carries a mark. The MiMo rows used to be `null`, which rendered a bare line of
   * text beside rows that had a glyph, and read as a broken image rather than a decision.
   */
  test("every model row has a mark", () => {
    for (const group of MODEL_GROUPS) {
      expect(group.mark).not.toBeNull();
      for (const model of group.models) expect(model.mark).not.toBeNull();
    }
  });

  /* The Xiaomi rows show the MiMo mark; the company tile is for the card header only. */
  test("the Xiaomi models use the MiMo mark, not the company tile", () => {
    const xiaomi = MODEL_GROUPS.find((group) => group.company === "Xiaomi");
    expect(xiaomi?.mark).toBe("Xiaomi");
    for (const model of xiaomi?.models ?? []) expect(model.mark).toBe("XiaomiMiMo");
  });

  /* A repeated company or model name is a duplicate React key, so one of the two never renders. */
  test("company and model names are unique", () => {
    const companies = MODEL_GROUPS.map((group) => group.company);
    expect(new Set(companies).size).toBe(companies.length);
    for (const group of MODEL_GROUPS) {
      const names = group.models.map((model) => model.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  /*
   * This is the guard for the bug that shipped a black logo: a mark id that no registry knows
   * degrades to the sparkle fallback, which looks like a deliberate placeholder and hides the
   * fact that the entry is missing.
   */
  test("every mark is registered in the dialog", () => {
    for (const mark of marksIn(MODEL_GROUPS)) expect(isRegistered(mark)).toBe(true);
  });

  test("the credits' marks are registered too", () => {
    const credits = [...componentSource.matchAll(/mark: "([^"]+)"/g)].map((match) => match[1]);
    expect(credits.length).toBeGreaterThan(0);
    for (const mark of credits) expect(isRegistered(mark)).toBe(true);
  });
});

describe("markSize", () => {
  test("uses a mark's own optical size when it has one", () => {
    expect(markSize("Xiaomi")).toBe(MARK_SIZES.Xiaomi);
    expect(markSize("XiaomiMiMo")).toBe(MARK_SIZES.XiaomiMiMo);
  });

  test("falls back to the default for a mark with no override", () => {
    expect(markSize("DeepSeek")).toBe(16);
    expect(markSize(null)).toBe(16);
    expect(markSize("DeepSeek", 24)).toBe(24);
  });
});

describe("formatBuildDate", () => {
  test("formats a manifest timestamp as a short date", () => {
    expect(formatBuildDate("2026-11-09T12:00:00.000Z", "en-US")).toMatch(/^Nov \d{1,2}, 2026$/);
  });

  /*
   * An unparseable timestamp is a real case: the manifest is generated, so a hand-edited or
   * truncated snapshot reaches this function. "Invalid Date" in a facts grid is worse than an
   * admitted gap.
   */
  test("an unparseable timestamp renders as a dash", () => {
    expect(formatBuildDate("")).toBe("-");
    expect(formatBuildDate("not a date")).toBe("-");
  });
});

describe("githubProfileFor / githubAvatarFor", () => {
  test("derives the maintainer profile and avatar from the repository", () => {
    expect(githubProfileFor("https://github.com/meltartica/waypoint")).toBe(
      "https://github.com/meltartica",
    );
    expect(githubAvatarFor("https://github.com/meltartica/waypoint")).toBe(
      "https://github.com/meltartica.png?size=64",
    );
    expect(githubProfileFor("https://example.com/repo")).toBeNull();
    expect(githubAvatarFor("git@github.com:meltartica/waypoint.git")).toBeNull();
  });

  test("maintainer card links to GitHub with avatar and copies email in place", () => {
    expect(componentSource).toContain("href={profileUrl ?? about.repository}");
    expect(componentSource).toContain("<img src={avatarUrl}");
    expect(componentSource).toContain("function CopyEmailButton");
    expect(componentSource).toContain("navigator.clipboard.writeText(email)");
    expect(componentSource).toContain("event.preventDefault()");
    expect(componentSource).toContain('<ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5">');
    expect(componentSource).not.toContain("mailto:");
    expect(componentSource).toContain("<HoverCard");
    expect(componentSource).toContain("Click to copy email");
    expect(componentSource).not.toContain("title={`Copy ${email}`}");
  });
});

describe("commitUrlFor", () => {
  test("links a known commit to its page", () => {
    expect(commitUrlFor("https://github.com/o/r", "abc1234")).toBe(
      "https://github.com/o/r/commit/abc1234",
    );
  });

  /*
   * `unknown` is what the build writes when it had no git metadata (a source tarball, or the
   * Docker image before `.git` was made available to it). Linking to /commit/unknown would be
   * a 404 dressed up as a link, so the repository root is the honest target.
   */
  test("an unknown or empty sha falls back to the repository root", () => {
    expect(commitUrlFor("https://github.com/o/r", "unknown")).toBe("https://github.com/o/r");
    expect(commitUrlFor("https://github.com/o/r", "")).toBe("https://github.com/o/r");
  });
});
