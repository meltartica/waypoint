import { Routes, Route, Navigate } from "react-router-dom"
import { useSelector } from "react-redux"
import type { RootState } from "./store"
import Layout from "./components/Layout"
import Dashboard from "./pages/Dashboard"
import Providers from "./pages/Providers"
import ProviderDetail from "./pages/ProviderDetail"
import Settings from "./pages/Settings"
import QuickChat from "./pages/QuickChat"
import Compression from "./pages/Compression"
import GatewayKeys from "./pages/GatewayKeys"
import TokenUsage from "./pages/TokenUsage"
import Login from "./pages/Login"
import Setup from "./pages/Setup"

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useSelector((state: RootState) => state.auth.isAuthenticated)
  if (!isAuthenticated) return <Navigate to="/login" replace />
  return <>{children}</>
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/setup" element={<Setup />} />
      <Route
        path="/"
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route index element={<Dashboard />} />
        <Route path="providers" element={<Providers />} />
        <Route path="providers/:providerName" element={<ProviderDetail />} />
        <Route path="chat" element={<QuickChat />} />
        <Route path="tokens" element={<TokenUsage />} />
        <Route path="compression" element={<Compression />} />
        <Route path="settings/keys" element={<GatewayKeys />} />
        <Route path="settings" element={<Settings />} />
      </Route>
    </Routes>
  )
}
