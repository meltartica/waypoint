import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Health from "./pages/Health";
import "./index.css";

/*
 * The standalone status document's entry (`status.html`).
 *
 * It mounts only the Health page: no console shell, router, auth store, redux
 * persist or chat bundle. nginx serves this document at `/` from its own
 * container (status.conf, port 3200), so it remains available when the console
 * container is down. `/api/health` is proxied by that container's nginx.
 */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Health />
  </StrictMode>,
);
