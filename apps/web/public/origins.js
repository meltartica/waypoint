/*
 * Where the OTHER document lives, as a plain same-origin script.
 *
 * The console (:3000) and chat (:3100) are two origins, so a link between them
 * is a full URL. Each document still has to know its own origin at runtime:
 * behind a reverse proxy the address is whatever the operator published, and
 * baking `http://localhost:3000` into a bundle ships a link that is wrong on
 * every deployment but the developer's laptop.
 *
 * Empty means "unknown, so stay same-origin": the Vite dev server serves both
 * documents from 5173 and rewrites `/chat`, and a plain `nginx` run without the
 * compose environment has the same shape. `resolve()` in `src/lib/origins.ts`
 * then keeps every cross-shell link relative, which is exactly the old
 * behaviour.
 *
 * THIS FILE IS REPLACED AT CONTAINER START. The image copies it from `public/`,
 * then `docker-entrypoint.d/40-document-origins.sh` rewrites it from
 * `CONSOLE_ORIGIN` / `CHAT_ORIGIN` before nginx boots. Edit the copy in
 * `apps/web/public/`, never the one inside the image.
 */
window.__DOCUMENT_ORIGINS__ = {
  console: "",
  chat: "",
};
