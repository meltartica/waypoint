/** The JSON a community plugin repository hosts and a person pastes into the New plugin dialog. */
import { z } from "zod";

const color = z
  .string()
  .trim()
  .regex(/^(#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([^)]*\))$/i, "Use a hex, rgb() or hsl() colour.");

// The shell's own sidebar reads `--sidebar`, while an older token set still
// defines `--sidebar-background`; a plugin that sets `sidebar` paints both.
const themeSchema = z
  .object({
    background: color.optional(),
    foreground: color.optional(),
    card: color.optional(),
    cardForeground: color.optional(),
    popover: color.optional(),
    popoverForeground: color.optional(),
    primary: color.optional(),
    primaryForeground: color.optional(),
    secondary: color.optional(),
    secondaryForeground: color.optional(),
    muted: color.optional(),
    mutedForeground: color.optional(),
    accent: color.optional(),
    accentForeground: color.optional(),
    border: color.optional(),
    input: color.optional(),
    ring: color.optional(),
    sidebar: color.optional(),
    sidebarForeground: color.optional(),
    sidebarPrimary: color.optional(),
    sidebarPrimaryForeground: color.optional(),
    sidebarAccent: color.optional(),
    sidebarAccentForeground: color.optional(),
    sidebarBorder: color.optional(),
    sidebarRing: color.optional(),
    radius: z.string().trim().regex(/^\d+(?:\.\d+)?(?:px|rem)$/, "Use a px or rem radius.").optional(),
  })
  .strict();

const skillSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(1_000).optional().default(""),
    content: z.string().trim().min(1).max(200_000),
  })
  .strict();

/**
 * A plugin may add presentation, never code. Pages are Markdown rendered by the
 * app (an html fence still goes through the sandboxed iframe), sidebar entries
 * point at one of those pages, and settings are typed values stored per person.
 */
export const PLUGIN_ICONS = [
  "sparkles",
  "wand",
  "gamepad",
  "book",
  "chart",
  "timer",
  "target",
  "music",
  "camera",
  "leaf",
  "moon",
  "sun",
  "star",
  "flag",
  "compass",
  "puzzle",
] as const;

const pageSlug = z
  .string()
  .trim()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, "Use a lowercase slug (letters, digits, hyphen).");

const pageSchema = z
  .object({
    slug: pageSlug,
    title: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional().default(""),
    body: z.string().trim().min(1).max(20_000),
  })
  .strict();

const sidebarSchema = z
  .object({
    label: z.string().trim().min(1).max(40),
    icon: z.enum(PLUGIN_ICONS).default("puzzle"),
    page: pageSlug,
  })
  .strict();

const settingSchema = z
  .object({
    key: z.string().trim().regex(/^[a-z][a-z0-9-]{0,39}$/, "Use a lowercase setting key."),
    label: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional().default(""),
    type: z.enum(["toggle", "text", "select"]),
    default: z.union([z.boolean(), z.string().trim().max(200)]).optional(),
    options: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(60),
            value: z.string().trim().min(1).max(60),
          })
          .strict(),
      )
      .min(2)
      .max(12)
      .optional(),
  })
  .strict();

const uiSchema = z
  .object({
    sidebar: z.array(sidebarSchema).max(5).optional().default([]),
    pages: z.array(pageSchema).max(5).optional().default([]),
    settings: z.array(settingSchema).max(10).optional().default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const pageSlugs = new Set<string>();
    value.pages.forEach((page, index) => {
      if (pageSlugs.has(page.slug)) {
        ctx.addIssue({ code: "custom", message: `Duplicate page slug: ${page.slug}`, path: ["pages", index, "slug"] });
      }
      pageSlugs.add(page.slug);
    });
    value.sidebar.forEach((item, index) => {
      if (!pageSlugs.has(item.page)) {
        ctx.addIssue({ code: "custom", message: `Sidebar page not found: ${item.page}`, path: ["sidebar", index, "page"] });
      }
    });
    const settingKeys = new Set<string>();
    value.settings.forEach((setting, index) => {
      if (settingKeys.has(setting.key)) {
        ctx.addIssue({ code: "custom", message: `Duplicate setting key: ${setting.key}`, path: ["settings", index, "key"] });
      }
      settingKeys.add(setting.key);
      if (setting.type === "select") {
        const options = setting.options ?? [];
        if (options.length < 2) {
          ctx.addIssue({ code: "custom", message: "A select setting needs at least two options.", path: ["settings", index, "options"] });
        }
        if (typeof setting.default === "string" && !options.some((option) => option.value === setting.default)) {
          ctx.addIssue({ code: "custom", message: "The select default must be one of its options.", path: ["settings", index, "default"] });
        }
      } else if (setting.options?.length) {
        ctx.addIssue({ code: "custom", message: "Only a select setting can declare options.", path: ["settings", index, "options"] });
      }
      if (setting.type === "toggle" && setting.default !== undefined && typeof setting.default !== "boolean") {
        ctx.addIssue({ code: "custom", message: "A toggle default must be true or false.", path: ["settings", index, "default"] });
      }
      if (setting.type === "text" && setting.default !== undefined && typeof setting.default !== "string") {
        ctx.addIssue({ code: "custom", message: "A text default must be a string.", path: ["settings", index, "default"] });
      }
    });
  });

export const manifestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2_000).optional().default(""),
    version: z.string().trim().min(1).max(40).optional().default("1.0.0"),
    author: z.string().trim().max(120).optional(),
    homepage: z.string().trim().max(500).optional(),
    theme: themeSchema.optional(),
    ui: uiSchema.optional(),
    skills: z.array(skillSchema).min(1).max(50),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.skills.forEach((skill, index) => {
      const key = skill.name.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate skill name: ${skill.name}`,
          path: ["skills", index, "name"],
        });
      }
      seen.add(key);
    });
  });

export type PluginManifest = z.infer<typeof manifestSchema>;
export type PluginTheme = z.infer<typeof themeSchema>;
export type PluginUi = z.infer<typeof uiSchema>;
export type PluginPage = z.infer<typeof pageSchema>;
export type PluginSetting = z.infer<typeof settingSchema>;
