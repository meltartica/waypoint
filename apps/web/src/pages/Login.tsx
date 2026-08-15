import { useState } from "react"
import { useNavigate, Navigate } from "react-router-dom"
import { useDispatch } from "react-redux"
import { setTokens } from "@/store/slices/authSlice"
import { useLogin, useSetupStatus } from "@/hooks/useApi"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Zap } from "lucide-react"
import { toast } from "sonner"

export default function Login() {
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const login = useLogin()
  const { data: setup } = useSetupStatus()

  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")

  // No account yet — the setup screen owns first-run registration.
  if (setup && setup.needsSetup) {
    return <Navigate to="/setup" replace />
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    login.mutate(
      { email, password },
      {
        onSuccess: (data) => {
          if (data.success) {
            dispatch(setTokens(data.data))
            toast.success("Signed in")
            navigate("/")
          } else {
            toast.error(data.error?.message ?? "Authentication failed")
          }
        },
        onError: (err: any) => {
          toast.error(err.response?.data?.error?.message ?? err.message)
        },
      }
    )
  }

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <Zap className="h-6 w-6" />
          </div>
          <CardTitle className="text-2xl">Waypoint</CardTitle>
          <CardDescription>Sign in to your account</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">Email</label>
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                required
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Password</label>
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                required
              />
            </div>
            <Button type="submit" className="w-full" disabled={login.isPending}>
              {login.isPending ? "Loading..." : "Sign In"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}