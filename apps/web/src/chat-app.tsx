import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { CrossDocument, RequireAuth, RouteLoading } from "./boot";
import Layout from "./components/Layout";
import { ChatPageSkeleton, ChatRouteSkeleton } from "@/components/chat-skeletons";

const Login = lazy(() => import("./pages/Login"));
const QuickChat = lazy(() => import("./pages/QuickChat"));
const Tasks = lazy(() => import("./pages/Tasks"));
const Plugins = lazy(() => import("./pages/Plugins"));
const PluginPage = lazy(() => import("./pages/PluginPage"));
const Skills = lazy(() => import("./pages/Skills"));
const ChatSettings = lazy(() => import("./pages/ChatSettings"));
const ArchivePage = lazy(() => import("./pages/Archive"));

const page = (element: React.ReactNode) => (
  <Suspense fallback={<RouteLoading />}>{element}</Suspense>
);

function ChatPageFallback() {
  const { pathname } = useLocation();
  return pathname === "/" ? <ChatPageSkeleton /> : <ChatRouteSkeleton />;
}

/* Chat pages render inside Layout, so their chunk fallback is a body skeleton, not a
 * second full ChatShellSkeleton. */
const chatPage = (element: React.ReactNode) => (
  <Suspense fallback={<ChatPageFallback />}>{element}</Suspense>
);

/*
 * The chat document (`chat.html`), served from its own origin (:3100).
 *
 * Chat is not a console page and it does not ride in the console's bundle: this
 * entry mounts ONLY the conversation shell, its transcript, and the three pages
 * you reach from the conversation list. Nothing here imports a console page, and
 * nothing in the console app imports one of these, so each document downloads
 * only the code it can actually reach.
 *
 * The two documents share the redux store shape, the API client and the design
 * system, but NOT their localStorage: an origin owns its localStorage. The
 * HTTP-only refresh cookie is shared on the parent domain (`AUTH_COOKIE_DOMAIN`),
 * so signing in on the console lets chat's `bootSession()` renew silently.
 */
function ChatFallback() {
  const { pathname } = useLocation();
  /*
   * `/chat/...` is a URL captured before this shell moved to the root of its origin.
   * It is not a page here any more, so it redirects onto the same path without the
   * segment - which is also what a dev run sends, where chat really is at `/chat`.
   *
   * Anything else is a console path typed on this origin: that belongs to the other
   * document, on the other hostname, and the only way there is a real navigation.
   */
  if (pathname.startsWith("/chat")) {
    return <Navigate to={pathname.replace(/^\/chat/, "") || "/"} replace />;
  }
  return <CrossDocument name="console" path={pathname} />;
}

export default function ChatApp() {
  return (
    <Routes>
      {/*
        This origin's own login page. The console has one too, with its own
        session; a shared session is what the two origins exist to prevent.
        `Login` sends a fresh instance to `/setup`, which is a console page, so
        that path falls through to `ChatFallback` and crosses the origin.
      */}
      <Route path="/login" element={page(<Login />)} />

      {/*
        Chat is its own document with its own shell: its sidebar is the
        conversation list rather than the app nav, so it cannot share the
        console's layout.
      */}
      <Route
        path="/"
        element={
          <RequireAuth>
            <Layout />
          </RequireAuth>
        }
      >
        <Route index element={chatPage(<QuickChat />)} />
        {/*
          Scheduled tasks and Skills live in the chat shell: they are things you
          reach for while working in a conversation, and the sidebar buttons that
          open them sit beside the conversation list.
        */}
        <Route path="tasks" element={chatPage(<Tasks />)} />
        <Route path="archive" element={chatPage(<ArchivePage />)} />
        <Route path="skills" element={chatPage(<Skills />)} />
        <Route path="plugins" element={chatPage(<Plugins />)} />
        <Route path="plugins/:id/:page?" element={chatPage(<PluginPage />)} />
        {/*
          Assistant settings are pages now, one per tab, listed in the chat
          sidebar the way the console lists its sections.
        */}
        <Route path="settings" element={<Navigate to="/settings/instructions" replace />} />
        <Route path="settings/instructions" element={chatPage(<ChatSettings />)} />
        <Route path="settings/memory" element={chatPage(<ChatSettings />)} />
        <Route path="settings/quick-answers" element={chatPage(<ChatSettings />)} />
        <Route path="settings/knowledge" element={chatPage(<ChatSettings />)} />
        <Route path="settings/plugins" element={chatPage(<ChatSettings />)} />
      </Route>

      <Route path="*" element={<ChatFallback />} />
    </Routes>
  );
}
