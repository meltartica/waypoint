import { useEffect, useRef, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDispatch } from "react-redux"
import { useNavigate } from "react-router-dom"
import {
  ArrowRight,
  Check,
  Copy,
  Globe,
  Laptop,
  ShieldCheck,
  ShieldOff,
  Smartphone,
} from "lucide-react"

import { Section, SectionHeader, SectionNote } from "@/components/section"
import { ListSkeleton } from "@/components/loading-skeletons"
import { AccountPasswordDialog } from "@/components/account-password-dialog"
import { QrCode } from "@/components/qr-code"
import { UserAvatar } from "@/components/user-avatar"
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
  InputGroupInput,
} from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import api, { signOut } from "@/lib/api"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import { clearAuth } from "@/store/slices/authSlice"

type Profile = {
  id: string
  email: string
  name: string
  username: string | null
  avatar: string
  avatarCustom: boolean
  role: string
  createdAt: string
  twoFactorEnabled: boolean
  hasPassword: boolean
  twoFactorBackupCodesLeft: number
  twoFactorHasSecret: boolean
}

type ProfilePatch = {
  name: string
  username: string | null
  email: string
  avatar?: string | null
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
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/
const USERNAME_MESSAGE =
  "Use 3 to 32 characters: lowercase letters, numbers, dots, dashes or underscores."
const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"]
const AVATAR_MAX_BYTES = 250 * 1024
const ACCOUNT_ROW = "flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between"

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
  const [passwordOpen, setPasswordOpen] = useState(false)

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
  const [username, setUsername] = useState("")
  const [email, setEmail] = useState("")
  const [avatarDraft, setAvatarDraft] = useState<string | null | undefined>(undefined)
  const [nameError, setNameError] = useState<string | null>(null)
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<string | null>(null)
  const [profileFormError, setProfileFormError] = useState<string | null>(null)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!profile || seededIdRef.current === profile.id) return
    seededIdRef.current = profile.id
    setName(profile.name)
    setUsername(profile.username ?? "")
    setEmail(profile.email)
    setAvatarDraft(undefined)
  }, [profile])

  const normalizedUsername = username.trim().toLowerCase()
  const nextUsername = normalizedUsername === "" ? null : normalizedUsername
  const dirty =
    !!profile &&
    (name !== profile.name ||
      email !== profile.email ||
      nextUsername !== (profile.username ?? null) ||
      avatarDraft !== undefined)

  const updateProfile = useMutation({
    mutationFn: (body: ProfilePatch) =>
      api
        .patch("/account", body)
        .then((r) => r.data.data as Profile),
    onSuccess: (data) => {
      setName(data.name)
      setUsername(data.username ?? "")
      setEmail(data.email)
      setAvatarDraft(undefined)
      setNameError(null)
      setUsernameError(null)
      setEmailError(null)
      setProfileFormError(null)
      queryClient.setQueryData<Profile>(["account"], (current) =>
        current
          ? {
              ...current,
              name: data.name,
              username: data.username,
              email: data.email,
              avatar: data.avatar,
              avatarCustom: data.avatarCustom,
            }
          : current,
      )
      toast.success("Profile updated")
      void queryClient.invalidateQueries({ queryKey: ["account"] })
      void queryClient.invalidateQueries({ queryKey: ["auth", "me"] })
    },
    onError: (err) => {
      const { code, message } = failure(err, "Could not update your profile.")
      // A taken email or username belongs under its field - a toast alone leaves the form
      // looking editable when only one value is the problem.
      if (code === "EMAIL_TAKEN") setEmailError(message)
      else if (code === "USERNAME_TAKEN" || code === "USERNAME_INVALID") setUsernameError(message)
      else setProfileFormError(message)
    },
  })

  const handleAvatarFile = (file: File | undefined) => {
    if (!file) return
    if (!AVATAR_TYPES.includes(file.type)) {
      toast.error("Use a PNG, JPEG or WebP image.")
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      toast.error("Choose an image 250 KB or smaller.")
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setAvatarDraft(reader.result)
        setProfileFormError(null)
      }
    }
    reader.onerror = () => toast.error("Could not read that image.")
    reader.readAsDataURL(file)
  }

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
  const [visibleSessionCount, setVisibleSessionCount] = useState(5)

  const revokeSession = useMutation({
    mutationFn: (target: { id: string; current: boolean }) =>
      api.delete(`/account/sessions/${target.id}`).then((r) => r.data),
    onSuccess: (_data, target) => {
      setRevokeTarget(null)
      void queryClient.invalidateQueries({ queryKey: ["account", "sessions"] })
      if (target.current) {
        // This was the session in use, so the page must not pretend to still be signed in:
        // every later request would 401 and the refresh token is revoked with it. It also has
        // to clear the shared cookie, or the next load would mint a new session from it.
        void signOut()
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
    const nextUsername = username.trim().toLowerCase()
    const handle = nextUsername === "" ? null : nextUsername
    if (handle !== null && !USERNAME_PATTERN.test(handle)) {
      setUsernameError(USERNAME_MESSAGE)
      invalid = true
    } else {
      setUsernameError(null)
    }
    if (invalid) return
    setProfileFormError(null)
    updateProfile.mutate({
      name: nextName,
      username: handle,
      email: nextEmail,
      ...(avatarDraft !== undefined ? { avatar: avatarDraft } : {}),
    })
  }

  const resetProfileForm = () => {
    if (!profile) return
    setName(profile.name)
    setUsername(profile.username ?? "")
    setEmail(profile.email)
    setAvatarDraft(undefined)
    setNameError(null)
    setUsernameError(null)
    setEmailError(null)
    setProfileFormError(null)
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
        {[0, 1, 2].map((index) => (
          <div key={index} className="space-y-4">
            <Skeleton className="h-5 w-28" />
            <div className="space-y-3 rounded-xl border bg-card p-4">
              <Skeleton className="h-8 w-full max-w-72" />
              <Skeleton className="h-2.5 w-48 max-w-full" />
            </div>
          </div>
        ))}
      </div>
    )
  }

  if (profileQuery.isError || !profile) {
    return (
      <div className="w-full space-y-8">
        <Empty className="w-full border py-12">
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
  const visibleSessions = sessions.slice(0, visibleSessionCount)
  const tracked = sessionsQuery.data?.currentIsTracked ?? false
  const previewAvatar =
    avatarDraft === undefined ? profile.avatar : avatarDraft === null ? undefined : avatarDraft
  const hasCustomAvatar = avatarDraft === undefined ? profile.avatarCustom : avatarDraft !== null

  return (
    <div className="w-full space-y-8">
      <Section>
        <SectionHeader title="General" />
        <form onSubmit={handleProfileSubmit}>
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            <div className={ACCOUNT_ROW}>
              <div className="min-w-0 space-y-1">
                <FieldLabel htmlFor="account-name">Name</FieldLabel>
                <p className="text-sm/relaxed text-muted-foreground">
                  The display name shown across Waypoint.
                </p>
              </div>
              <div className="w-full space-y-1 sm:w-64">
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
                {nameError ? <FieldError>{nameError}</FieldError> : null}
              </div>
            </div>

            <div className={ACCOUNT_ROW}>
              <div className="min-w-0 space-y-1">
                <FieldLabel htmlFor="account-username">Username</FieldLabel>
                <p className="text-sm/relaxed text-muted-foreground">
                  Shown as @username. Use 3 to 32 lowercase letters, numbers, dots, dashes or
                  underscores.
                </p>
              </div>
              <div className="w-full space-y-1 sm:w-64">
                <InputGroup>
                  <InputGroupAddon>@</InputGroupAddon>
                  <InputGroupInput
                    id="account-username"
                    value={username}
                    autoComplete="username"
                    placeholder="username"
                    maxLength={32}
                    aria-invalid={usernameError ? true : undefined}
                    onChange={(event) => {
                      setUsername(event.target.value)
                      if (usernameError) setUsernameError(null)
                    }}
                  />
                </InputGroup>
                {usernameError ? <FieldError>{usernameError}</FieldError> : null}
              </div>
            </div>

            <div className={ACCOUNT_ROW}>
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium">Avatar</p>
                <p className="text-sm/relaxed text-muted-foreground">
                  PNG, JPEG or WebP image, up to 250 KB.
                </p>
              </div>
              <div className="flex flex-col items-start gap-2 sm:items-end">
                <div className="flex items-center gap-3">
                  <UserAvatar
                    name={name.trim() || profile.name}
                    email={email.trim() || profile.email}
                    src={previewAvatar}
                    className="size-12"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => avatarInputRef.current?.click()}
                    >
                      Add image
                    </Button>
                    {hasCustomAvatar ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setAvatarDraft(profile.avatarCustom ? null : undefined)
                          setProfileFormError(null)
                        }}
                      >
                        Remove image
                      </Button>
                    ) : null}
                  </div>
                </div>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0]
                    event.target.value = ""
                    handleAvatarFile(file)
                  }}
                />
              </div>
            </div>

            <div className={ACCOUNT_ROW}>
              <div className="min-w-0 space-y-1">
                <FieldLabel htmlFor="account-email">Email</FieldLabel>
                <p className="text-sm/relaxed text-muted-foreground">
                  Used to sign in and to reach you about this account.
                </p>
              </div>
              <div className="w-full space-y-1 sm:w-64">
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
                {emailError ? <FieldError>{emailError}</FieldError> : null}
              </div>
            </div>

            <div className={ACCOUNT_ROW}>
              <div className="min-w-0 space-y-1">
                {profileFormError ? (
                  <FieldError>{profileFormError}</FieldError>
                ) : (
                  <p className="text-sm/relaxed text-muted-foreground">
                    Changes apply to new requests and sign-ins.
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                <Button type="button" variant="outline" disabled={!dirty} onClick={resetProfileForm}>
                  Reset
                </Button>
                <Button type="submit" disabled={!dirty || updateProfile.isPending}>
                  {updateProfile.isPending ? <Spinner /> : null}
                  Save changes
                </Button>
              </div>
            </div>
          </div>
        </form>
      </Section>


      <Section>
        <SectionHeader title="Password" />
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          <div className={ACCOUNT_ROW}>
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">Password</p>
              <p className="text-sm/relaxed text-muted-foreground">
                {profile.hasPassword
                  ? "Update the password you use to sign in."
                  : "This account signs in with single sign-on, so it has no local password."}
              </p>
            </div>
            {profile.hasPassword ? (
              <Button variant="outline" size="sm" onClick={() => setPasswordOpen(true)}>
                Change password
              </Button>
            ) : null}
          </div>
        </div>
        <AccountPasswordDialog open={passwordOpen} onOpenChange={setPasswordOpen} />
      </Section>

      <Section>
        <SectionHeader
          title="Two-factor authentication"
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
              <p className="text-sm/relaxed text-muted-foreground">
                Each code signs you in once if you lose access to your authenticator app. They are
                only shown on this screen.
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
            <div className={ACCOUNT_ROW}>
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
            <div className={ACCOUNT_ROW}>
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
        <SectionHeader title="Gateway" />
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          <div className={ACCOUNT_ROW}>
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">Role</p>
              <p className="text-sm/relaxed text-muted-foreground">
                Determines what this account can open and change in the console.
              </p>
            </div>
            <Badge variant="secondary">{profile.role.charAt(0).toUpperCase() + profile.role.slice(1)}</Badge>
          </div>

          <div className={ACCOUNT_ROW}>
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">Member since</p>
              <p className="text-sm/relaxed text-muted-foreground">
                When this account was created.
              </p>
            </div>
            <div className="text-start sm:text-end">
              <p className="text-sm">{absoluteTime(profile.createdAt)}</p>
              <p className="text-xs text-muted-foreground">{relativeTime(profile.createdAt)}</p>
            </div>
          </div>

          <div className={ACCOUNT_ROW}>
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">Personal API keys</p>
              <p className="text-sm/relaxed text-muted-foreground">
                Create and revoke keys for scripts and clients that call the gateway as this
                account.
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={() => navigate("/settings/keys")}>
              Manage keys
            </Button>
          </div>
        </div>
      </Section>

      <Section>
        <SectionHeader
          title="Sessions"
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
          <ListSkeleton rows={2} leading="icon" trailing="actions" />
        ) : sessionsQuery.isError ? (
          <Empty className="w-full border py-12">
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
          <Empty className="w-full border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Globe />
              </EmptyMedia>
              <EmptyTitle>No sessions</EmptyTitle>
              <EmptyDescription>There are no sessions to show on this account.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {visibleSessions.map((session) => {
              const agent = describeAgent(session.userAgent)
              const AgentIcon =
                agent.kind === "mobile" ? Smartphone : agent.kind === "desktop" ? Laptop : Globe
              const stamp = absoluteTime(session.lastUsedAt ?? session.createdAt)
              const used = relativeTime(session.lastUsedAt ?? session.createdAt)
              return (
                <div
                  key={session.id}
                  className={cn(ACCOUNT_ROW, session.revoked && "opacity-60")}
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

        {visibleSessionCount < sessions.length ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2 w-full text-muted-foreground"
            onClick={() => setVisibleSessionCount((count) => count + 5)}
          >
            Show more
            <ArrowRight className="size-3.5" />
          </Button>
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
                ? "Your current session. Revoking signs you out of this browser."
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
