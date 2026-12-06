import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import ConsoleLayout from "./components/console-layout";
import Dashboard from "./pages/Dashboard";
import Requests from "./pages/Requests";
import Providers from "./pages/Providers";
import ProviderDetail from "./pages/ProviderDetail";
import Settings from "./pages/Settings";
import GatewayKeys from "./pages/GatewayKeys";
import Login from "./pages/Login";
import Setup from "./pages/Setup";
import Health from "./pages/Health";
import Mcp from "./pages/Mcp";
import Quota from "./pages/Quota";
import Models from "./pages/Models";
import Users from "./pages/Users";
import Webhooks from "./pages/Webhooks";
import Audit from "./pages/Audit";
import Account from "./pages/Account";
import Personalization from "./pages/Personalization";
import { CrossDocument, RequireAuth } from "./boot";
import { useMe } from "@/hooks/useApi";
import { canUseConsole } from "@waypoint/types";

/*
 * The console document (`index.html`).
 *
 * This file used to be `App.tsx` and held BOTH shells in one route table, which
 * meant one bundle: the transcript renderer, the message store and the chat
 * composer were downloaded by everyone who opened an admin form, and vice versa.
 * Chat is its own page now (`chat.html` -> `chat-app.tsx`), on its own ORIGIN
 * (:3100), and this file is everything the console serves, plus the public
 * screens that live on the root document (`/login`, `/setup`, `/health`).
 *
 * The console owns the ROOT of its origin now: `/` is the dashboard, `/providers` is
 * the providers page. The `/console` prefix is gone, because there is no second shell
 * on this origin to disambiguate from - console and chat are separate documents on
 * separate origins, and the deployment puts each on its own hostname. `/console/...`
 * is kept as a redirect so a link captured before the move still lands.
 */
const consoleRoutes = (
  <>
    <Route index element={<Dashboard />} />
    <Route path="providers" element={<Providers />} />
    <Route path="providers/:providerName" element={<ProviderDetail />} />
    <Route path="mcp" element={<Mcp />} />
    <Route path="quota" element={<Quota />} />
    {/* The full request log: the dashboard's section is a summary of this page. */}
    <Route path="requests" element={<Requests />} />
    <Route path="personalization" element={<Personalization />} />
    <Route path="models" element={<Models />} />
    <Route path="users" element={<Users />} />
    <Route path="webhooks" element={<Webhooks />} />
    <Route path="audit" element={<Audit />} />
    <Route path="settings" element={<Settings />} />
    <Route path="settings/keys" element={<GatewayKeys />} />
    <Route path="account" element={<Account />} />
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
 * therefore a real navigation, and which has its own sign-in.
 */
function RequireConsole({ children }: { children: React.ReactNode }) {
  const { data: me, isLoading } = useMe();
  if (isLoading) return null;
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
      <Route path="/login" element={<Login />} />
      <Route path="/setup" element={<Setup />} />
      <Route path="/health" element={<Health />} />

      {/*
        The console is the root of this origin. `RequireAuth` wraps the layout, so a
        signed-out visitor to any page gets this origin's own login screen.
      */}
      <Route
        path="/"
        element={
          <RequireAuth>
            <RequireConsole>
              <ConsoleLayout />
            </RequireConsole>
          </RequireAuth>
        }
      >
        {consoleRoutes}
      </Route>

      {legacyRedirects}

      <Route path="*" element={<ConsoleFallback />} />
    </Routes>
  );
}
