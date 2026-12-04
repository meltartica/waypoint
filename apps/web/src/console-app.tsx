import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import ConsoleLayout from "./components/console-layout";
import Dashboard from "./pages/Dashboard";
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
 * The console still lives at `/console`, and every bare legacy path still
 * redirects onto it, so bookmarks keep working.
 */
const consoleRoutes = (
  <>
    <Route index element={<Dashboard />} />
    <Route path="providers" element={<Providers />} />
    <Route path="providers/:providerName" element={<ProviderDetail />} />
    <Route path="mcp" element={<Mcp />} />
    <Route path="quota" element={<Quota />} />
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
 * Where an old URL should land.
 *
 * Every console page was reachable at `/providers`, `/settings` and so on
 * because the console WAS the root route. `/` still means the console (it is
 * what people type, and what both sidebars' logos link to), so the root is the
 * console and the bare child paths below redirect onto their `/console`
 * equivalents. A bookmarked URL therefore resolves, at the cost of one redirect
 * and a changed address bar, which is the honest outcome for a path that has
 * genuinely moved.
 */
const legacyRedirects = (
  <>
    <Route path="providers" element={<Navigate to="/console/providers" replace />} />
    <Route path="mcp" element={<Navigate to="/console/mcp" replace />} />
    <Route path="quota" element={<Navigate to="/console/quota" replace />} />
    <Route path="personalization" element={<Navigate to="/console/personalization" replace />} />
    {/*
      Skills and Tasks are pages of the CHAT document, which is a separate origin
      now: a bare `/chat/skills` on this origin is not a route and not even a
      document, so these two are real navigations rather than `<Navigate>`.
    */}
    <Route path="skills" element={<CrossDocument name="chat" path="/chat/skills" />} />
    <Route path="tasks" element={<CrossDocument name="chat" path="/chat/tasks" />} />
    <Route path="models" element={<Navigate to="/console/models" replace />} />
    <Route path="users" element={<Navigate to="/console/users" replace />} />
    <Route path="webhooks" element={<Navigate to="/console/webhooks" replace />} />
    <Route path="audit" element={<Navigate to="/console/audit" replace />} />
    <Route path="settings" element={<Navigate to="/console/settings" replace />} />
    <Route path="settings/keys" element={<Navigate to="/console/settings/keys" replace />} />
    <Route path="account" element={<Navigate to="/console/account" replace />} />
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
  if (pathname.startsWith("/chat")) {
    return <CrossDocument name="chat" path={pathname} />;
  }
  return <Navigate to="/console" replace />;
}

export default function ConsoleApp() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/setup" element={<Setup />} />
      <Route path="/health" element={<Health />} />

      <Route
        path="/console"
        element={
          <RequireAuth>
            <ConsoleLayout />
          </RequireAuth>
        }
      >
        {consoleRoutes}
      </Route>

      {legacyRedirects}

      {/*
        The bare root is the console, so `navigate("/")` after signing in (and
        the logo link) keeps working without every caller having to learn the
        prefix.
      */}
      <Route path="/" element={<Navigate to="/console" replace />} />
      <Route path="*" element={<ConsoleFallback />} />
    </Routes>
  );
}
