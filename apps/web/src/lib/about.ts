/**
 * The About dialog's data, and the two derivations it makes from the build
 * manifest.
 *
 * These live outside the component so `bun test` can cover them: the dialog
 * imports `?raw` SVG assets and the icon package, neither of which loads
 * outside Vite, while this module is plain data and pure functions.
 */

export type ModelGroup = {
  company: string
  /** Mark id for the company, or null when nothing resolves for it. */
  mark: string | null
  models: { name: string; mark: string | null }[]
}

/**
 * Only what this instance actually routes. The icon package carries DeepSeek,
 * the Xiaomi MiMo family and GLM; Muse is Meta's, so it takes the Meta mark, and
 * Zhipu takes the package's Zhipu mark rather than the GLM one. The Xiaomi
 * company row has no package icon, so it uses the tile this repo ships.
 *
 * Every row carries a mark: a model with `mark: null` renders as a bare line of
 * text next to rows that have a glyph, which reads as a missing image rather
 * than as a deliberate choice.
 */
export const MODEL_GROUPS: ModelGroup[] = [
  {
    company: "DeepSeek",
    mark: "DeepSeek",
    models: [
      { name: "DeepSeek V4 Flash", mark: "DeepSeek" },
      { name: "DeepSeek V4.1 Flash", mark: "DeepSeek" },
      { name: "DeepSeek V4.1 Flash 1017", mark: "DeepSeek" },
      { name: "DeepSeek V4.1 Flash 1214", mark: "DeepSeek" },
    ],
  },
  {
    company: "Xiaomi",
    mark: "Xiaomi",
    models: [
      { name: "MiMo V2.5", mark: "XiaomiMiMo" },
      { name: "MiMo V2.5 Pro", mark: "XiaomiMiMo" },
      { name: "MiMo V2.6 Flash", mark: "XiaomiMiMo" },
    ],
  },
  {
    company: "Muse",
    mark: "Meta",
    models: [
      { name: "Muse Spark 1.3", mark: "Meta" },
      { name: "Muse Spark 1.2 Contributor", mark: "Meta" },
      { name: "Muse Ember 1.1", mark: "Meta" },
    ],
  },
  {
    company: "Zhipu",
    mark: "Zhipu",
    models: [
      { name: "GLM 5.2", mark: "Zhipu" },
      { name: "GLM 5.3", mark: "Zhipu" },
      { name: "GLM 5.3 Flash", mark: "Zhipu" },
    ],
  },
]

/**
 * A few marks are authored for a different optical size than the 16px default:
 * the Xiaomi tile reads heavy at glyph size, and the MiMo mark is a wide
 * two-line lockup that needs a wider box to stay legible.
 */
export const MARK_SIZES: Record<string, number> = { Xiaomi: 18, XiaomiMiMo: 20 }

/** The box a mark is drawn in: its own size when it has one, else the default. */
export function markSize(mark: string | null, fallback = 16): number {
  return (mark ? MARK_SIZES[mark] : undefined) ?? fallback
}

/**
 * The build date, in the reader's own locale and format. A manifest with no
 * usable timestamp renders `-`: an "Invalid Date" in a facts grid is worse than
 * an admitted gap.
 */
export function formatBuildDate(iso: string, locale?: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "-"
  return date.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" })
}

/**
 * The GitHub profile behind a repository URL, or null for a non-GitHub remote.
 * The About card links the maintainer there and uses the same account's avatar.
 */
export function githubProfileFor(repository: string): string | null {
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)/i.exec(repository.trim())
  return match ? `https://github.com/${match[1]}` : null
}

/** GitHub's account avatar image URL for the repository owner. */
export function githubAvatarFor(repository: string, size = 64): string | null {
  const profile = githubProfileFor(repository)
  return profile ? `${profile}.png?size=${size}` : null
}

/**
 * The commit link. `unknown` is what the build writes when it had no git
 * metadata at all, so the link falls back to the repository root rather than
 * pointing at a commit that does not exist.
 */
export function commitUrlFor(repository: string, sha: string): string {
  return !sha || sha === "unknown" ? repository : `${repository}/commit/${sha}`
}
