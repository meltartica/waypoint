import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/components/ui/avatar"
import { cn } from "@/lib/utils"

/**
 * Up to two initials for an identity.
 *
 * The display name wins; the email's local part is the fallback, because an
 * account created before a name was set still has to render as a person rather
 * than as a grey circle.
 */
export function initialsOf(name: string, email?: string): string {
  const trimmed = name.trim()
  const source = trimmed !== "" ? trimmed : (email ?? "").split("@")[0] ?? ""
  const words = source.split(/[\s._-]+/).filter(Boolean)
  const first = words[0]?.[0] ?? ""
  const last = words.length > 1 ? words[words.length - 1]?.[0] ?? "" : ""
  const initials = `${first}${last}`.toUpperCase()
  return initials === "" ? "?" : initials
}

/**
 * A stable hue per identity, so the same person is the same colour every reload
 * and two different people in a list are told apart at a glance. FNV-ish mixing
 * rather than a sum, which would map anagrams onto one colour.
 */
function hueOf(seed: string): number {
  let hash = 0
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) % 360
  }
  return hash
}

/**
 * The one avatar used for the signed-in user.
 *
 * A circle, never a rounded square: the frame is the identity, and a second shape
 * around it (the sidebar and the profile menu each drew one) reads as a badge
 * container that was left behind. Real image when the account has one, otherwise
 * initials generated from the name.
 *
 * The initials carry NO type classes of their own on purpose. `AvatarFallback`
 * already sets the size that matches the avatar (`text-sm`, or `text-xs` at
 * `size="sm"`), and an earlier `text-[11px] font-semibold` override here fought
 * both of those: 32px is the `default` size, so it rendered smaller and heavier
 * than every other avatar in the app, and it ignored the size scale entirely.
 * The per-identity colour is the only thing this component decides.
 */
export function UserAvatar({
  name,
  email,
  src,
  className,
}: {
  name: string
  email?: string
  src?: string
  className?: string
}) {
  const hue = hueOf(name.trim() || email || "waypoint")
  return (
    <Avatar className={cn("size-8", className)}>
      {src ? <AvatarImage src={src} alt={name} /> : null}
      <AvatarFallback
        style={{
          backgroundColor: `oklch(0.42 0.07 ${hue})`,
          color: `oklch(0.94 0.04 ${hue})`,
        }}
      >
        {initialsOf(name, email)}
      </AvatarFallback>
    </Avatar>
  )
}
