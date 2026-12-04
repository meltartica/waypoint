import { useEffect } from "react"
import { Navigate, useNavigate, useSearchParams } from "react-router-dom"
import { useDispatch } from "react-redux"
import { setTokens } from "@/store/slices/authSlice"
import { useSetupStatus } from "@/hooks/useApi"
import { LoginForm } from "@/components/login-form"
import { homePath } from "@/lib/origins"
import { toast } from "@/lib/notify"
import api from "@/lib/api"

/**
 * A `?redirect=` value this document may honour.
 *
 * Local paths only. The console and chat are separate origins now, so an
 * absolute URL in this parameter would be an open redirect out of the login page
 * of one origin into the other (or anywhere else) - and the destination would be
 * somewhere the visitor never chose. Anything that is not a plain local path
 * falls back to this document's home.
 */
function safeRedirect(value: string | null): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null
  return value
}

/**
 * The sign-in page, in the shape the `login-05` block ships: one centred column, no card.
 *
 * The two things that belong to the PAGE rather than the form live here - the first-run
 * redirect and the SSO ticket exchange - because the form is a presentation component and
 * neither is about the fields it draws.
 */
export default function Login() {
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const { data: setup } = useSetupStatus()
  const [params] = useSearchParams()

  /*
   * Two things can arrive on this URL from the SSO callback, and neither is a token:
   * a `ticket` to exchange, or an `ssoError` to explain. The ticket is single-use and
   * expires in a minute, so a refresh after a successful exchange simply says so rather
   * than signing in twice.
   */
  useEffect(() => {
    const ticket = params.get("ticket")
    const error = params.get("ssoError")
    if (error) {
      toast.error(error)
      return
    }
    if (!ticket) return
    api
      .post("/auth/oidc/exchange", { ticket })
      .then((r) => {
        dispatch(setTokens(r.data.data))
        toast.success("Signed in with SSO")
        navigate(safeRedirect(params.get("redirect")) ?? homePath())
      })
      .catch((err) =>
        toast.error(err.response?.data?.error?.message ?? "That sign-in link has expired. Try again."),
      )
    // Runs once per ticket; the dependency is the ticket itself, not the router object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.get("ticket")])

  // No account yet - the setup screen owns first-run registration.
  if (setup && setup.needsSetup) {
    return <Navigate to="/setup" replace />
  }

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-background p-6 md:p-10">
      <div className="w-full max-w-sm">
        <LoginForm />
      </div>
    </div>
  )
}
