import * as React from "react"
import { providerLabels, providerLogos } from "@/pages/Providers"
import { remoteLogo } from "@/lib/logos"
import { cn } from "@/lib/utils"

/**
 * A provider's mark, in the one treatment the whole app uses.
 *
 * The logo set is flat black artwork lifted from each vendor, which is invisible
 * on a dark surface, so it is inverted there. The `dark:brightness-0 dark:invert`
 * pair forces it to pure white rather than merely flipping its hue: inverting a
 * near-black mark alone would leave it a washed-out grey.
 *
 * Mono artwork cannot carry a brand colour, so the TILE is what stays
 * recognisable: a stable hue derived from the provider's own name, which is the
 * same trick the avatar fallback uses. That makes a card scannable by colour
 * before the label is read, and it means a provider added tomorrow gets a
 * distinct tile instead of another grey square.
 *
 * `ProviderIcon` renders the artwork; `ProviderTile` is the bordered square that
 * holds it in a list.
 */

const TILE_SIZES = {
  sm: "size-6 rounded-md",
  md: "size-9 rounded-lg",
  lg: "size-12 rounded-xl",
} as const

const MARK_SIZES = {
  sm: "size-3.5",
  md: "size-5",
  lg: "size-7",
} as const

export type ProviderIconSize = keyof typeof TILE_SIZES

/**
 * 0-359 from the provider's id. The first characters are the common ending for
 * vendor families (`openai_*`, `google_*`), so every character is folded in and
 * the result is spread over the wheel by the same multiplier the avatar uses.
 */
export function providerHue(provider: string): number {
  let hash = 0
  for (const character of provider) hash = (hash * 31 + character.charCodeAt(0)) % 360
  return (hash * 47) % 360
}

/**
 * The provider's display name, from the catalogue the API serves.
 *
 * Takes either spelling: `lib/provider-catalog.ts` normalises hyphens to
 * underscores inside the lookup, so a URL slug and an API id both resolve.
 */
export function providerLabelFor(provider: string): string {
  return providerLabels[provider] ?? provider
}

export function ProviderIcon({
  urlName,
  size = "md",
  className,
}: {
  /** The URL slug from `toUrlName(provider)`, which is what the logo set is keyed by. */
  urlName: string
  size?: ProviderIconSize
  className?: string
}) {
  /*
   * Bundled first, then the gateway's cached models.dev mark.
   *
   * The bundled assets cover the twelve Waypoint providers and work offline; models.dev covers
   * everyone else the catalogue can show (329 providers), served from our own origin out of a
   * Postgres cache. The initials fallback stays for a provider neither knows about.
   */
  const src = providerLogos[urlName] ?? remoteLogo(urlName)
  /*
   * A remote mark that 404s is not "no artwork" at render time - it is a broken `<img>`, which the
   * browser draws as a torn-page glyph or an empty hole depending on size. models.dev and LobeHub
   * between them cover most providers but not all, so a miss has to become the initials tile, not a
   * broken image. `useState` because a failed load is per-element and must survive re-renders.
   */
  const [failed, setFailed] = React.useState(false)

  if (!src || failed) {
    /*
     * No artwork for this provider. The tile falls back to its initials rather
     * than a generic glyph, which still distinguishes it from its neighbours.
     */
    const initials = urlName
      .split("-")
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0])
      .join("")
      .toUpperCase()

    return (
      <span
        aria-hidden
        className={cn(
          "flex shrink-0 items-center justify-center font-semibold",
          TILE_SIZES[size],
          MARK_SIZES[size],
          className,
        )}
        style={{
          backgroundColor: `oklch(0.42 0.07 ${providerHue(urlName)})`,
          color: `oklch(0.94 0.04 ${providerHue(urlName)})`,
        }}
      >
        {initials || "AI"}
      </span>
    )
  }

  return (
    <img
      src={src}
      alt=""
      aria-hidden
      onError={() => setFailed(true)}
      className={cn("shrink-0 object-contain dark:brightness-0 dark:invert", MARK_SIZES[size], className)}
    />
  )
}

/** One step up, for the bare mark: a logo with no tile has to be bigger to read. */
const BARE_SIZE: Record<ProviderIconSize, ProviderIconSize> = { sm: "md", md: "lg", lg: "lg" }

/**
 * The mark inside its tinted square, or - with `bare` - the mark alone.
 *
 * The tinted tile exists to give mono artwork a stable hue so a list is scannable by
 * colour. On a card that ALREADY has a coloured header (the quota and usage cards) that
 * is a second background behind a logo, which reads as a badge nobody asked for: there
 * the mark stands on its own, one size up, and the card's own surface is the background.
 */
export function ProviderTile({
  urlName,
  size = "md",
  bare = false,
  className,
}: {
  urlName: string
  size?: ProviderIconSize
  /** Logo only: no tile, no tint. */
  bare?: boolean
  className?: string
}) {
  if (bare) {
    return (
      <ProviderIcon
        urlName={urlName}
        size={BARE_SIZE[size]}
        className={cn("shrink-0", className)}
      />
    )
  }

  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden",
        TILE_SIZES[size],
        className,
      )}
      style={{
        backgroundColor: `color-mix(in oklab, oklch(0.48 0.09 ${providerHue(urlName)}) 22%, transparent)`,
      }}
    >
      <ProviderIcon urlName={urlName} size={size} />
    </span>
  )
}

export { providerLabels }
