/**
 * Built-in plugins: first-party skill bundles that appear in every account's Library.
 *
 * They are code, not rows: the library merges them into the list and install copies their skills
 * without an owner, an edit form, or an install counter to keep in step.
 */
import type { PluginManifest, PluginTheme } from "./plugin-manifest.js";

export interface BuiltinPlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  theme?: PluginTheme;
  ui?: PluginManifest["ui"];
  skills: PluginManifest["skills"];
}

const HTML_RULES = [
  "When the person asks for a game, widget, calculator, dashboard, quiz, or any interactive UI, reply with exactly one fenced block tagged html.",
  "Return a body fragment only. Do not include html, head, or body tags, and do not include external URLs.",
  "Use inline CSS and JavaScript. No imports, no CDN, no network requests.",
  "",
  "The preview already supplies shadcn-like classes. Prefer them over inventing a look:",
  "- layout: stack, row, grid, center, title, subtitle, muted, divider",
  "- surfaces: card, card-header, card-title, card-body, badge",
  "- controls: btn, btn-primary, btn-outline, btn-ghost, input, select, range, kbd",
  "- feedback: progress with a child span, pill, success, danger",
  "",
  "Keep the initial state useful without a click. Use real keyboard support and touch-sized controls.",
].join("\n");

export const BUILTIN_PLUGINS: BuiltinPlugin[] = [
  {
    id: "builtin:ui-playground",
    name: "UI Playground",
    description: "Interactive HTML widgets, forms, calculators and tiny apps in the chat.",
    version: "1.1.0",
    ui: {
      sidebar: [{ label: "UI Playground", icon: "sparkles", page: "playground" }],
      pages: [
        {
          slug: "playground",
          title: "UI Playground",
          description: "Ask for a widget and it renders here, sandboxed and playable.",
          body: [
            "## What this plugin adds",
            "",
            "Ask the chat for a game, calculator, form or dashboard. The answer renders as an interactive preview instead of a wall of code.",
            "",
            "HTML runs in an opaque-origin frame with no network access, so a widget cannot read the app, the session or another page.",
            "",
            "**Preview density:** {{density}}",
            "",
            "Try: *build a pomodoro timer*, *make a tip calculator*, or *turn this table into a bar chart*.",
          ].join("\n"),
        },
      ],
      settings: [
        {
          key: "density",
          label: "Preview density",
          description: "Added to the plugin page and stored with your account.",
          type: "select",
          default: "comfortable",
          options: [
            { label: "Compact", value: "compact" },
            { label: "Comfortable", value: "comfortable" },
            { label: "Spacious", value: "spacious" },
          ],
        },
      ],
    },
    skills: [
      {
        name: "interactive-html",
        description: "Render a game, widget or interactive UI inside the chat.",
        content: `---\nname: interactive-html\ndescription: Render a game, widget or interactive UI inside the chat.\n---\n\n${HTML_RULES}`,
      },
      {
        name: "shadcn-widgets",
        description: "Build polished cards, forms and dashboards with the built-in component classes.",
        content: `---\nname: shadcn-widgets\ndescription: Build polished cards, forms and dashboards with the built-in component classes.\n---\n\n${HTML_RULES}\n\nFor a dashboard, start with a row of metric cards, then one larger card for the main visual. Use the card, card-title, muted and progress classes. Keep every number labelled.`,
      },
    ],
  },
  {
    id: "builtin:game-night",
    name: "Game Night",
    description: "Small browser games that run in chat: tic-tac-toe, memory, snake and more.",
    version: "1.0.0",
    skills: [
      {
        name: "browser-games",
        description: "Build a complete small game as an interactive HTML block.",
        content: `---\nname: browser-games\ndescription: Build a complete small game as an interactive HTML block.\n---\n\n${HTML_RULES}\n\nFor a game: pick the smallest complete rule set, show score and state, add a restart button, and make the keyboard and pointer both work. Do not ask for setup.`,
      },
    ],
  },
  {
    id: "builtin:study-lab",
    name: "Study Lab",
    description: "Flashcards, quizzes and spaced-repetition widgets that run in the chat.",
    version: "1.0.0",
    skills: [
      {
        name: "flashcards-quiz",
        description: "Turn notes into an interactive flashcard or quiz.",
        content: `---\nname: flashcards-quiz\ndescription: Turn notes into an interactive flashcard or quiz.\n---\n\n${HTML_RULES}\n\nBuild a deck with a question side, a reveal action, a score, and a next button. Store the deck in the page's own JavaScript; do not persist it. Keep the wording of the source notes intact.`,
      },
    ],
  },
  {
    id: "builtin:aurora-theme",
    name: "Aurora",
    description: "A cool violet theme with a darker canvas and softer cards.",
    version: "1.0.0",
    theme: {
      background: "#0b0714",
      foreground: "#f5f3ff",
      card: "#171025",
      cardForeground: "#f5f3ff",
      popover: "#171025",
      popoverForeground: "#f5f3ff",
      primary: "#8b5cf6",
      primaryForeground: "#ffffff",
      secondary: "#241a38",
      secondaryForeground: "#f5f3ff",
      muted: "#241a38",
      mutedForeground: "#b4a7d6",
      accent: "#31244a",
      accentForeground: "#f5f3ff",
      border: "#2e2244",
      input: "#2e2244",
      ring: "#8b5cf6",
      sidebar: "#0f0a1c",
      sidebarForeground: "#f5f3ff",
      sidebarPrimary: "#8b5cf6",
      sidebarPrimaryForeground: "#ffffff",
      sidebarAccent: "#241a38",
      sidebarAccentForeground: "#f5f3ff",
      sidebarBorder: "#2e2244",
      sidebarRing: "#8b5cf6",
      radius: "0.9rem",
    },
    skills: [
      {
        name: "aurora-style",
        description: "Keep the Aurora theme's colour and spacing language.",
        content:
          "---\nname: aurora-style\ndescription: Keep the Aurora theme's colour and spacing language.\n---\n\nWhen you make a chart or widget, use the theme's violet primary, soft card surfaces and generous rounded corners. Keep contrast high and avoid adding a second accent colour.",
      },
    ],
  },
  {
    id: "builtin:data-studio",
    name: "Data Studio",
    description: "Interactive charts and explorable data views built with inline SVG or canvas.",
    version: "1.0.0",
    skills: [
      {
        name: "interactive-charts",
        description: "Turn a table of numbers into an interactive chart.",
        content: `---\nname: interactive-charts\ndescription: Turn a table of numbers into an interactive chart.\n---\n\n${HTML_RULES}\n\nUse inline SVG or canvas. Label the axes and the units, show the value on hover or focus, and include a small table fallback. Never invent data; if a value is missing, show a gap.`,
      },
    ],
  },
];

export function findBuiltinPlugin(id: string): BuiltinPlugin | null {
  return BUILTIN_PLUGINS.find((plugin) => plugin.id === id) ?? null;
}

export function builtinManifest(plugin: BuiltinPlugin): PluginManifest {
  return {
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    author: "Waypoint",
    ...(plugin.theme ? { theme: plugin.theme } : {}),
    ...(plugin.ui ? { ui: plugin.ui } : {}),
    skills: plugin.skills,
  };
}
