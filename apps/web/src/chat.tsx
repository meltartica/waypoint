import { mountApp } from "./boot";
import ChatApp from "./chat-app";

/*
 * The chat document's entry (`chat.html`), served from :3100.
 *
 * Chat is an origin of its own, so this bundle's storage, session and login page
 * are separate from the console's. Anything it cannot reach on this origin
 * (the console's pages) is a real navigation, resolved through `/origins.js`.
 */
mountApp(<ChatApp />, "chat");
