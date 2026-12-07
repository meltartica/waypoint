//! The plugin manifest is the contract a community repository will host. It must carry at least one
//! skill, reject duplicate names (they collide on the per-user skill slug), and keep the same size
//! ceilings as the skill editor so install cannot create a row the editor would reject.
import { describe, expect, test } from "bun:test";
import { manifestSchema } from "../src/services/plugin-manifest";

const valid = {
  name: "Research toolkit",
  description: "Search-first research.",
  version: "1.0.0",
  author: "you",
  skills: [
    {
      name: "research-brief",
      description: "Turn a question into a brief.",
      content: "---\nname: research-brief\n---\n\nSearch, cite, then write.",
    },
  ],
};

describe("plugin manifests", () => {
  test("accepts the format a community repository can host", () => {
    const parsed = manifestSchema.parse(valid);
    expect(parsed.name).toBe("Research toolkit");
    expect(parsed).toMatchObject({ version: "1.0.0", author: "you" });
    expect(parsed.skills).toHaveLength(1);
  });

  test("rejects a bundle with no skills", () => {
    expect(manifestSchema.safeParse({ ...valid, skills: [] }).success).toBe(false);
  });

  test("rejects duplicate skill names", () => {
    const result = manifestSchema.safeParse({
      ...valid,
      skills: [valid.skills[0], { ...valid.skills[0], name: "Research-Brief" }],
    });
    expect(result.success).toBe(false);
  });

  test("rejects an unknown top-level key instead of silently dropping it", () => {
    expect(manifestSchema.safeParse({ ...valid, mcp: [] }).success).toBe(false);
  });

  test("accepts safe theme tokens and rejects CSS that is not a colour or radius", () => {
    expect(
      manifestSchema.safeParse({
        ...valid,
        theme: { primary: "#8b5cf6", background: "#0b0714", radius: "0.9rem" },
      }).success,
    ).toBe(true);
    expect(manifestSchema.safeParse({ ...valid, theme: { primary: "url(https://x)" } }).success).toBe(false);
    expect(manifestSchema.safeParse({ ...valid, theme: { radius: "1em" } }).success).toBe(false);
  });

  test("accepts presentation-only ui and rejects a sidebar link with no page", () => {
    const ui = {
      sidebar: [{ label: "Playground", icon: "sparkles", page: "playground" }],
      pages: [{ slug: "playground", title: "Playground", description: "", body: "Hello {{density}}" }],
      settings: [
        {
          key: "density",
          label: "Density",
          type: "select",
          default: "comfortable",
          options: [
            { label: "Compact", value: "compact" },
            { label: "Comfortable", value: "comfortable" },
          ],
        },
      ],
    };
    expect(manifestSchema.safeParse({ ...valid, ui }).success).toBe(true);
    expect(
      manifestSchema.safeParse({ ...valid, ui: { ...ui, sidebar: [{ ...ui.sidebar[0], page: "missing" }] } }).success,
    ).toBe(false);
    expect(
      manifestSchema.safeParse({ ...valid, ui: { ...ui, settings: [{ ...ui.settings[0], options: undefined }] } }).success,
    ).toBe(false);
  });

  test("a theme paints the sidebar as well as the page", () => {
    const parsed = manifestSchema.parse({ ...valid, theme: { sidebar: "#0f0a1c", sidebarAccent: "#241a38" } });
    expect(parsed.theme?.sidebar).toBe("#0f0a1c");
    expect(parsed.theme?.sidebarAccent).toBe("#241a38");
  });
});
