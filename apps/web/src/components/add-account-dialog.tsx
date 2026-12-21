import { useEffect, useRef, useState } from "react"
import { useCreateAccount, useProviders } from "@/hooks/useApi"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Check, Copy, Pencil, Plus, Upload } from "lucide-react"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { toast } from "@/lib/notify"
import { ProviderSignIn, useAccountFlows } from "@/components/provider-sign-in"
import { providerLabels, toUrlName } from "@/pages/Providers"
import {
  clientProfileItems,
  initialEndpointFor,
  normalizeProviderName,
  providerEndpointsFor,
} from "@/lib/provider-catalog"
import { providerLogos, remoteLogo } from "@/lib/logos"
import { cn } from "@/lib/utils"
import api from "@/lib/api"

/**
 * Endpoints and labels come from the provider catalogue (`GET /providers`), not
 * from a local table. This dialog used to carry its own `providerEndpoints` and
 * `defaultEndpoints` copies, `edit-account-dialog.tsx` carried a third, and
 * adding a provider meant editing all of them — which is exactly how a provider
 * ends up selectable in one dialog and invisible in another.
 */

/**
 * GitHub's device flow, driven from the dialog.
 *
 * Start → show the code and a link → poll every `interval` seconds until GitHub
 * reports the grant. The account is created server-side when the poll succeeds,
 * so the token never travels through the browser. Every stop path clears the
 * timer: a dialog left open must not keep polling a spent device code.
 */
function OAuthDeviceFlow({ provider, onDone }: { provider: string; onDone: () => void }) {
  const [grant, setGrant] = useState<{ deviceCode: string; userCode: string; verificationUri: string } | null>(null)
  const [status, setStatus] = useState<"idle" | "starting" | "waiting" | "done" | "error">("idle")
  const [message, setMessage] = useState("")
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelled = useRef(false)

  useEffect(() => {
    return () => {
      cancelled.current = true
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  const poll = async (deviceCode: string, delayMs: number) => {
    if (cancelled.current) return
    await new Promise((r) => setTimeout(r, delayMs))
    if (cancelled.current) return
    try {
      const { data } = await api.post("/oauth/github_copilot/poll", { deviceCode })
      if (cancelled.current) return
      if (data.success && data.data.status === "complete") {
        setStatus("done")
        setMessage(
          data.data.email
            ? `Connected as ${data.data.email}.`
            : "Connected. The account is ready.",
        )
        onDone()
        return
      }
      if (data.success) {
        const next = data.data.interval ? data.data.interval * 1000 : 5000
        timer.current = setTimeout(() => poll(deviceCode, next), 0)
        return
      }
      setStatus("error")
      setMessage(data.error?.message ?? "Authorization failed.")
    } catch (err: any) {
      if (cancelled.current) return
      setStatus("error")
      setMessage(err.response?.data?.error?.message ?? err.message)
    }
  }

  const start = async () => {
    setStatus("starting")
    setMessage("")
    try {
      const { data } = await api.post("/oauth/github_copilot/device")
      if (!data.success) throw new Error(data.error?.message ?? "Could not start the flow")
      setGrant(data.data)
      setStatus("waiting")
      void poll(data.data.deviceCode, data.data.interval * 1000)
    } catch (err: any) {
      setStatus("error")
      setMessage(err.response?.data?.error?.message ?? err.message)
    }
  }

  if (provider === "codex") {
    return <CodexSignIn onDone={onDone} />
  }

  return (
    <div className="space-y-3 rounded-lg border p-3">
      {status === "idle" || status === "starting" ? (
        <>
          <p className="text-sm text-muted-foreground">
            Signed in through GitHub in a browser tab, so there is no token to paste.
          </p>
          <Button type="button" onClick={start} disabled={status === "starting"} className="w-full">
            {status === "starting" ? "Starting…" : "Connect GitHub Copilot"}
          </Button>
        </>
      ) : (
        <>
          <p className="text-sm">
            Enter this code at{" "}
            <a
              href={grant?.verificationUri}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-3"
            >
              {grant?.verificationUri.replace(/^https?:\/\//, "")}
            </a>
            :
          </p>
          <div className="flex items-center gap-2">
            <code className="rounded bg-muted px-2 py-1 font-mono text-lg tracking-widest">
              {grant?.userCode}
            </code>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Copy code"
              onClick={() => {
                navigator.clipboard
                  .writeText(grant?.userCode ?? "")
                  .then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 2000)
                  })
                  .catch(() => toast.error("Could not access the clipboard"))
              }}
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            </Button>
          </div>
          {status === "waiting" && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              Waiting for you to approve it…
            </p>
          )}
          {status === "error" && (
            <p className="text-xs text-destructive">{message}</p>
          )}
          {status === "done" && <p className="text-xs text-emerald-500">{message}</p>}
        </>
      )}
    </div>
  )
}


/**
 * Codex credentials — browser sign-in, with token import as the fallback.
 *
 * The browser flow cannot use a callback URL this app chooses. OpenAI's Codex
 * OAuth client has exactly one registered callback
 * (`http://localhost:1455/auth/callback`), so the **gateway** listens on that
 * port for the duration of the sign-in and the popup delivers the code there.
 * The dialog only opens the popup and polls; the exchange happens server-side.
 *
 * Import is still offered because the loopback requires the browser and the
 * gateway to share a machine. On a remote deployment the operator signs in with
 * the official CLI and pastes what it wrote.
 */
function CodexSignIn({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<"browser" | "file" | "apikey">("browser")
  const [content, setContent] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [status, setStatus] = useState<"idle" | "waiting" | "busy" | "done" | "error">("idle")
  const [message, setMessage] = useState("")
  const [authUrl, setAuthUrl] = useState("")
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const cancelled = useRef(false)

  useEffect(() => {
    return () => {
      cancelled.current = true
      if (timer.current) clearInterval(timer.current)
    }
  }, [])

  const stopPolling = () => {
    if (timer.current) clearInterval(timer.current)
    timer.current = null
  }

  /** Brings up the gateway's 1455 listener and opens the consent page. */
  const startBrowserSignIn = async () => {
    setStatus("busy")
    setMessage("")
    try {
      const { data } = await api.post("/oauth/codex/start-callback-server", {})
      if (!data.success) throw new Error(data.error?.message ?? "Could not start sign-in")
      const url = data.data.authUrl as string
      setAuthUrl(url)
      setStatus("waiting")
      window.open(url, "codex_signin")

      // The callback lands on the gateway, not this tab, so there is nothing to
      // await locally — poll for the result.
      timer.current = setInterval(async () => {
        if (cancelled.current) return
        try {
          const { data: poll } = await api.post("/oauth/codex/poll-callback", {})
          if (cancelled.current) return
          if (poll.success) {
            stopPolling()
            setStatus("done")
            setMessage(
              poll.data?.email
                ? `Connected as ${poll.data.email}.`
                : "Connected. The account is ready.",
            )
            onDone()
          } else if (!poll.pending && poll.error) {
            stopPolling()
            setStatus("error")
            setMessage(String(poll.error))
          }
        } catch {
          // A dropped poll is not a failed sign-in; keep waiting.
        }
      }, 2000)
    } catch (err: any) {
      setStatus("error")
      setMessage(err.response?.data?.error?.message ?? err.message)
    }
  }

  const submitImport = async () => {
    setStatus("busy")
    setMessage("")
    try {
      const body = mode === "file" ? { content } : { json: { OPENAI_API_KEY: apiKey } }
      const { data } = await api.post("/oauth/codex/import", body)
      if (!data.success) throw new Error(data.error?.message ?? "Import failed")
      setStatus("done")
      setMessage(data.data.message ?? "Imported.")
      onDone()
    } catch (err: any) {
      setStatus("error")
      setMessage(err.response?.data?.error?.message ?? err.message)
    }
  }

  const ready = mode === "file" ? content.trim().length > 0 : apiKey.trim().length > 0

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap gap-1">
        {(
          [
            ["browser", "Sign in with browser"],
            ["file", "auth.json"],
            ["apikey", "API key"],
          ] as const
        ).map(([key, label]) => (
          <Button
            key={key}
            type="button"
            size="sm"
            variant={mode === key ? "secondary" : "ghost"}
            onClick={() => {
              stopPolling()
              setMode(key)
              setStatus("idle")
              setMessage("")
            }}
          >
            {label}
          </Button>
        ))}
      </div>

      {mode === "browser" && (
        <>
          {status === "waiting" ? (
            <>
              <p className="flex items-center gap-2 text-sm">
                <Spinner className="size-3.5" />
                Waiting for you to finish signing in…
              </p>
              <p className="text-xs text-muted-foreground">
                The tab did not open?{" "}
                <a href={authUrl} target="_blank" rel="noreferrer" className="underline underline-offset-3">
                  Open the sign-in page
                </a>
                .
              </p>
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                Signs in through OpenAI in a new tab. Use this when the browser and Waypoint are on
                the same machine.
              </p>
              <Button
                type="button"
                onClick={startBrowserSignIn}
                disabled={status === "busy"}
                className="w-full"
              >
                {status === "busy" ? "Starting…" : "Sign in with OpenAI"}
              </Button>
            </>
          )}
        </>
      )}

      {mode === "file" && (
        <>
          <p className="text-sm text-muted-foreground">
            For a remote gateway: run <code className="font-mono">codex login</code> locally, then
            paste the contents of <code className="font-mono">~/.codex/auth.json</code>.
          </p>
          <Textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder='{ "tokens": { "id_token": "…", "access_token": "…" } }'
            className="min-h-24 font-mono text-xs"
            spellCheck={false}
          />
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="file"
              accept=".json,application/json"
              className="sr-only"
              onChange={async (e) => {
                const file = e.target.files?.[0]
                if (!file) return
                setContent(await file.text())
              }}
            />
            <Upload className="size-3.5" />
            Or choose the file
          </label>
        </>
      )}

      {mode === "apikey" && (
        <>
          <p className="text-sm text-muted-foreground">
            Billed at standard OpenAI API rates rather than your ChatGPT plan.
          </p>
          <Input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-..."
          />
        </>
      )}

      {mode !== "browser" && (
        <Button
          type="button"
          onClick={submitImport}
          disabled={!ready || status === "busy"}
          className="w-full"
        >
          {status === "busy" ? "Importing…" : "Import credentials"}
        </Button>
      )}

      {status === "done" && <p className="text-xs text-emerald-500">{message}</p>}
      {status === "error" && <p className="text-xs text-destructive">{message}</p>}
    </div>
  )
}

interface AddAccountDialogProps {
  /** Provider name (API format, e.g. "xiaomi_mimo"). If set, skips provider dropdown. */
  provider?: string
  /**
   * A custom trigger element. Typed as ReactElement (not ReactNode) because
   * base-ui's `render` prop requires an element, not arbitrary children.
   */
  trigger?: React.ReactElement
  /**
   * An existing account turns the same form into EDIT mode.
   *
   * The two dialogs were separate files holding the same seven fields, the same endpoint branches and
   * the same validation - one POSTing, one PATCHing. Every field added to one was a field somebody had
   * to remember to add to the other, which is exactly how the client-identity select ended up in one
   * and not the other. One component, one form, two verbs.
   */
  account?: {
    id: string
    provider: string
    nickname?: string | null
    priority?: number | null
    endpoint?: string | null
    clientProfile?: string | null
    orgId?: string | null
    sessionCookie?: string | null
    email?: string | null
  }
  /**
   * Controlled mode, for a caller that opens this from a menu.
   *
   * A menu item cannot own the dialog: `DropdownMenuContent` unmounts on select, so a dialog inside
   * it disappears. The caller keeps the state and renders the dialog as a SIBLING of the menu.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

export function AccountDialog({ provider: fixedProvider, trigger, account, open: controlled, onOpenChange }: AddAccountDialogProps) {
  const editing = Boolean(account)
  const [uncontrolled, setUncontrolled] = useState(false)
  const open = controlled ?? uncontrolled
  const setOpen = onOpenChange ?? setUncontrolled
  const [provider, setProvider] = useState(account?.provider ?? fixedProvider ?? "")
  const [nickname, setNickname] = useState(account?.nickname ?? "")
  const [priority, setPriority] = useState(String(account?.priority ?? "1"))
  const [apiKey, setApiKey] = useState("")
  const [email, setEmail] = useState(account?.email ?? "")
  const [password, setPassword] = useState("")
  const [endpoint, setEndpoint] = useState(account?.endpoint ?? "")
  const [sessionCookie, setSessionCookie] = useState("")
  const [orgId, setOrgId] = useState(account?.orgId ?? "")
  /*
   * Which client this account's requests claim to be. Only meaningful for the providers the
   * profiles name, so the control is offered when one applies and hidden otherwise - a select
   * that changes nothing for eleven of twelve providers reads as decoration.
   */
  const [clientProfile, setClientProfile] = useState(account?.clientProfile ?? "")
  /** Providers with an account flow offer OAuth or an API key from one selector. */
  const [authMethod, setAuthMethod] = useState<"oauth" | "api_key">("oauth")
  /** Edit-mode submit is its own request; the create path uses the mutation's own pending flag. */
  const [saving, setSaving] = useState(false)

  const { data: providers } = useProviders()
  const flows = useAccountFlows()
  const createAccount = useCreateAccount()

  useEffect(() => {
    setAuthMethod("oauth")
  }, [provider])

  const isFixed = !!fixedProvider
  const selectedProvider = (providers ?? []).find(
    (p: any) => normalizeProviderName(String(p.name)) === normalizeProviderName(provider),
  )
  const accountFlow = !editing ? (flows.data ?? []).find((entry) => entry.provider === provider) : undefined
  const canChooseAuth = Boolean(accountFlow) && selectedProvider?.type === "api_key"
  const oauthSelected = canChooseAuth && authMethod === "oauth"
  const clientProfiles = clientProfileItems(provider)
  const filteredProviders = (providers ?? []).filter((p: any) => p.name !== "deepseek_web")
  const urlName = toUrlName(provider)
  const endpoints = providerEndpointsFor(provider)

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!nickname.trim()) {
      toast.error("Nickname is required")
      return
    }

    const isDeepSeekWeb = provider === "deepseek" && endpoint === "web"
    const providerName = isDeepSeekWeb ? "deepseek_web" : provider

    if (editing) {
      void saveEdit()
      return
    }

    createAccount.mutate(
      {
        provider: providerName,
        nickname,
        priority: parseInt(priority) || 1,
        apiKey: isDeepSeekWeb ? undefined : (apiKey || undefined),
        email: isDeepSeekWeb ? email : undefined,
        endpoint: endpoint || undefined,
        clientProfile: clientProfile || undefined,
      },
      {
        onSuccess: (data) => {
          if (data?.success === false) {
            toast.error(data?.error?.message ?? "Failed to add account")
          } else {
            toast.success("Account added")
            setOpen(false)
            if (!isFixed) setProvider("")
            setNickname("")
            setPriority("1")
            setApiKey("")
            setEmail("")
            setPassword("")
            setEndpoint("")
            setClientProfile("")
          }
        },
        onError: (err: any) => {
          toast.error(err.response?.data?.error?.message ?? err.message)
        },
      }
    )
  }

  /**
   * Editing a different verb, not a different form.
   *
   * An empty API key means "keep the stored one" - the field is write-only, so clearing it must not
   * wipe a working credential, and `undefined` is what the API reads as "leave it alone".
   */
  const saveEdit = async () => {
    if (!account) return
    setSaving(true)
    try {
      await api.patch(`/accounts/${account.id}`, {
        nickname,
        priority: parseInt(priority) || 0,
        endpoint: endpoint || undefined,
        apiKey: apiKey || undefined,
        sessionCookie: sessionCookie || undefined,
        orgId: orgId || undefined,
        // `""` clears it back to the default; the server treats it the same way as the cookie.
        clientProfile,
      })
      toast.success("Account updated")
      setOpen(false)
      window.location.reload()
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {/*
        A trigger only when nobody else owns the open state: a CONTROLLED dialog is opened by its
        caller (the account row's menu), and drawing a trigger then puts an "Add Account" button or a
        stray pencil inside the row.
      */}
      {controlled !== undefined ? null : (
      <span onClick={() => setOpen(true)}>
        {trigger ??
          (editing ? (
            <Button variant="ghost" size="icon-sm" aria-label="Edit account" title="Edit account">
              <Pencil size={14} />
            </Button>
          ) : (
            <Button>
              <Plus size={16} className="mr-2" />
              Add Account
            </Button>
          ))}
      </span>
      )}

      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="sm:max-w-lg">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>
              {editing
                ? `Edit ${providerLabels[urlName] ?? provider} account`
                : isFixed
                  ? `Add ${providerLabels[urlName] ?? provider} Account`
                  : "Add Provider Account"}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {editing
                ? "Change what this account stores. An empty key keeps the stored one."
                : isFixed
                  ? `Configure your ${providerLabels[urlName] ?? provider} credentials.`
                  : "Configure a new LLM provider account for Waypoint."}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          {/*
            The body scrolls and the submit is pinned to the footer, so the button never leaves the
            screen on a phone where the form is taller than the drawer. The form wraps the body and
            the footer button is tied to it by `form=`, which is the only way to keep a submit
            outside the scrolling element.
          */}
          <form
            id="add-account-form"
            onSubmit={handleSubmit}
            className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 pb-4 sm:-mx-2 sm:px-2 sm:pb-0"
          >
          {canChooseAuth ? (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="account-auth-method">
                Authentication
              </label>
              <Select
                items={AUTH_METHOD_ITEMS}
                value={authMethod}
                onValueChange={(value) => {
                  if (value === "oauth" || value === "api_key") setAuthMethod(value)
                }}
              >
                <SelectTrigger id="account-auth-method" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="oauth">OAuth</SelectItem>
                  <SelectItem value="api_key">API Key</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {/*
            Sign in with the provider's own account, before the key field: the two are alternatives,
            and an account signed in this way stores no key at all. Rendered only when OAuth is the
            selected method and this deployment has a flow for the provider.
          */}
          {oauthSelected ? (
            <ProviderSignIn
              provider={provider}
              onSignedIn={() => {
                setOpen(false)
                createAccount.reset?.()
              }}
            />
          ) : null}

          <div className="space-y-2">
            <label className="text-sm font-medium">Nickname</label>
            <Input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="e.g., My Work Key, Personal Account"
              required
            />
          </div>

          {/*
            Five values, so a Select. It was a Popover + Command palette with a search box, which is
            the control for a list you cannot see the end of - for 1..5 it was three interactions and
            two nested portals to choose a number.
          */}
          <div className={clientProfiles.length > 0 ? "grid grid-cols-2 gap-3" : "space-y-2"}>
          <div className="space-y-2">
            <label className="text-sm font-medium">Priority</label>
            <Select
              items={PRIORITY_ITEMS}
              value={priority || "1"}
              onValueChange={(value) => setPriority(value ?? "1")}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRIORITY_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/*
            Which client the request claims to be.

            Offered only for the providers a profile names - Mistral (a Vibe account is
            refused a bare User-Agent) and the two OpenCode endpoints - because for every other
            provider it would be a control with no reader. "Waypoint" is the default and is what
            the gateway did before this existed.
          */}
          {clientProfiles.length > 0 ? (
            <div className="space-y-2">
              <label className="text-sm font-medium">Client identity</label>
              <Select
                items={clientProfiles}
                value={clientProfile || "waypoint"}
                onValueChange={(v) => setClientProfile(v === "waypoint" ? "" : (v ?? ""))}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Waypoint (default)" />
                </SelectTrigger>
                <SelectContent>
                  {clientProfiles.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          </div>

          {/* Provider selector — only when creating: an account's provider is its identity. */}
          {!isFixed && !editing && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Provider</label>
              <Select
                value={provider}
                onValueChange={(v) => {
                  // base-ui may emit null when cleared; the state is a plain string.
                  if (v == null) return;
                  setProvider(v);
                  setEndpoint(initialEndpointFor(v));
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select a provider" />
                </SelectTrigger>
                <SelectContent>
                  {filteredProviders.map((p: any) => (
                    <SelectItem key={p.name} value={p.name}>
                      <span className="flex items-center gap-2">
                        {/* `providerLogos` is keyed by URL slug, and `p.name` arrives
                            with underscores, so the lookup needs `toUrlName` or every
                            multi-word provider (opencode_zen, github_copilot, ...)
                            renders a broken image. */}
                        <img
                          src={providerLogos[toUrlName(p.name)] ?? remoteLogo(toUrlName(p.name))}
                          alt=""
                          className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
                        />
                        {p.label}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* DeepSeek mode selector */}
          {provider === "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Mode</label>
              <Select value={endpoint} onValueChange={(v) => v != null && setEndpoint(v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select mode" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="api">API (API Key)</SelectItem>
                  <SelectItem value="web">Web (Email + Password)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Endpoint for providers with a single fixed URL — read-only */}
          {endpoints.length === 1 && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Input
                type="url"
                value={endpoint || endpoints[0].url}
                disabled
                className="bg-muted text-muted-foreground"
              />
            </div>
          )}

          {/* Endpoint selector for providers with multiple endpoints */}
          {endpoints.length > 1 && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Select
                items={Object.fromEntries(endpoints.map((ep) => [ep.url, ep.label]))}
                value={endpoint}
                onValueChange={(v) => v != null && setEndpoint(v)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select an endpoint" />
                </SelectTrigger>
                <SelectContent>
                  {endpoints.map((ep) => (
                    <SelectItem key={ep.url} value={ep.url}>
                      {ep.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Custom URL for providers without predefined endpoints */}
          {endpoints.length === 0 && selectedProvider?.type !== "oauth" && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Input
                type="url"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://api.example.com/v1"
              />
            </div>
          )}

          {/*
            OpenCode's console credentials, add and edit alike.

            `opencode_go` is the one provider here with a real metered subscription, and its quota API
            needs BOTH: the whole `Cookie` header (the `auth` cookie alone 401s - the console session
            cookie lives beside it) and the workspace id from the `x-org-id` header, which cannot be
            derived from the cookie because it is a sealed token. Nothing rendered these fields after
            the add and edit dialogs were unified, so the only metered provider on the instance was
            unreadable.
          */}
          {provider.startsWith("opencode") && !oauthSelected ? (
            <>
              <div className="space-y-2">
                <label className="text-sm font-medium">Console cookie</label>
                <Input
                  value={sessionCookie}
                  onChange={(e) => setSessionCookie(e.target.value)}
                  placeholder={
                    editing
                      ? "Leave empty to keep the stored cookie"
                      : "Paste the whole Cookie header from /console/api/go/status"
                  }
                  className="font-mono text-xs"
                  autoComplete="off"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">Workspace id</label>
                <Input
                  value={orgId}
                  onChange={(e) => setOrgId(e.target.value)}
                  placeholder="wrk_… (the x-org-id header)"
                  className="font-mono text-xs"
                  autoComplete="off"
                />
              </div>
            </>
          ) : null}

          {/* API Key for api_key providers (not DeepSeek which has its own) */}
          {selectedProvider?.type === "api_key" &&
            provider !== "deepseek" &&
            !oauthSelected && (
            <div className="space-y-2">
              <label className="text-sm font-medium">API Key</label>
              <Input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={editing ? "Leave empty to keep the stored key" : "sk-..."}
                required={!editing}
              />
            </div>
          )}

          {/* DeepSeek API mode */}
          {provider === "deepseek" && endpoint === "api" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">API Key</label>
              <Input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-..."
                required
              />
            </div>
          )}

          {/* DeepSeek Web mode: add-only, because the PATCH does not carry a password. */}
          {!editing && provider === "deepseek" && endpoint === "web" && (
            <>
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
            </>
          )}

          {/* OAuth: a real flow, not a redirect promise. Copilot uses GitHub's
              device flow — the operator approves a code in the browser and this
              dialog polls until the account exists. */}
          {!editing && selectedProvider?.type === "oauth" && (
            <OAuthDeviceFlow
              provider={provider}
              onDone={() => {
                setOpen(false)
                window.location.reload()
              }}
            />
          )}

          </form>

          {!oauthSelected ? (
            <ResponsiveDialogFooter>
              <Button
                type="submit"
                form="add-account-form"
                className="w-full"
                disabled={!provider || createAccount.isPending || saving}
              >
                {editing ? (saving ? "Saving..." : "Save") : createAccount.isPending ? "Adding..." : "Add Account"}
              </Button>
            </ResponsiveDialogFooter>
          ) : null}
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </>
  )
}

/** Sign-in methods offered when a provider supports both an account flow and a key. */
const AUTH_METHOD_ITEMS = [
  { value: "oauth", label: "OAuth" },
  { value: "api_key", label: "API Key" },
]

/** The priority ladder, in the order it reads: best first. */
const PRIORITY_ITEMS = ["1", "2", "3", "4", "5"].map((value) => ({
  value,
  label: value === "1" ? "1 (highest)" : value,
}))

