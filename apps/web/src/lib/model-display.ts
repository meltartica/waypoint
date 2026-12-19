/**
 * Model names ending in "Free" repeat the pricing already shown as a badge.
 * Strip the trailing word for display only, leaving the underlying id untouched.
 */
const FREE_SUFFIX = /\s+free$/i

export function splitFreeName(name: string): { name: string; free: boolean } {
  if (FREE_SUFFIX.test(name)) {
    return { name: name.replace(FREE_SUFFIX, "").trimEnd(), free: true }
  }
  return { name, free: false }
}
