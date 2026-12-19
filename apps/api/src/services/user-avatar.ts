/**
 * Server-defined avatars.
 *
 * The browser never invents a letter/colour avatar from the email: every profile
 * response carries an avatar string. A stored custom image (data URI) wins; else
 * the server renders a deterministic SVG monogram so the same user has the same
 * picture across the console and chat shells.
 */
export interface AvatarSource {
  id: string;
  name?: string | null;
  username?: string | null;
  email?: string | null;
  avatar?: string | null;
}

const AVATAR_COLORS = [
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#dc2626",
  "#ea580c",
  "#ca8a04",
  "#16a34a",
  "#0d9488",
  "#0284c7",
  "#4f46e5",
];

function avatarLetter(user: AvatarSource): string {
  const source = user.name?.trim() || user.username?.trim() || user.email?.trim() || "?";
  const first = Array.from(source)[0] ?? "?";
  return first.toUpperCase().replace(/[<>&"']/g, "");
}

function avatarColor(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function generatedAvatar(user: AvatarSource): string {
  const letter = avatarLetter(user);
  const color = avatarColor(user.id);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect width="64" height="64" rx="32" fill="${color}"/>` +
    `<text x="32" y="41" text-anchor="middle" font-family="Inter,Arial,sans-serif" ` +
    `font-size="28" font-weight="600" fill="#ffffff">${letter}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function userAvatar(user: AvatarSource): string {
  const custom = user.avatar?.trim();
  return custom ? custom : generatedAvatar(user);
}
