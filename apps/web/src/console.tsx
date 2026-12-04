import { mountApp } from "./boot";
import ConsoleApp from "./console-app";

/*
 * The console document's entry (`index.html`), served from :3000.
 *
 * The document name is part of the mount because the two shells are two
 * origins: it decides whether a link to `/chat` is a route or a full URL, and
 * which `/login` an expired session lands on. See `lib/origins.ts`.
 */
mountApp(<ConsoleApp />, "console");
