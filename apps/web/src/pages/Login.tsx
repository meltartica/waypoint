import { useState } from "react"
import { useNavigate } from "react-router-dom"
import { useDispatch } from "react-redux"
import { setTokens } from "@/store/slices/authSlice"
import { useLogin, useRegister } from "@/hooks/useApi"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Zap } from "lucide-react"
import { toast } from "sonner"

export default function Login() {
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const login = useLogin()
  const register = useRegister()

  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [isRegister, setIsRegister] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    const mutation = isRegister ? register : login
    mutation.mutate(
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
    <div className="flex min-h-screen items-center justify-center">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <Zap className="h-6 w-6" />
          </div>
          <CardTitle className="text-2xl">Waypoint</CardTitle>
          <CardDescription>
            {isRegister ? "Create an account" : "Sign in to your account"}
          </CardDescription>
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
                minLength={8}
              />
            </div>
            <Button
              type="submit"
              className="w-full"
              disabled={login.isPending || register.isPending}
            >
              {login.isPending || register.isPending
                ? "Loading..."
                : isRegister
                ? "Create Account"
                : "Sign In"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => setIsRegister(!isRegister)}
            >
              {isRegister
                ? "Already have an account? Sign in"
                : "Don't have an account? Register"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
