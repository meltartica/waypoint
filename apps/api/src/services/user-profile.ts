/**
 * Login-identifier rules for accounts.
 *
 * Emails still work for sign-in. A username is the shorter handle a person picks
 * for themselves and is matched case-insensitively because it is stored lowercased.
 */
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const USERNAME_MESSAGE =
  "Use 3 to 32 characters: lowercase letters, numbers, dots, dashes or underscores.";

/** Lowercase and validate a chosen handle; null when it does not meet the rules. */
export function normalizeUsername(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return USERNAME_PATTERN.test(normalized) ? normalized : null;
}

/** Resolve what the sign-in form typed into an email or username lookup. */
export function loginLookup(
  identifier: string,
): { email: string } | { username: string } | null {
  const value = identifier.trim().toLowerCase();
  if (!value) return null;
  return value.includes("@") ? { email: value } : { username: value };
}

/** Display label for audit actors: the name they set, then their username, never raw email. */
export function actorDisplayName(user: {
  name?: string | null;
  username?: string | null;
}): string {
  const name = user.name?.trim();
  if (name) return name;
  const username = user.username?.trim();
  if (username) return `@${username}`;
  return "Unknown user";
}
