import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { CrossDocument, HardRedirect, RouteLoading, useAuthVerdict } from "./boot";
import { loginPath } from "@/lib/origins";
import { useMe } from "@/hooks/useApi";
import { canUseConsole } from "@waypoint/types";
import ConsoleLayout from "./components/console-layout";
import { ConsoleBodySkeleton } from "@/components/app-loading-skeleton";
const Login = lazy(() => import("./pages/Login"));
const Setup = lazy(() => import("./pages/Setup"));
const Health = lazy(() => import("./pages/Health"));
const Data = lazy(() => import("./pages/Data"));
const DataCompany = lazy(() => import("./pages/DataCompany"));
const DataModel = lazy(() => import("./pages/DataModel"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const Requests = lazy(() => import("./pages/Requests"));
const Errors = lazy(() => import("./pages/Errors"));
const Providers = lazy(() => import("./pages/Providers"));
const ProviderDetail = lazy(() => import("./pages/ProviderDetail"));
const Settings = lazy(() => import("./pages/Settings"));
const GatewayKeys = lazy(() => import("./pages/GatewayKeys"));
const Mcp = lazy(() => import("./pages/Mcp"));
const Quota = lazy(() => import("./pages/Quota"));
const Models = lazy(() => import("./pages/Models"));
const SpeedTest = lazy(() => import("./pages/SpeedTest"));
const Users = lazy(() => import("./pages/Users"));
const Webhooks = lazy(() => import("./pages/Webhooks"));
const Audit = lazy(() => import("./pages/Audit"));
const Account = lazy(() => import("./pages/Account"));
const Personalization = lazy(() => import("./pages/Personalization"));

const page = (element: React.ReactNode) => (
  <Suspense fallback={<RouteLoading />}>{element}</Suspense>
);

function ConsolePageFallback() {
  const { pathname } = useLocation();
  return <ConsoleBodySkeleton path={pathname.replace(/\/+$/, "") || "/"} />;
}

/* Nested console pages render inside ConsoleLayout, so their chunk fallback is a page body,
 * never a second full shell skeleton. */
const consolePage = (element: React.ReactNode) => (
  <Suspense fallback={<ConsolePageFallback />}>{element}</Suspense>
);

/*
 * The console document (`index.html`).
 *
 * This file used to be `App.tsx` and held BOTH shells in one route table, which
 * meant one bundle: the transcript renderer, the message store and the chat
 * composer were downloaded by everyone who opened an admin form, and vice versa.
 * Chat is its own page now (`chat.html` -> `chat-app.tsx`), on its own ORIGIN
 * (:3100), and this file is everything the console serves, plus the public
 * screens that live on the root document (`/login`, `/setup`, `/status`).
 *
 * The console owns the ROOT of its origin now: `/` is the dashboard, `/providers` is
 * the providers page. The `/console` prefix is gone, because there is no second shell
 * on this origin to disambiguate from - console and chat are separate documents on
 * separate origins, and the deployment puts each on its own hostname. `/console/...`
 * is kept as a redirect so a link captured before the move still lands.
 */
const consoleRoutes = (
  <>
    <Route index element={consolePage(<Dashboard />)} />
    <Route path="providers" element={consolePage(<Providers />)} />
    <Route path="providers/:providerName" element={consolePage(<ProviderDetail />)} />
    <Route path="mcp" element={consolePage(<Mcp />)} />
    <Route path="quota" element={consolePage(<Quota />)} />
    <Route path="speed-test" element={consolePage(<SpeedTest />)} />
    <Route path="requests" element={consolePage(<Requests />)} />
    <Route path="errors" element={consolePage(<Errors />)} />
    <Route path="personalization" element={consolePage(<Personalization />)} />
    <Route path="models" element={consolePage(<Models />)} />
    <Route path="users" element={consolePage(<Users />)} />
    <Route path="webhooks" element={consolePage(<Webhooks />)} />
    <Route path="audit" element={consolePage(<Audit />)} />
    <Route path="settings" element={consolePage(<Settings />)} />
    <Route path="settings/keys" element={consolePage(<GatewayKeys />)} />
    <Route path="account" element={consolePage(<Account />)} />
  </>
);

/*
 * Where a PREVIOUS url lands.
 *
 * The console used to live under `/console`, with the bare paths redirecting onto it.
 * Those have swapped: the bare paths are the real ones, and `/console/...` is what
 * redirects. The two exceptions are Skills and Tasks, which are pages of the CHAT
 * document: on this origin they are not routes at all, so they stay real navigations
 * rather than `<Navigate>`.
 */
const legacyRedirects = (
  <>
    <Route path="/console" element={<Navigate to="/" replace />} />
    <Route path="/console/*" element={<LegacyConsolePath />} />
    <Route path="skills" element={<CrossDocument name="chat" path="/skills" />} />
    <Route path="tasks" element={<CrossDocument name="chat" path="/tasks" />} />
  </>
);

/**
 * A path this document does not serve.
 *
 * `/chat/...` belongs to the OTHER document, and the other document is another
 * ORIGIN, so it is a document load to a full URL; anything else is a typo in
 * this shell and lands on the dashboard.
 */
function ConsoleFallback() {
  const { pathname } = useLocation();
  /*
   * `/chat/...` belongs to the other document. In production that prefix does not
   * exist (chat is an origin of its own), so this only fires in a dev run, where the
   * chat shell really is at `/chat` on this port - and `documentUrl` adds it back.
   */
  if (pathname.startsWith("/chat")) {
    return <CrossDocument name="chat" path={pathname.replace(/^\/chat/, "") || "/"} />;
  }
  return <Navigate to="/" replace />;
}

/**
 * The console is not for every account.
 *
 * A chat-only role holds no console permission, so rendering the shell would hand it a
 * sidebar whose every entry answers 403 - the page would look broken rather than
 * unavailable. It goes to the chat document instead, which is a different origin and
 * therefore a real navigation; the shared parent-domain refresh cookie carries the
 * session across under `AUTH_COOKIE_DOMAIN`.
 */
function RequireConsole({ children }: { children: React.ReactNode }) {
  const verdict = useAuthVerdict();
  const { data: me, isLoading } = useMe({ enabled: verdict === "in" });
  /*
   * One gate covers both the session check and the console permission check: the
   * skeleton is never unmounted between them to remount an identical one.
   */
  if (verdict === "checking" || (verdict === "in" && isLoading)) return <RouteLoading />;
  if (verdict === "out") return <HardRedirect to={loginPath()} />;
  if (!canUseConsole(me?.permissions ?? [])) {
    return <CrossDocument name="chat" path="/" />;
  }
  return <>{children}</>;
}

/**
 * `/console/<page>` from a bookmark captured before the prefix was removed.
 *
 * Strips the segment and redirects, rather than rendering the page at the old address:
 * two live addresses for one page is how a link gets shared, cached and bookmarked and
 * then outlives the decision to move.
 */
function LegacyConsolePath() {
  const { pathname, search } = useLocation();
  const target = pathname.replace(/^\/console/, "") || "/";
  return <Navigate to={`${target}${search}`} replace />;
}

export default function ConsoleApp() {
  return (
    <Routes>
      <Route path="/login" element={page(<Login />)} />
      <Route path="/setup" element={page(<Setup />)} />
      <Route path="/status" element={page(<Health />)} />
      <Route path="/data" element={page(<Data />)} />
      <Route path="/data/:company" element={page(<DataCompany />)} />
      <Route path="/data/:company/:model" element={page(<DataModel />)} />
      {/* Old bookmarks; the public status page has its own standalone document too. */}
      <Route path="/health" element={<Navigate to="/status" replace />} />

      {/*
        The console is the root of this origin. `RequireAuth` wraps the layout, so a
        signed-out visitor to any page gets this origin's own login screen.
      */}
      <Route
        path="/"
        element={
          <RequireConsole>
            <ConsoleLayout />
          </RequireConsole>
        }
      >
        {consoleRoutes}
      </Route>

      {legacyRedirects}

      <Route path="*" element={<ConsoleFallback />} />
    </Routes>
  );
}
