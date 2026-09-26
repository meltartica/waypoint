import { Routes, Route, Navigate } from "react-router-dom"
import { useSelector } from "react-redux"
import type { RootState } from "./store"
import Layout from "./components/Layout"
import Dashboard from "./pages/Dashboard"
import Providers from "./pages/Providers"
import ProviderDetail from "./pages/ProviderDetail"
import QuickChat from "./pages/QuickChat"
import GatewayKeys from "./pages/GatewayKeys"
import Login from "./pages/Login"
import Setup from "./pages/Setup"
import Health from "./pages/Health"
import Mcp from "./pages/Mcp"
import Quota from "./pages/Quota"
import Models from "./pages/Models"
import Users from "./pages/Users"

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
      <Route path="/health" element={<Health />} />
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
        <Route path="mcp" element={<Mcp />} />
        <Route path="quota" element={<Quota />} />
        <Route path="models" element={<Models />} />
        <Route path="users" element={<Users />} />
        <Route path="settings/keys" element={<GatewayKeys />} />
      </Route>
    </Routes>
  )
}

