import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { useDispatch } from "react-redux"
import { setTokens } from "@/store/slices/authSlice"
import { useLogin } from "@/hooks/useApi"
import { cn } from "@/lib/utils"

import { Button } from "@/components/ui/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { useCaptchaConfig } from "@/components/captcha"
import { HumanCheck } from "@/components/human-check"
import { homePath } from "@/lib/origins"
import { GithubMark } from "@/components/brand-marks"
import { useLegalContent } from "@/hooks/useLegal"
import { footerParts, opensExternally } from "@/lib/legal-text"
import { LegalDialog } from "@/components/legal-dialog"
import { Info, TriangleAlert, Zap } from "lucide-react"
import { toast } from "@/lib/notify"
import {
  captchaFirstNotice,
  captchaNoticeFromServer,
  captchaWidgetNotice,
  type CaptchaNotice,
} from "@/lib/captcha-copy"
import api from "@/lib/api"

/** The widget's wrapper, so a refused action can bring it into view. */
const HUMAN_CHECK_ID = "login-human-check"

interface SsoConfig {
  enabled: boolean
  issuer: string | null
  buttonLabel: string | null
}

/**
 * The sign-in form, in the `login-05` layout: a centred column with the mark, the welcome
 * heading and one line of copy, then a field per credential, the submit button, and an
 * "Or" separator above the identity-provider row.
 *
 * The email field comes first and the password only appears once an address has been
 * typed, which is how the block's email-only step reads: you identify yourself, then you
 * prove it. Rendering both at once put a field on screen that the account may not even
 * have (an SSO-only user has no local password), and it let the browser autofill a
 * password against an address the user had not committed to yet.
 *
 * The block's markup is kept as it ships. Four things differ, each because the block's
 * version would be false here: the mark and name are Waypoint's rather than Acme's, a
 * password step follows the email because this gateway authenticates with one, the
 * GitHub/Google pair are placeholders this instance cannot honour (they say so when
 * pressed), and the real identity provider is the OIDC button the server reports. Its
 * "Sign up" line is gone for the same reason - registration is closed once the first user
 * exists (`POST /auth/register` answers 403 REGISTRATION_DISABLED), so the link would be a
 * dead end.
 */
export function LoginForm({ className, ...props }: React.ComponentProps<"div">) {
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const login = useLogin()

  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [sso, setSso] = useState<SsoConfig | null>(null)
  // The second factor. The credentials above are kept as typed, because the code is
  // submitted by resending the same login rather than by a request of its own.
  const [code, setCode] = useState("")
  const [needsCode, setNeedsCode] = useState(false)
  const [codeError, setCodeError] = useState<string | null>(null)

  /*
   * The human check.
   *
   * `captchaToken` is what the widget last produced, `captchaError` is how a refusal is
   * described under the widget, and `captchaReset` is a counter the form bumps to make the
   * widget clear itself. The counter exists because a Cap token is SPENT by the server as
   * it is verified: after any submit that reached the API the token in state is dead, so
   * the widget has to be reset and solved again rather than resubmitted.
   *
   * `captchaError` is a title/message pair rather than a string because the three ways a
   * check can fail have three different owners: skipped is the user's to fix, Cap being
   * down is the instance's, and a widget failure is neither. A single string would have to
   * pick one title for all three and be wrong about two of them.
   */
  const captcha = useCaptchaConfig()
  const [captchaToken, setCaptchaToken] = useState<string | null>(null)
  const [captchaError, setCaptchaError] = useState<CaptchaNotice | null>(null)
  const [captchaReset, setCaptchaReset] = useState(0)
  const captchaRequired = captcha.data?.enabled === true
  // While the start request is in flight. SSO leaves the page, so this is only ever seen
  // on the slow path - but a button that looks dead for a second invites a second click,
  // and the second click spends a token the first one already used.
  const [ssoStarting, setSsoStarting] = useState(false)
  // Which legal document, if any, is open, by key. `null` means none, and the dialog is only
  // mounted while one is chosen, so a marker cannot leave an empty overlay behind.
  const [legal, setLegal] = useState<string | null>(null)

  /*
   * The footer sentence and the documents it names, which are instance content. One query
   * serves both the footer and the dialog (they share the cache entry), so opening a
   * document after the page has loaded costs no request.
   *
   * The list is the operator's: there is no `terms`/`privacy` pair here to fall back to, which
   * is what lets a third document be linked without touching this file.
   */
  const legalContent = useLegalContent()
  const openDocument = legal
    ? legalContent.data?.documents.find((document) => document.id === legal) ?? null
    : null

  // Whether to offer SSO at all. Public, because a login page has no session to read one
  // with.
  useEffect(() => {
    api
      .get("/auth/oidc/config")
      .then((r) => setSso(r.data.data as SsoConfig))
      .catch(() => setSso({ enabled: false, issuer: null, buttonLabel: null }))
  }, [])

  const hasEmail = email.trim() !== ""

  const resetSecondFactor = () => {
    setNeedsCode(false)
    setCode("")
    setCodeError(null)
  }

  /*
   * Refuse an action because the human check is unsolved, and make the refusal findable.
   *
   * Two things have to happen together. The notice goes under the widget, because that is
   * where the next action is - a toast would float over a corner of the screen and leave
   * the form looking like it never responded. And the widget is scrolled into view: the
   * copy says "first" rather than "above" precisely because this scroll decides where the
   * widget is, and on a phone the SSO buttons sit well below the fold.
   *
   * `block: "center"` rather than the default `"start"`: the widget is the thing to press,
   * and centring it keeps it clear of the sticky chrome at the top of the viewport.
   */
  const showHumanCheckNotice = (notice: CaptchaNotice) => {
    setCaptchaError(notice)
    document
      .getElementById(HUMAN_CHECK_ID)
      ?.scrollIntoView({ behavior: "smooth", block: "center" })
  }

  /*
   * Start SSO, behind the same human check as the password form.
   *
   * SSO used to be a plain `window.location.href = "/api/auth/oidc/start"`, which was the
   * whole point of it being a link: the browser had to leave this page and follow the
   * provider's redirects with its own cookies. That cannot carry a captcha token, and
   * putting one in the query string would write a credential into browser history, the
   * `Referer` of the next hop and the access log. So the token goes in a POST body to a
   * new `POST /oidc/start`, and the browser is navigated to the URL it answers with - the
   * navigation is still real, only the state row is created over XHR first.
   *
   * A refused check is reported exactly like a refused sign-in: the message under the
   * widget plus a scroll to it, never a toast. The two buttons are the same gate, so
   * describing the same failure two different ways would read as two different rules.
   */
  const startSso = async () => {
    if (captchaRequired && !captchaToken) {
      showHumanCheckNotice(captchaFirstNotice("continue with SSO"))
      return
    }

    setSsoStarting(true)
    try {
      const res = await api.post("/auth/oidc/start", { captchaToken: captchaToken ?? undefined })
      const url: string | undefined = res.data?.data?.url
      if (!url) {
        toast.error("SSO could not be started. Try again.")
        return
      }
      // The token was spent by the request above, so the widget must not keep showing
      // "Verified" for a check that no longer exists.
      setCaptchaToken(null)
      setCaptchaReset((n) => n + 1)
      window.location.href = url
    } catch (err: any) {
      const failure = err.response?.data?.error
      const message: string = failure?.message ?? err.message
      // A captcha rejection belongs under the widget, with a fresh solve available; every
      // other failure (provider unreachable, SSO disabled mid-session) is a toast, because
      // there is nothing on this form the user can do about it.
      if (typeof failure?.code === "string" && failure.code.startsWith("CAPTCHA_")) {
        setCaptchaToken(null)
        setCaptchaReset((n) => n + 1)
        showHumanCheckNotice(captchaNoticeFromServer(failure.code, message))
        return
      }
      toast.error(message)
    } finally {
      setSsoStarting(false)
    }
  }

  /*
   * A password-only attempt on an account with two-factor on is answered with a 401
   * `TWO_FACTOR_REQUIRED`, so it never reaches `onSuccess`: the credentials stay in state
   * and the same login is resubmitted with `code`. Anything else is reported exactly as
   * before, so the plain sign-in path is unchanged.
   *
   * The captcha token travels with the same request. Because the server SPENDS it, every
   * attempt - success or failure - clears the widget afterwards, so a retry always carries
   * a fresh token rather than one Cap has already deleted.
   */
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    /*
     * A captcha that has not produced a token is refused HERE rather than by the button
     * being disabled. A disabled submit is the one state a user cannot diagnose: it says
     * "not yet" without saying what is missing, and on this form the missing thing is a
     * widget they may not have noticed.
     */
    if (captchaRequired && !captchaToken) {
      showHumanCheckNotice(captchaFirstNotice("sign in"))
      return
    }

    const credentials: { email: string; password: string; code?: string; captchaToken?: string } = {
      email,
      password,
    }
    if (needsCode) credentials.code = code
    if (captchaToken) credentials.captchaToken = captchaToken

    login.mutate(credentials, {
      onSuccess: (data) => {
        if (data.success) {
          dispatch(setTokens(data.data))
          toast.success("Signed in")
          // This document's home, not `/`: the console and chat are separate
          // origins now, so `/` means different things in each and the chat
          // router has no root route at all.
          navigate(homePath())
        } else {
          toast.error(data.error?.message ?? "Authentication failed")
        }
      },
      onError: (err: any) => {
        const failure = err.response?.data?.error
        const message: string = failure?.message ?? err.message

        if (typeof failure?.code === "string" && failure.code.startsWith("CAPTCHA_")) {
          // The server refused the check itself, so the answer belongs under the widget with
          // a fresh solve available - not in a toast the user cannot act on.
          showHumanCheckNotice(captchaNoticeFromServer(failure.code, message))
          return
        }
        if (failure?.code === "TWO_FACTOR_REQUIRED") {
          // The first rejection only asks for the code. A later one means the code itself
          // was wrong, and that belongs under the field - a toast would leave the step the
          // user has to act on looking like it was never submitted.
          setNeedsCode(true)
          setCodeError(needsCode ? message : null)
          return
        }
        if (failure?.code === "TWO_FACTOR_MISCONFIGURED") {
          // No code can succeed here: the account has two-factor on but the server has no
          // secret to check against, so the step explains instead of asking again.
          setNeedsCode(true)
          setCodeError(message)
          return
        }
        toast.error(message)
      },
      // Runs after both outcomes. A captcha that was never solved has nothing to reset,
      // and resetting it would restart the widget's entry animation for no reason.
      onSettled: () => {
        if (!captchaToken) return
        setCaptchaToken(null)
        setCaptchaReset((n) => n + 1)
      },
    })
  }

  return (
    <div className={cn("flex flex-col gap-6", className)} {...props}>
      <form onSubmit={handleSubmit}>
        <FieldGroup>
          <div className="flex flex-col items-center gap-2 text-center">
            <a href="/" className="flex flex-col items-center gap-2 font-medium">
              <div className="flex size-8 items-center justify-center rounded-md">
                <Zap className="size-6" />
              </div>
              <span className="sr-only">Waypoint</span>
            </a>
            <h1 className="text-xl font-bold">Welcome to Waypoint</h1>
            <FieldDescription>
              {needsCode
                ? "Enter the code from your authenticator app to finish signing in."
                : "Sign in to your account to continue."}
            </FieldDescription>
          </div>
          <Field>
            <FieldLabel htmlFor="email">Email or username</FieldLabel>
            <Input
              id="email"
              type="text"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com or username"
              autoComplete="username"
              disabled={needsCode}
              required
            />
          </Field>
          {/*
           * The password step only exists once there is an address to check it against,
           * and it unfolds rather than appearing: the wrapper is always mounted and
           * animates its grid row from `0fr` to `1fr`, which is the only way to transition
           * to a content height CSS cannot know in advance.
           *
           * The field stays MOUNTED while collapsed, and is `disabled` instead. Disabled
           * is what makes that honest: a disabled control is barred from constraint
           * validation and from the tab order, so a zero-height box cannot fail a
           * `required` check or take a focus stop while invisible. Unmounting it would
           * have been simpler, but then the content pops out instantly and only the empty
           * space animates closed, which reads as a glitch rather than as the field
           * folding away.
           *
           * The collapsed row is still a flex child of `FieldGroup`, whose `gap-5` would
           * leave a second gap above it; `-mt-5` cancels exactly that so the resting state
           * is a single gap, not two.
           */}
          <div
            className={cn(
              "grid transition-[grid-template-rows,opacity,margin] duration-300 ease-out motion-reduce:transition-none",
              hasEmail ? "grid-rows-[1fr] opacity-100" : "-mt-5 grid-rows-[0fr] opacity-0",
            )}
            aria-hidden={hasEmail ? undefined : true}
          >
            <div className="min-h-0 overflow-hidden -m-1 p-1">
              <Field>
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  autoComplete="current-password"
                  disabled={!hasEmail || needsCode}
                  required
                />
              </Field>
            </div>
          </div>
          {needsCode ? (
            <Field data-invalid={codeError ? true : undefined}>
              <FieldLabel htmlFor="code">Code from your authenticator app</FieldLabel>
              <Input
                id="code"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value)
                  if (codeError) setCodeError(null)
                }}
                placeholder="123456"
                autoComplete="one-time-code"
                inputMode="numeric"
                maxLength={32}
                autoFocus
                aria-invalid={codeError ? true : undefined}
              />
              {codeError ? (
                <FieldError>{codeError}</FieldError>
              ) : (
                <FieldDescription>
                  Enter the 6-digit code, or one of your backup codes.
                </FieldDescription>
              )}
            </Field>
          ) : null}
          {/*
           * The human check, directly above the submit button.
           *
           * It renders only when the server names a widget and a site key, so an instance
           * without one shows the form exactly as before. `HumanCheck` picks Cap or Turnstile
           * from the provider the server reported; this form does not know which one it got,
           * and must not, or adding a third would mean editing the login page.
           *
           * The token it produces gates BOTH ways in below it: `POST /auth/login` and
           * `POST /auth/oidc/start`. Gating only the password form would leave the one
           * sign-in path with no password to guess - and therefore the one worth automating -
           * wide open, which is the shape of a check that exists to look like one.
           */}
          {captchaRequired && captcha.data?.siteKey ? (
            <HumanCheck
              id={HUMAN_CHECK_ID}
              config={captcha.data}
              resetSignal={captchaReset}
              disabled={login.isPending || ssoStarting}
              onToken={(token) => {
                setCaptchaToken(token)
                if (token) setCaptchaError(null)
              }}
              onError={(message) =>
                // A null message is the widget retracting an earlier error (it re-arms on
                // reset), so the notice is cleared rather than kept with stale text.
                setCaptchaError(message ? captchaWidgetNotice(message) : null)
              }
            />
          ) : null}
          {/*
           * A mode was chosen whose keys are missing, so the server reports `enabled: false`
           * and the form asks for nothing. That is the one way a human check disappears
           * without anyone noticing: every other failure is a widget on screen that will not
           * solve. Naming it here is what makes the disappearance visible to the person who
           * can fix it.
           */}
          {captcha.data?.misconfigured ? (
            <Alert>
              <Info />
              <AlertTitle>Human check is switched on but not configured</AlertTitle>
              <AlertDescription>
                This form is asking for nothing. An administrator needs to add the keys for
                the selected check, or choose Off.
              </AlertDescription>
            </Alert>
          ) : null}
          {captchaError ? (
            /*
             * A refused human check, as an inline alert rather than a toast.
             *
             * The message has to live next to the thing it is about. A toast appears in a
             * corner, lasts a few seconds and leaves the form looking like it never
             * responded - and on this page the user's next action is to press the widget
             * directly above, which they cannot see from a toast. `Alert` is `role="alert"`
             * like `FieldError`, so a screen reader still announces it on appearance.
             *
             * `destructive` rather than the default variant because this is a refusal, not
             * a note: the action did not happen and will not happen until the check is
             * solved.
             */
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>{captchaError.title}</AlertTitle>
              <AlertDescription>{captchaError.message}</AlertDescription>
            </Alert>
          ) : null}
          <Field>
            <Button type="submit" disabled={login.isPending}>
              {login.isPending ? <Spinner data-icon="inline-start" /> : null}
              {login.isPending ? "Signing in" : needsCode ? "Verify and sign in" : "Login"}
            </Button>
          </Field>
          {needsCode ? (
            <Field>
              <Button
                variant="ghost"
                type="button"
                disabled={login.isPending}
                onClick={resetSecondFactor}
              >
                Use a different account
              </Button>
            </Field>
          ) : null}
          <FieldSeparator>Or</FieldSeparator>
          <Field className="grid gap-4 sm:grid-cols-2">
            <Button variant="outline" type="button" onClick={() => toast.info("GitHub sign-in is not configured on this instance.")}>
              {/*
                * `GithubMark` rather than an inline `<svg>`: the mark already exists in
                * `brand-marks.tsx` as a single `currentColor` drawing, so it follows the
                * button's text colour in both themes. A second copy of the path here would be
                * the one that goes stale the next time the icon is touched.
                */}
              <GithubMark />
              Continue with GitHub
            </Button>
            <Button variant="outline" type="button" onClick={() => toast.info("Google sign-in is not configured on this instance.")}>
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
                <path
                  d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z"
                  fill="currentColor"
                />
              </svg>
              Continue with Google
            </Button>
          </Field>
          {sso?.enabled ? (
            <Field>
              <Button variant="outline" type="button" disabled={ssoStarting} onClick={startSso}>
                {ssoStarting ? <Spinner data-icon="inline-start" /> : null}
                {sso.buttonLabel ?? "Sign in with SSO"}
              </Button>
              {sso.issuer ? (
                <FieldDescription className="text-center">
                  You will be sent to {new URL(sso.issuer).host}
                </FieldDescription>
              ) : null}
            </Field>
          ) : null}
        </FieldGroup>
      </form>
      <FieldDescription className="px-6 text-center">
        {/*
          * The sentence is instance content, not a string in this file: an operator has to be
          * able to write their own, including where each link sits inside it. The stored text
          * carries a marker per document (`{terms}`, `{privacy}`, and whatever key they gave a
          * document they added), and each one becomes a link whose label is that document's own
          * title, so renaming a document renames the link without a second edit here.
          *
          * A document that is only a URL has no text to open, so its marker is an anchor
          * straight to that page. Everything else opens the dialog.
          *
          * While the text is loading the markers are not yet available, so nothing renders
          * rather than a half-sentence with dead link text in it.
          */}
        {legalContent.data
          ? footerParts(legalContent.data.footer.text).map((part, index) => {
              if (part.kind === "text") return <span key={index}>{part.text}</span>
              const document = legalContent.data.documents.find((entry) => entry.id === part.id)
              /*
               * A marker naming a document that no longer exists is shown as it was written.
               * Dropping it would silently delete part of the operator's sentence, and a
               * visible marker is the one thing that makes the mismatch obvious.
               */
              if (!document) return <span key={index}>{`{${part.id}}`}</span>
              if (opensExternally(document)) {
                return (
                  <a
                    key={`${part.id}-${index}`}
                    href={document.link}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="underline underline-offset-3 hover:text-foreground"
                  >
                    {document.title}
                  </a>
                )
              }
              return (
                <button
                  key={`${part.id}-${index}`}
                  type="button"
                  onClick={() => setLegal(document.id)}
                  className="underline underline-offset-3 hover:text-foreground"
                >
                  {document.title}
                </button>
              )
            })
          : null}
      </FieldDescription>
      {/*
       * One dialog, rendered once and told which document to show. A dialog per document
       * would each need their own open state and their own mount, and the second one would
       * be invisible in review while being the one that is subtly different.
       */}
      {openDocument ? (
        <LegalDialog
          document={openDocument}
          open
          onOpenChange={(next) => {
            if (!next) setLegal(null)
          }}
        />
      ) : null}
    </div>
  )
}
