/**
 * Provider logo assets, referenced as static Vite imports.
 *
 * These were previously hardcoded as absolute "/src/assets/logo/x.svg" strings
 * in Providers.tsx and add-account-dialog.tsx. That path only exists while the
 * dev server is running — string literals are never processed by Vite, so the
 * files never reach dist/ and the built app got 404s from nginx (logos broken
 * on localhost:3000 while working on localhost:5173).
 *
 * Static imports emit hashed files under /assets/, which resolve correctly in
 * both dev and the Docker image.
 */
import openaiLogo from "@/assets/logo/openai.svg"
import claudeLogo from "@/assets/logo/claude.svg"
import geminiLogo from "@/assets/logo/gemini.svg"
import groqLogo from "@/assets/logo/groq.svg"
import deepseekLogo from "@/assets/logo/deepseek.svg"
import mistralLogo from "@/assets/logo/mistral.svg"
import copilotLogo from "@/assets/logo/githubcopilot.svg"
import codexLogo from "@/assets/logo/codex.svg"
import xiaomiLogo from "@/assets/logo/xiaomi.svg"
import opencodeLogo from "@/assets/logo/opencode.svg"
/*
 * OpenCode Go's mark. The two products are separate accounts (`opencode_zen`, `opencode_go`) and
 * upstream publishes a distinct mark for each - but neither models.dev (`/logos/opencode-go.svg`
 * returns the SAME bytes as `/logos/opencode.svg`), LobeHub (`opencode-go` is not a slug) nor their
 * repository ships one. This file is the seam: drop the real asset in and Go gets its own mark
 * without touching a single call site.
 */
import opencodeGoLogo from "@/assets/logo/opencode-go.svg"

/** Keyed by urlName (see toUrlName in pages/Providers). */
export const providerLogos: Record<string, string> = {
  openai: openaiLogo,
  anthropic: claudeLogo,
  google: geminiLogo,
  groq: groqLogo,
  deepseek: deepseekLogo,
  "deepseek-web": deepseekLogo,
  mistral: mistralLogo,
  "github-copilot": copilotLogo,
  "codex": codexLogo,
  "xiaomi-mimo": xiaomiLogo,
  "opencode-zen": opencodeLogo,
  "opencode-go": opencodeGoLogo,
}

/**
 * The models.dev mark for a provider, served by this gateway.
 *
 * Two sources, in this order:
 *
 * 1. The bundled SVG, for the twelve Waypoint providers. Instant, offline, already in the bundle.
 * 2. `/api/logos/{provider}.svg`, which the API caches in Postgres (one row per provider, filled
 *    from models.dev on first request and again after a price sync). This is what covers every
 *    OTHER provider - models.dev lists 329 of them, and the catalogue shows whatever an account
 *    syncs, so a hardcoded map can never be complete.
 *
 * The path is `/api/logos/...` because that is the prefix nginx proxies; the API mounts the route
 * at `/logos`. A `""` return means no mark is known and the caller should render its own fallback
 * rather than a broken image.
 */
export function remoteLogo(urlName: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(urlName)) return ""
  return `/api/logos/${urlName}.svg`
}

/**
 * What an `<img>` should point at for a provider: the bundled asset when there is one, the cached
 * upstream mark otherwise. `providerLogos` stays the map every caller already uses; this is the
 * lookup that never returns `undefined` for a provider models.dev knows.
 */
export function logoFor(urlName: string): { src: string; remote: boolean } | null {
  const bundled = providerLogos[urlName]
  if (bundled) return { src: bundled, remote: false }
  const remote = remoteLogo(urlName)
  return remote ? { src: remote, remote: true } : null
}
