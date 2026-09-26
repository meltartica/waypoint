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
  "opencode-go": opencodeLogo,
}
