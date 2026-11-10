import { Routes, Route, Navigate } from "react-router-dom"
import { useSelector } from "react-redux"
import type { RootState } from "./store"
import Layout from "./components/Layout"
import ConsoleLayout from "./components/console-layout"
import Dashboard from "./pages/Dashboard"
import Providers from "./pages/Providers"
import ProviderDetail from "./pages/ProviderDetail"
import QuickChat from "./pages/QuickChat"
import Compare from "./pages/Compare"
import Settings from "./pages/Settings"
import GatewayKeys from "./pages/GatewayKeys"
import Login from "./pages/Login"
import Setup from "./pages/Setup"
import Health from "./pages/Health"
import Mcp from "./pages/Mcp"
import Quota from "./pages/Quota"
import Models from "./pages/Models"
import Users from "./pages/Users"
import Webhooks from "./pages/Webhooks"
import Audit from "./pages/Audit"
import Account from "./pages/Account"
import Personalization from "./pages/Personalization"
import Skills from "./pages/Skills"
import Tasks from "./pages/Tasks"

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useSelector((state: RootState) => state.auth.isAuthenticated)
  if (!isAuthenticated) return <Navigate to="/login" replace />
  return <>{children}</>
}

/*
 * The console: Dashboard, Providers, Models, Settings and the rest of the
 * management surface. It is one layout with many children, and the layout
 * (`components/console-layout.tsx`) is the only thing that knows the sidebar
 * exists — that is what keeps `/chat` free to have a sidebar of its own.
 *
 * The console used to live at `/`, with Chat as one page among the rest. Chat
 * then had two sidebars competing for the same edge: the app nav on the left and
 * the conversation list inside the page. Giving the console a name (`/console`)
 * and Chat its own top-level route means each area owns exactly one sidebar,
 * which is the whole point of the split. Chat is no longer a console page.
 */
const consoleRoutes = (
  <>
    <Route index element={<Dashboard />} />
    <Route path="providers" element={<Providers />} />
    <Route path="providers/:providerName" element={<ProviderDetail />} />
    <Route path="compare" element={<Compare />} />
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
)

/*
 * Where an old URL should land.
 *
 * Every console page was reachable at `/providers`, `/settings` and so on
 * because the console WAS the root route. `/` still needs to mean the console
 * (it is what people type, and what the sidebar's logo links to), so the root is
 * the console and the bare child paths below redirect onto their `/console`
 * equivalents. A bookmarked URL therefore resolves, at the cost of one redirect
 * and a changed address bar — which is the honest outcome for a path that has
 * genuinely moved.
 */
const legacyRedirects = (
  <>
    <Route path="providers" element={<Navigate to="/console/providers" replace />} />
    <Route path="compare" element={<Navigate to="/console/compare" replace />} />
    <Route path="mcp" element={<Navigate to="/console/mcp" replace />} />
    <Route path="quota" element={<Navigate to="/console/quota" replace />} />
    <Route path="personalization" element={<Navigate to="/console/personalization" replace />} />
    <Route path="skills" element={<Navigate to="/chat/skills" replace />} />
    <Route path="tasks" element={<Navigate to="/chat/tasks" replace />} />
    <Route path="models" element={<Navigate to="/console/models" replace />} />
    <Route path="users" element={<Navigate to="/console/users" replace />} />
    <Route path="webhooks" element={<Navigate to="/console/webhooks" replace />} />
    <Route path="audit" element={<Navigate to="/console/audit" replace />} />
    <Route path="settings" element={<Navigate to="/console/settings" replace />} />
    <Route path="settings/keys" element={<Navigate to="/console/settings/keys" replace />} />
    <Route path="account" element={<Navigate to="/console/account" replace />} />
  </>
)

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/setup" element={<Setup />} />
      <Route path="/health" element={<Health />} />

      {/*
        Chat is a top-level route, deliberately NOT a child of the console: its
        sidebar is the conversation list rather than the app nav, and nesting it
        under the console layout would put the nav back beside it.
      */}
      <Route
        path="/chat"
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route index element={<QuickChat />} />
        {/*
          Scheduled tasks and Skills live in the chat shell now: they are things
          you reach for while working in a conversation, and the sidebar buttons
          that open them sit beside the conversation list. The pages themselves
          are the console's own components, reused rather than copied.
        */}
        <Route path="tasks" element={<Tasks />} />
        <Route path="skills" element={<Skills />} />
      </Route>

      <Route
        path="/console"
        element={
          <ProtectedRoute>
            <ConsoleLayout />
          </ProtectedRoute>
        }
      >
        {consoleRoutes}
      </Route>

      {legacyRedirects}

      {/*
        The bare root is the console, so `navigate("/")` after signing in (and
        the logo link) keeps working without every caller having to learn the new
        prefix.
      */}
      <Route path="/" element={<Navigate to="/console" replace />} />
      <Route path="*" element={<Navigate to="/console" replace />} />
    </Routes>
  )
}
