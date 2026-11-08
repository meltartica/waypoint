import { useEffect, useRef, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDispatch } from "react-redux"
import { useNavigate } from "react-router-dom"
import {
  Check,
  Copy,
  Globe,
  Laptop,
  ShieldCheck,
  ShieldOff,
  Smartphone,
} from "lucide-react"

import { Section, SectionHeader, SectionNote } from "@/components/section"
import { QrCode } from "@/components/qr-code"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { clearAuth } from "@/store/slices/authSlice"

type Profile = {
  id: string
  email: string
  name: string
  role: string
  createdAt: string
  twoFactorEnabled: boolean
  hasPassword: boolean
  twoFactorBackupCodesLeft: number
  twoFactorHasSecret: boolean
}

type SessionRow = {
  id: string
  userAgent: string | null
  ip: string | null
  createdAt: string
  lastUsedAt: string | null
  current: boolean
  revoked: boolean
  revokedAt: string | null
}

type SessionsPayload = {
  sessions: SessionRow[]
  currentSessionId: string | null
  limit: number
  currentIsTracked: boolean
}

type ApiFailure = { code?: string; message?: string }

/*
 * Every route on this page answers with the same envelope - `{ success, error: { code, message } }` -
 * so one reader keeps the mapping in one place. The code is what the page branches on and the
 * message is written for the user, which is why the fallback is the last resort rather than
 * the first thing shown.
 */
function failure(err: unknown, fallback: string): { code: string; message: string } {
  const response = (err as { response?: { data?: { error?: ApiFailure } } }).response
  const error = response?.data?.error
  return {
    code: error?.code ?? "",
    message: error?.message ?? (err instanceof Error && err.message ? err.message : fallback),
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** The absolute timestamp is never dropped - a relative time alone cannot be checked. */
function absoluteTime(value: string | null | undefined): string {
  const date = parseDate(value)
  if (!date) return "-"
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date)
}

function relativeTime(value: string | null | undefined): string {
  const date = parseDate(value)
  if (!date) return "-"
  const seconds = Math.round((Date.now() - date.getTime()) / 1000)
  // A clock skew must read as recent, not as a date in the future.
  if (seconds < 45) return "just now"
  if (seconds < 90) return "1 minute ago"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${plural(minutes, "minute")} ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${plural(hours, "hour")} ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${plural(days, "day")} ago`
  const months = Math.round(days / 30)
  if (months < 12) return `${plural(months, "month")} ago`
  const years = Math.round(months / 12)
  return `${plural(years, "year")} ago`
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

/*
 * The server stores the user agent exactly as it arrived and says parsing belongs here, because
 * the parser can improve without a migration. This is deliberately a rough read: browser then OS,
 * with the raw string still reachable as the title for anything this cannot name.
 */
function describeAgent(userAgent: string | null): { label: string; kind: "mobile" | "desktop" | "unknown" } {
  if (!userAgent) return { label: "Unknown device", kind: "unknown" }
  const mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(userAgent)

  let os: string | null = null
  if (/Windows NT/i.test(userAgent)) os = "Windows"
  else if (/iPhone|iPad|iPod/i.test(userAgent)) os = "iOS"
  else if (/Android/i.test(userAgent)) os = "Android"
  else if (/Mac OS X/i.test(userAgent)) os = "macOS"
  else if (/CrOS/i.test(userAgent)) os = "ChromeOS"
  else if (/Linux/i.test(userAgent)) os = "Linux"

  // Order matters: Edge and Opera both claim Chrome, and Chrome claims Safari.
  let browser: string | null = null
  if (/Edg[A-Z]?\//i.test(userAgent)) browser = "Edge"
  else if (/OPR\//i.test(userAgent)) browser = "Opera"
  else if (/Firefox\//i.test(userAgent)) browser = "Firefox"
  else if (/CriOS\//i.test(userAgent)) browser = "Chrome"
  else if (/Chrome\//i.test(userAgent)) browser = "Chrome"
  else if (/Safari\//i.test(userAgent)) browser = "Safari"
  else if (/curl\//i.test(userAgent)) browser = "curl"
  else if (/node|undici|axios|python|okhttp/i.test(userAgent)) browser = "Command-line client"

  const label = [browser, os].filter(Boolean).join(" on ")
  return { label: label || "Unknown device", kind: mobile ? "mobile" : "desktop" }
}

function CopyButton({
  label,
  copied,
  onCopy,
  size = "icon-sm",
}: {
  label: string
  copied: boolean
  onCopy: () => void
  size?: "icon-sm" | "xs"
}) {
  return (
    <Button type="button" variant="outline" size={size} aria-label={label} onClick={onCopy}>
      {copied ? <Check className="text-emerald-500" /> : <Copy />}
    </Button>
  )
}

function MonoValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-2">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <code className="block max-w-full overflow-x-auto rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-xs select-all">
        {value}
      </code>
    </div>
  )
}

export default function Account() {
  const queryClient = useQueryClient()
  const dispatch = useDispatch()
  const navigate = useNavigate()

  const [copied, setCopied] = useState<string | null>(null)
  const copy = (value: string, key: string) => {
    /*
     * The clipboard write can be refused outright (an insecure origin, or a
     * browser that withholds the permission), and confirming a copy that never
     * happened is worse than saying nothing, because the person then stops
     * looking for the value.
     */
    void navigator.clipboard.writeText(value).then(
      () => {
        setCopied(key)
        window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000)
      },
      () => toast.error("Could not reach the clipboard. Select the value and copy it by hand."),
    )
  }

  const profileQuery = useQuery({
    queryKey: ["account"],
    queryFn: () => api.get("/account").then((r) => r.data.data as Profile),
  })
  const profile = profileQuery.data

  // Profile form (controlled, seeded once per account so a background refetch cannot
  // overwrite half-typed edits).
  const seededIdRef = useRef<string | null>(null)
  const [name, setName] = useState("")
  const [email, setEmail] = useState("")
  const [nameError, setNameError] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [profileFormError, setProfileFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!profile || seededIdRef.current === profile.id) return
    seededIdRef.current = profile.id
    setName(profile.name)
    setEmail(profile.email)
  }, [profile])

  const dirty = !!profile && (name !== profile.name || email !== profile.email)

  const updateProfile = useMutation({
    mutationFn: (body: { name: string; email: string }) =>
      api
        .patch("/account", body)
        .then((r) => r.data.data as { id: string; name: string; email: string }),
    onSuccess: (data) => {
      setName(data.name)
      setEmail(data.email)
      setNameError(null)
      setEmailError(null)
      setProfileFormError(null)
      toast.success("Profile updated")
      void queryClient.invalidateQueries({ queryKey: ["account"] })
      void queryClient.invalidateQueries({ queryKey: ["auth", "me"] })
    },
    onError: (err) => {
      const { code, message } = failure(err, "Could not update your profile.")
      // A taken email belongs under the email field - a toast alone leaves the form
      // looking editable when only one of the two values is the problem.
      if (code === "EMAIL_TAKEN") setEmailError(message)
      else setProfileFormError(message)
    },
  })

  // Password form.
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [currentPasswordError, setCurrentPasswordError] = useState<string | null>(null)
  const [newPasswordError, setNewPasswordError] = useState<string | null>(null)
  const [confirmPasswordError, setConfirmPasswordError] = useState<string | null>(null)
  const [passwordFormError, setPasswordFormError] = useState<string | null>(null)

  const changePassword = useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      api.post("/account/password", body).then((r) => r.data),
    onSuccess: () => {
      setCurrentPassword("")
      setNewPassword("")
      setConfirmPassword("")
      setCurrentPasswordError(null)
      setNewPasswordError(null)
      setConfirmPasswordError(null)
      setPasswordFormError(null)
      toast.success("Password changed")
    },
    onError: (err) => {
      const { code, message } = failure(err, "Could not change your password.")
      if (code === "PASSWORD_INCORRECT") setCurrentPasswordError(message)
      else if (code === "PASSWORD_NOT_SET") setPasswordFormError(message)
      else if (code === "VALIDATION_ERROR") setNewPasswordError(message)
      else setPasswordFormError(message)
    },
  })

  // Two-factor state. The setup response is the only place the secret is ever returned, so it is
  // held here and never refetched; the backup codes are likewise shown once and kept locally.
  const [setupData, setSetupData] = useState<{ secret: string; otpauthUrl: string } | null>(null)
  const [enableCode, setEnableCode] = useState("")
  const [enableError, setEnableError] = useState<string | null>(null)
  const [disableCode, setDisableCode] = useState("")
  const [disableError, setDisableError] = useState<string | null>(null)
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null)
  const [disabling, setDisabling] = useState(false)

  const startSetup = useMutation({
    mutationFn: () =>
      api.post("/account/2fa/setup").then((r) => r.data.data as { secret: string; otpauthUrl: string }),
    onSuccess: (data) => {
      setSetupData(data)
      setBackupCodes(null)
      setEnableCode("")
      setEnableError(null)
    },
    onError: (err) => toast.error(failure(err, "Could not start two-factor setup.").message),
  })

  const enableTwoFactor = useMutation({
    mutationFn: (code: string) =>
      api
        .post("/account/2fa/enable", { code })
        .then((r) => r.data.data as { enabled: boolean; backupCodes: string[] }),
    onSuccess: (data) => {
      setBackupCodes(data.backupCodes ?? [])
      setSetupData(null)
      setEnableCode("")
      setEnableError(null)
      toast.success("Two-factor authentication is on")
      void queryClient.invalidateQueries({ queryKey: ["account"] })
    },
    onError: (err) => {
      // Stay on the code step: the secret is still valid, only this code was not.
      setEnableError(failure(err, "That code was not accepted. Try the next one your app shows.").message)
    },
  })

  const disableTwoFactor = useMutation({
    mutationFn: (code: string) => api.post("/account/2fa/disable", { code }).then((r) => r.data.data),
    onSuccess: () => {
      setDisabling(false)
      setDisableCode("")
      setDisableError(null)
      toast.success("Two-factor authentication is off")
      // The backup codes from the old secret are gone with it.
      setBackupCodes(null)
      void queryClient.invalidateQueries({ queryKey: ["account"] })
    },
    onError: (err) => {
      const { code, message } = failure(err, "Could not turn off two-factor authentication.")
      setDisableError(
        code === "TWO_FACTOR_NOT_SET_UP" ? "Two-factor is not set up on this account." : message,
      )
    },
  })

  // Sessions.
  const sessionsQuery = useQuery({
    queryKey: ["account", "sessions"],
    queryFn: () => api.get("/account/sessions").then((r) => r.data.data as SessionsPayload),
  })
  const [revokeTarget, setRevokeTarget] = useState<SessionRow | null>(null)

  const revokeSession = useMutation({
    mutationFn: (target: { id: string; current: boolean }) =>
      api.delete(`/account/sessions/${target.id}`).then((r) => r.data),
    onSuccess: (_data, target) => {
      setRevokeTarget(null)
      void queryClient.invalidateQueries({ queryKey: ["account", "sessions"] })
      if (target.current) {
        // This was the session in use, so the page must not pretend to still be signed in:
        // every later request would 401 and the refresh token is revoked with it.
        dispatch(clearAuth())
        navigate("/login")
        return
      }
      toast.success("Session revoked")
    },
    onError: (err) => {
      setRevokeTarget(null)
      toast.error(failure(err, "Could not revoke that session.").message)
    },
  })

  const revokeOtherSessions = useMutation({
    mutationFn: () =>
      api.delete("/account/sessions").then((r) => r.data.data as { revoked: number }),
    onSuccess: (data) => {
      if (data.revoked === 0) toast.success("There were no other sessions to revoke")
      else
        toast.success(
          data.revoked === 1 ? "Revoked 1 other session" : `Revoked ${data.revoked} other sessions`,
        )
      void queryClient.invalidateQueries({ queryKey: ["account", "sessions"] })
    },
    onError: (err) => toast.error(failure(err, "Could not revoke the other sessions.").message),
  })

  const handleProfileSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (updateProfile.isPending) return
    const nextName = name.trim()
    const nextEmail = email.trim()
    let invalid = false
    if (!nextName) {
      setNameError("Enter a name.")
      invalid = true
    } else if (nextName.length > 64) {
      setNameError("Use 64 characters or fewer.")
      invalid = true
    } else {
      setNameError(null)
    }
    if (!EMAIL_PATTERN.test(nextEmail)) {
      setEmailError("Enter a valid email address.")
      invalid = true
    } else {
      setEmailError(null)
    }
    if (invalid) return
    setProfileFormError(null)
    updateProfile.mutate({ name: nextName, email: nextEmail })
  }

  const handlePasswordSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (changePassword.isPending) return
    let invalid = false
    if (!currentPassword) {
      setCurrentPasswordError("Enter your current password.")
      invalid = true
    } else {
      setCurrentPasswordError(null)
    }
    if (newPassword.length < 8) {
      setNewPasswordError("Use at least 8 characters.")
      invalid = true
    } else if (newPassword.length > 128) {
      setNewPasswordError("Use 128 characters or fewer.")
      invalid = true
    } else {
      setNewPasswordError(null)
    }
    if (confirmPassword !== newPassword) {
      setConfirmPasswordError("The two passwords do not match.")
      invalid = true
    } else {
      setConfirmPasswordError(null)
    }
    if (invalid) return
    setPasswordFormError(null)
    changePassword.mutate({ currentPassword, newPassword })
  }

  const handleEnableSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (enableTwoFactor.isPending) return
    const code = enableCode.trim()
    if (!code) {
      setEnableError("Enter the code from your authenticator app.")
      return
    }
    setEnableError(null)
    enableTwoFactor.mutate(code)
  }

  const handleDisableSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (disableTwoFactor.isPending) return
    const code = disableCode.trim()
    if (!code) {
      setDisableError("Enter the code from your authenticator app.")
      return
    }
    setDisableError(null)
    disableTwoFactor.mutate(code)
  }

  if (profileQuery.isLoading) {
    return (
      <div className="w-full space-y-8">
        <div className="space-y-2">
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      </div>
    )
  }

  if (profileQuery.isError || !profile) {
    return (
      <div className="w-full space-y-8">
        <Empty className="border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ShieldOff />
            </EmptyMedia>
            <EmptyTitle>Could not load your account</EmptyTitle>
            <EmptyDescription>
              {failure(profileQuery.error, "The account details are unavailable right now.").message}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    )
  }

  const sessions = sessionsQuery.data?.sessions ?? []
  const activeSessions = sessions.filter((session) => !session.revoked)
  const otherActiveSessions = activeSessions.filter((session) => !session.current)
  const tracked = sessionsQuery.data?.currentIsTracked ?? false

  return (
    <div className="w-full space-y-8">
      <Section>
        <SectionHeader
          title="Profile"
          description="The name and email this account signs in with, and the id every key, request and audit row points at."
        />
        <form onSubmit={handleProfileSubmit} className="space-y-4 rounded-xl border border-border bg-card p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field data-invalid={nameError ? true : undefined}>
              <FieldLabel htmlFor="account-name">Name</FieldLabel>
              <Input
                id="account-name"
                value={name}
                autoComplete="name"
                maxLength={64}
                aria-invalid={nameError ? true : undefined}
                onChange={(event) => {
                  setName(event.target.value)
                  if (nameError) setNameError(null)
                }}
              />
              <FieldDescription>A name is required, up to 64 characters.</FieldDescription>
              {nameError ? <FieldError>{nameError}</FieldError> : null}
            </Field>

            <Field data-invalid={emailError ? true : undefined}>
              <FieldLabel htmlFor="account-email">Email</FieldLabel>
              <Input
                id="account-email"
                type="email"
                value={email}
                autoComplete="email"
                aria-invalid={emailError ? true : undefined}
                onChange={(event) => {
                  setEmail(event.target.value)
                  if (emailError) setEmailError(null)
                }}
              />
              <FieldDescription>Used to sign in and to reach you about this account.</FieldDescription>
              {emailError ? <FieldError>{emailError}</FieldError> : null}
            </Field>
          </div>

          {profileFormError ? <FieldError>{profileFormError}</FieldError> : null}

          <div className="flex items-center gap-2">
            <Button type="submit" disabled={!dirty || updateProfile.isPending}>
              {updateProfile.isPending ? <Spinner /> : null}
              Save changes
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!dirty || updateProfile.isPending}
              onClick={() => {
                setName(profile.name)
                setEmail(profile.email)
                setNameError(null)
                setEmailError(null)
                setProfileFormError(null)
              }}
            >
              Reset
            </Button>
          </div>
        </form>

        <div className="grid gap-4 rounded-xl border border-border bg-card p-4 @md/section:grid-cols-3">
          <div className="min-w-0 space-y-2">
            <Label className="text-xs text-muted-foreground">User ID</Label>
            {/*
              The ID is 25 fixed characters. Letting it scroll inside the field
              beats every alternative: wrapping it breaks a value meant to be read
              as one token, and a smaller font still overflows a phone. `min-w-0`
              on the column is what lets the input actually shrink rather than
              pushing the card's own border out by a few pixels.
            */}
            <InputGroup>
              <InputGroupInput value={profile.id} readOnly className="min-w-0 font-mono text-xs" />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Copy user ID"
                  onClick={() => copy(profile.id, "user-id")}
                >
                  {copied === "user-id" ? <Check className="text-emerald-500" /> : <Copy />}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </div>
          <div className="min-w-0 space-y-2">
            <Label className="text-xs text-muted-foreground">Role</Label>
            <div className="flex h-8 items-center">
              <Badge variant="secondary">{profile.role}</Badge>
            </div>
          </div>
          <div className="min-w-0 space-y-2">
            <Label className="text-xs text-muted-foreground">Created</Label>
            <div className="flex h-8 items-center text-sm">{absoluteTime(profile.createdAt)}</div>
            <p className="text-xs text-muted-foreground">{relativeTime(profile.createdAt)}</p>
          </div>
        </div>
      </Section>

      <Section>
        <SectionHeader
          title="Password"
          description="The password you sign in with when you are not using single sign-on."
        />
        {!profile.hasPassword ? (
          <SectionNote>
            This account signs in through single sign-on, so there is no password to change here.
          </SectionNote>
        ) : (
          <form
            onSubmit={handlePasswordSubmit}
            className="space-y-4 rounded-xl border border-border bg-card p-4"
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={currentPasswordError ? true : undefined}>
                <FieldLabel htmlFor="account-current-password">Current password</FieldLabel>
                <Input
                  id="account-current-password"
                  type="password"
                  value={currentPassword}
                  autoComplete="current-password"
                  aria-invalid={currentPasswordError ? true : undefined}
                  onChange={(event) => {
                    setCurrentPassword(event.target.value)
                    if (currentPasswordError) setCurrentPasswordError(null)
                  }}
                />
                {currentPasswordError ? <FieldError>{currentPasswordError}</FieldError> : null}
              </Field>

              <Field data-invalid={newPasswordError ? true : undefined}>
                <FieldLabel htmlFor="account-new-password">New password</FieldLabel>
                <Input
                  id="account-new-password"
                  type="password"
                  value={newPassword}
                  autoComplete="new-password"
                  aria-invalid={newPasswordError ? true : undefined}
                  onChange={(event) => {
                    setNewPassword(event.target.value)
                    if (newPasswordError) setNewPasswordError(null)
                  }}
                />
                <FieldDescription>Use at least 8 characters.</FieldDescription>
                {newPasswordError ? <FieldError>{newPasswordError}</FieldError> : null}
              </Field>

              <Field data-invalid={confirmPasswordError ? true : undefined}>
                <FieldLabel htmlFor="account-confirm-password">Confirm new password</FieldLabel>
                <Input
                  id="account-confirm-password"
                  type="password"
                  value={confirmPassword}
                  autoComplete="new-password"
                  aria-invalid={confirmPasswordError ? true : undefined}
                  onChange={(event) => {
                    setConfirmPassword(event.target.value)
                    if (confirmPasswordError) setConfirmPasswordError(null)
                  }}
                />
                {confirmPasswordError ? <FieldError>{confirmPasswordError}</FieldError> : null}
              </Field>
            </div>

            {passwordFormError ? <FieldError>{passwordFormError}</FieldError> : null}

            <div className="flex items-center gap-2">
              <Button type="submit" disabled={changePassword.isPending}>
                {changePassword.isPending ? <Spinner /> : null}
                Change password
              </Button>
            </div>
            <SectionNote>
              Changing your password does not sign out your other sessions. Revoke them below if you
              think someone else has your old password.
            </SectionNote>
          </form>
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Two-factor authentication"
          description="Ask for a code from an authenticator app every time you sign in."
          meta={
            profile.twoFactorEnabled
              ? plural(profile.twoFactorBackupCodesLeft, "backup code")
              : undefined
          }
        />

        {backupCodes ? (
          <div className="space-y-4 rounded-xl border border-border bg-card p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">Save your backup codes</h3>
              <p className="text-sm/relaxed text-destructive">
                These codes are shown once. Copy them now. Each one signs you in without your
                authenticator app, and turning two-factor on again replaces them with a new set.
              </p>
            </div>
            <div className="grid gap-x-6 gap-y-1 rounded-lg border border-border bg-muted/40 p-4 font-mono text-sm sm:grid-cols-2">
              {backupCodes.map((backupCode) => (
                <span key={backupCode} className="select-all">
                  {backupCode}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => copy(backupCodes.join("\n"), "backup-codes")}>
                {copied === "backup-codes" ? <Check className="text-emerald-500" /> : <Copy />}
                Copy codes
              </Button>
              <Button onClick={() => setBackupCodes(null)}>Done</Button>
            </div>
          </div>
        ) : profile.twoFactorEnabled ? (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-start justify-between gap-4 p-4">
              <div className="flex min-w-0 items-start gap-3">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                <div className="space-y-1">
                  <p className="text-sm font-medium">Two-factor authentication is on</p>
                  <p className="text-sm/relaxed text-muted-foreground">
                    Signing in needs your password and a code from your authenticator app.
                  </p>
                </div>
              </div>
              <Button
                variant="outline"
                disabled={disableTwoFactor.isPending}
                onClick={() => {
                  setDisabling(true)
                  setDisableCode("")
                  setDisableError(null)
                }}
              >
                Disable
              </Button>
            </div>

            {disabling ? (
              <form onSubmit={handleDisableSubmit} className="space-y-4 p-4">
                <Field data-invalid={disableError ? true : undefined}>
                  <FieldLabel htmlFor="account-disable-code">Code from your authenticator app</FieldLabel>
                  <Input
                    id="account-disable-code"
                    value={disableCode}
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    maxLength={32}
                    autoFocus
                    placeholder="123456"
                    aria-invalid={disableError ? true : undefined}
                    onChange={(event) => {
                      setDisableCode(event.target.value)
                      if (disableError) setDisableError(null)
                    }}
                  />
                  <FieldDescription>Enter the 6-digit code, or one of your backup codes.</FieldDescription>
                  {disableError ? <FieldError>{disableError}</FieldError> : null}
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" variant="destructive" disabled={disableTwoFactor.isPending}>
                    {disableTwoFactor.isPending ? <Spinner /> : null}
                    Turn off two-factor
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={disableTwoFactor.isPending}
                    onClick={() => {
                      setDisabling(false)
                      setDisableCode("")
                      setDisableError(null)
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : null}
          </div>
        ) : setupData ? (
          <div className="space-y-6 rounded-xl border border-border bg-card p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-medium">Add this account to your authenticator app</h3>
              <p className="text-sm/relaxed text-muted-foreground">
                Scan the code with the app, or type the key in by hand. Both are for this setup
                step only.
              </p>
            </div>
            <div className="flex flex-wrap items-start gap-4">
              <QrCode value={setupData.otpauthUrl} size={160} />
              <div className="min-w-0 flex-1 space-y-4">
                <MonoValue label="Setup key" value={setupData.secret} />
                <MonoValue label="Authenticator link" value={setupData.otpauthUrl} />
              </div>
            </div>
            <form onSubmit={handleEnableSubmit} className="space-y-4">
              <Field data-invalid={enableError ? true : undefined}>
                <FieldLabel htmlFor="account-enable-code">Code from your authenticator app</FieldLabel>
                <Input
                  id="account-enable-code"
                  value={enableCode}
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  maxLength={32}
                  autoFocus
                  placeholder="123456"
                  aria-invalid={enableError ? true : undefined}
                  onChange={(event) => {
                    setEnableCode(event.target.value)
                    if (enableError) setEnableError(null)
                  }}
                />
                <FieldDescription>Enter the 6-digit code, or one of your backup codes.</FieldDescription>
                {enableError ? <FieldError>{enableError}</FieldError> : null}
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={enableTwoFactor.isPending}>
                  {enableTwoFactor.isPending ? <Spinner /> : null}
                  Turn on two-factor
                </Button>
                <Button type="button" variant="outline" onClick={() => copy(setupData.secret, "secret")}>
                  {copied === "secret" ? <Check className="text-emerald-500" /> : <Copy />}
                  Copy setup key
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={enableTwoFactor.isPending}
                  onClick={() => {
                    setSetupData(null)
                    setEnableCode("")
                    setEnableError(null)
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </div>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-start justify-between gap-4 p-4">
              <div className="flex min-w-0 items-start gap-3">
                <ShieldOff className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="space-y-1">
                  <p className="text-sm font-medium">Two-factor authentication is off</p>
                  <p className="text-sm/relaxed text-muted-foreground">
                    Anyone with your password can sign in. A code from an authenticator app stops
                    that.
                  </p>
                </div>
              </div>
              <Button disabled={startSetup.isPending} onClick={() => startSetup.mutate()}>
                {startSetup.isPending ? <Spinner /> : null}
                Set up two-factor
              </Button>
            </div>
            {profile.twoFactorHasSecret ? (
              <SectionNote className="p-4">
                A setup was started earlier and never confirmed. Starting again replaces that secret.
              </SectionNote>
            ) : null}
          </div>
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Sessions"
          description="Every browser and device signed in to this account, with the ones already revoked kept as a record."
          meta={sessionsQuery.data ? plural(activeSessions.length, "active session") : undefined}
          actions={
            tracked && otherActiveSessions.length > 0 ? (
              <Button
                variant="outline"
                size="sm"
                disabled={revokeOtherSessions.isPending}
                onClick={() => revokeOtherSessions.mutate()}
              >
                {revokeOtherSessions.isPending ? <Spinner /> : null}
                Revoke other sessions
              </Button>
            ) : undefined
          }
        />

        {sessionsQuery.data && !tracked ? (
          <SectionNote>
            This browser is signed in with a session that predates session tracking, so it cannot be
            listed as this device. Signing out and back in gives it a row here.
          </SectionNote>
        ) : null}

        {sessionsQuery.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : sessionsQuery.isError ? (
          <Empty className="border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Globe />
              </EmptyMedia>
              <EmptyTitle>Could not load your sessions</EmptyTitle>
              <EmptyDescription>
                {failure(sessionsQuery.error, "The session list is unavailable right now.").message}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            There are no sessions to show on this account.
          </p>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {sessions.map((session) => {
              const agent = describeAgent(session.userAgent)
              const AgentIcon =
                agent.kind === "mobile" ? Smartphone : agent.kind === "desktop" ? Laptop : Globe
              const stamp = absoluteTime(session.lastUsedAt ?? session.createdAt)
              const used = relativeTime(session.lastUsedAt ?? session.createdAt)
              return (
                <div
                  key={session.id}
                  className={cn(
                    "flex flex-wrap items-start justify-between gap-4 p-4",
                    session.revoked && "opacity-60",
                  )}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <AgentIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium" title={session.userAgent ?? "No user agent recorded"}>
                          {agent.label}
                        </span>
                        {session.current ? <Badge variant="secondary">This device</Badge> : null}
                        {session.revoked ? <Badge variant="destructive">Revoked</Badge> : null}
                      </div>
                      <p className="text-xs/relaxed text-muted-foreground">
                        {session.ip ?? "-"} | {session.lastUsedAt ? "Last seen" : "Signed in"} {used} |{" "}
                        {stamp}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {session.revoked ? (
                      <span className="text-xs text-muted-foreground">
                        Revoked {absoluteTime(session.revokedAt)}
                      </span>
                    ) : (
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={revokeSession.isPending}
                        onClick={() => setRevokeTarget(session)}
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {sessions.length > 0 ? (
          <SectionNote>
            {`Signed-in devices are kept for the ${sessionsQuery.data?.limit ?? 50} most recent sessions. Revoking a session takes effect on its next request.`}
          </SectionNote>
        ) : null}
      </Section>

      <Dialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {revokeTarget?.current ? "Sign out this device?" : "Revoke this session?"}
            </DialogTitle>
            <DialogDescription>
              {revokeTarget?.current
                ? "This is the session you are using right now. Revoking it signs you out of this browser and you will have to sign in again. Any unsaved work here is lost."
                : `This signs out ${describeAgent(revokeTarget?.userAgent ?? null).label} from ${revokeTarget?.ip ?? "an unknown address"}.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button
              variant="destructive"
              disabled={revokeSession.isPending}
              onClick={() => {
                if (!revokeTarget) return
                revokeSession.mutate({ id: revokeTarget.id, current: revokeTarget.current })
              }}
            >
              {revokeSession.isPending ? <Spinner /> : null}
              {revokeTarget?.current ? "Revoke and sign out" : "Revoke session"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
