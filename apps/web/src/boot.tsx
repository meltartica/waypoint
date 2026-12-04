import React from "react";
import ReactDOM from "react-dom/client";
import { Provider, useSelector } from "react-redux";
import { PersistGate } from "redux-persist/integration/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { store, persistor, type RootState } from "@/store";
import { queryClient } from "@/lib/query-client";
import { declareDocument, documentUrl, loginPath, type DocumentName } from "@/lib/origins";
import "@/index.css";

/*
/**
 * The shared boot for BOTH documents.
 *
 * There are two pages now, not one: `index.html` (the console) and
 * `chat.html` (chat), each with its own entry module and therefore its own
 * JavaScript runtime. They share this function so the provider stack cannot
 * drift - a page that forgot `PersistGate` would read an empty auth store and
 * bounce to the login screen on every reload, which is the kind of bug that
 * only shows up on one of the two pages.
 *
 * They are also two ORIGINS (`:3000` and `:3100`), which is why the document
 * name is a parameter (`shell`, not `document` - the global is in this scope):
 * `declareDocument` has to run before the first render, or the first cross-shell
 * link renders with the wrong address.
 *
 * What is NOT shared is the route table: each app owns its own (see
 * `console-app.tsx` and `chat-app.tsx`), and neither imports the other's
 * pages. That is the point of the split - opening the console does not download
 * the transcript renderer, and opening chat does not download the admin forms.
 */
export function mountApp(element: React.ReactNode, shell: DocumentName) {
  declareDocument(shell);
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <Provider store={store}>
        <PersistGate loading={null} persistor={persistor}>
          <QueryClientProvider client={queryClient}>
            <TooltipProvider>
              <BrowserRouter>
                {element}
                <Toaster />
              </BrowserRouter>
            </TooltipProvider>
          </QueryClientProvider>
        </PersistGate>
      </Provider>
    </React.StrictMode>,
  );
}

/**
 * Leave the CURRENT document and land on `to` in the OTHER one.
 *
 * Sending a browser to the other page is a document load, not a route change:
 * the two apps are separate bundles on separate origins, so `navigate("/chat")`
 * from inside the console would push a path its own router does not serve and
 * then fight its catch-all. `location.replace` keeps the back button clean (the
 * interrupted page is not worth a history entry).
 *
 * `to` is an absolute URL - build it with `documentUrl()`, which returns a
 * relative path when the other origin is unknown (dev), so this keeps working
 * in a single-origin development run.
 */
export function HardRedirect({ to }: { to: string }) {
  React.useEffect(() => {
    window.location.replace(to);
  }, [to]);
  return null;
}

/**
 * `HardRedirect` for a path that belongs to the other shell.
 *
 * The documents are separate origins, so a path from the chat router answered
 * by the console bundle (or the reverse) is always a real request; this names
 * that intent instead of leaving a bare `/console` string in a route table.
 */
export function CrossDocument({ name, path }: { name: DocumentName; path: string }) {
  return <HardRedirect to={documentUrl(name, path)} />;
}

/**
 * The gate both pages share.
 *
 * A hard redirect to THIS document's `/login` rather than `<Navigate>`: the
 * login page is a route of the shell it protects, on its own origin, so an
 * expired session ends with one document load instead of a client-side route to
 * a path this bundle cannot render. Both origins have a login page, each with
 * its own session - the console's token is not readable from :3100, which is
 * the isolation this split buys.
 */
export function RequireAuth({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useSelector((state: RootState) => state.auth.isAuthenticated);
  if (!isAuthenticated) return <HardRedirect to={loginPath()} />;
  return <>{children}</>;
}
