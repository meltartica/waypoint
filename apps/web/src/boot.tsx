import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { Provider, useSelector } from "react-redux";
import { PersistGate } from "redux-persist/integration/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Skeleton } from "@/components/ui/skeleton";
import { Toaster } from "@/components/ui/sonner";
import { store, persistor, type RootState } from "@/store";
import { queryClient } from "@/lib/query-client";
import { bootSession } from "@/lib/api";
import { declareDocument, devBasename, documentUrl, loginPath, type DocumentName } from "@/lib/origins";
import "@/index.css";
import { requestPersistentStorage } from "@/lib/conversation-cache";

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
  // Ask the browser to keep this origin's cache rather than evicting it under pressure.
  requestPersistentStorage();
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.documentElement.dataset.entering = "true";
    window.setTimeout(() => delete document.documentElement.dataset.entering, 260);
  }
  /*
   * Production mounts each shell at the ROOT of its own origin, so the router has no
   * basename. `bun run dev:web` serves both documents from one port, where only one of
   * them can own `/`, so chat keeps a `/chat` basename there - the same constant
   * `documentUrl` uses for its links, which is why this is not a second spelling of
   * the rule.
   */
  const basename = devBasename(shell);
  ReactDOM.createRoot(document.getElementById("root")!).render(
    /*
     * `next-themes` at the root of BOTH documents, so the class it toggles is the one
     * `index.css` matches (`@custom-variant dark` is `.dark *`). `attribute="class"`
     * plus the `class="dark"` already on <html> means the first paint is dark - the
     * provider only has to keep it right afterwards, which is what stops a light
     * flash on every load for someone who chose dark.
     *
     * Outside `PersistGate`: the theme is not redux state, and waiting for a store
     * rehydration to decide a colour is a flash for no reason.
     */
    <React.StrictMode>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
      <Provider store={store}>
        <PersistGate loading={null} persistor={persistor}>
          <QueryClientProvider client={queryClient}>
            <TooltipProvider>
              <BrowserRouter basename={basename}>
                {element}
                <Toaster />
              </BrowserRouter>
            </TooltipProvider>
          </QueryClientProvider>
        </PersistGate>
      </Provider>
      </ThemeProvider>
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
/**
 * Leave this document for another shell.
 *
 * The two shells are separate origins, so this is a real document load, not a router push. Cover
 * the old paint with the page colour first, then replace after the short fade. Returns a cancel for
 * an effect unmount; callers in an event handler can ignore it.
 */
export function leaveDocument(to: string): () => void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    window.location.replace(to);
    return () => {};
  }
  document.documentElement.dataset.leaving = "true";
  const timer = window.setTimeout(() => window.location.replace(to), 170);
  return () => window.clearTimeout(timer);
}

export function HardRedirect({ to }: { to: string }) {
  React.useEffect(() => leaveDocument(to), [to]);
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

/** Skeleton shown while a lazy route chunk resolves on the sign-in/setup screens. */
function AuthLoadingSkeleton() {
  return (
    <div
      className="flex min-h-svh items-center justify-center bg-background p-6 md:p-10"
      aria-busy="true"
      aria-label="Loading sign in"
    >
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-2">
          <Skeleton className="h-7 w-36" />
          <Skeleton className="h-4 w-60" />
        </div>
        <div className="space-y-4">
          <div className="space-y-2">
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
          <div className="space-y-2">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
      </div>
    </div>
  );
}

/** Skeleton shown while the authenticated shell or a lazy page resolves. */
function AppLoadingSkeleton() {
  return (
    <div
      className="flex min-h-svh w-full bg-background"
      aria-busy="true"
      aria-label="Loading application"
    >
      <aside className="hidden w-64 shrink-0 flex-col gap-3 border-e p-3 md:flex">
        <div className="flex items-center gap-2 px-2 py-1.5">
          <Skeleton className="size-8 rounded-lg" />
          <Skeleton className="h-4 w-28" />
        </div>
        <div className="mt-2 space-y-2">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-2 px-2 py-1.5">
              <Skeleton className="size-4 shrink-0 rounded-sm" />
              <Skeleton className="h-4 w-32" />
            </div>
          ))}
        </div>
        <div className="mt-auto flex items-center gap-2 rounded-md p-2">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-3 w-24 rounded-sm" />
            <Skeleton className="h-2.5 w-32 rounded-sm" />
          </div>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4 lg:px-6">
          <Skeleton className="size-7 rounded-md md:hidden" />
          <Skeleton className="h-5 w-36" />
          <div className="ms-auto flex items-center gap-2">
            <Skeleton className="size-8 rounded-full" />
          </div>
        </header>
        <main className="flex-1 space-y-6 p-4 lg:p-6">
          <div className="flex items-center justify-between gap-3">
            <Skeleton className="h-7 w-44" />
            <Skeleton className="h-9 w-28 rounded-lg" />
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-24 w-full rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-72 w-full rounded-xl" />
        </main>
      </div>
    </div>
  );
}

/** Route-aware skeleton while lazy pages resolve and the session gate checks. */
export function RouteLoading() {
  const path =
    typeof location === "undefined"
      ? ""
      : location.pathname.replace(/\/+$/, "").replace(/^\/chat(?=\/|$)/, "") || "/";
  const authRoute = path === "/login" || path === "/setup";
  return authRoute ? <AuthLoadingSkeleton /> : <AppLoadingSkeleton />;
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
  /*
   * Before deciding anybody is signed out, ask the server once.
   *
   * The two shells are two origins, so a person signed in on the console has no token in
   * chat's `localStorage` and this gate would redirect them to chat's `/login` on the first
   * render - before any request could carry the shared cookie the console's sign-in left. The
   * cookie is HTTP-only, so this server round trip is the only way to find out; it answers in
   * one local call and the result decides between rendering and redirecting.
   *
   * A `null` verdict renders nothing rather than a spinner: the check is a few milliseconds on
   * a LAN and a flash of chrome before a redirect is worse than blank.
   */
  const [verdict, setVerdict] = useState<"checking" | "in" | "out">(
    isAuthenticated ? "in" : "checking",
  );
  useEffect(() => {
    if (isAuthenticated) {
      setVerdict("in");
      return;
    }
    let cancelled = false;
    void bootSession().then((ok) => {
      if (!cancelled) setVerdict(ok ? "in" : "out");
    });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated]);

  if (verdict === "checking") return <RouteLoading />;
  if (verdict === "out") return <HardRedirect to={loginPath()} />;
  return <>{children}</>;
}
