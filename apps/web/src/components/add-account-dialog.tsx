import { useEffect, useRef, useState } from "react"
import { useCreateAccount, useProviders } from "@/hooks/useApi"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Check, ChevronsUpDown, Copy, Plus, Upload } from "lucide-react"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { toast } from "sonner"
import { providerLabels, toUrlName } from "@/pages/Providers"
import { providerLogos } from "@/lib/logos"
import { cn } from "@/lib/utils"
import api from "@/lib/api"

const providerEndpoints: Record<string, { label: string; url: string }[]> = {
  openai: [{ label: "OpenAI", url: "https://api.openai.com/v1" }],
  anthropic: [{ label: "Anthropic", url: "https://api.anthropic.com/v1" }],
  mistral: [{ label: "Mistral", url: "https://api.mistral.ai/v1" }],
  google: [{ label: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta/interactions" }],
  groq: [{ label: "Groq", url: "https://api.groq.com/openai/v1" }],
  opencode_zen: [{ label: "OpenCode Zen", url: "https://opencode.ai/zen/v1" }],
  opencode_go: [{ label: "OpenCode Go", url: "https://opencode.ai/zen/go/v1" }],
  deepseek: [
    { label: "API", url: "api" },
    { label: "Web", url: "web" },
  ],
  xiaomi_mimo: [
    { label: "API", url: "https://api.xiaomimimo.com/v1" },
    { label: "Token Plan (Singapore)", url: "https://token-plan-sgp.xiaomimimo.com/v1" },
    { label: "Token Plan (China)", url: "https://token-plan-cn.xiaomimimo.com/v1" },
    { label: "Token Plan (Europe)", url: "https://token-plan-ams.xiaomimimo.com/v1" },
  ],
}

const defaultEndpoints: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  mistral: "https://api.mistral.ai/v1",
  google: "https://generativelanguage.googleapis.com/v1beta/interactions",
  groq: "https://api.groq.com/openai/v1",
  opencode_zen: "https://opencode.ai/zen/v1",
  opencode_go: "https://opencode.ai/zen/go/v1",
}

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
            Signed in through GitHub in a browser tab — no token to paste.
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
}

export function AddAccountDialog({ provider: fixedProvider, trigger }: AddAccountDialogProps) {
  const [open, setOpen] = useState(false)
  const [priorityOpen, setPriorityOpen] = useState(false)
  const [provider, setProvider] = useState(fixedProvider ?? "")
  const [nickname, setNickname] = useState("")
  const [priority, setPriority] = useState("1")
  const [apiKey, setApiKey] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [endpoint, setEndpoint] = useState("")

  const { data: providers } = useProviders()
  const createAccount = useCreateAccount()

  const isFixed = !!fixedProvider
  const selectedProvider = (providers ?? []).find((p: any) => p.name === provider)
  const filteredProviders = (providers ?? []).filter((p: any) => p.name !== "deepseek_web")
  const urlName = toUrlName(provider)

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!nickname.trim()) {
      toast.error("Nickname is required")
      return
    }

    const isDeepSeekWeb = provider === "deepseek" && endpoint === "web"
    const providerName = isDeepSeekWeb ? "deepseek_web" : provider

    createAccount.mutate(
      {
        provider: providerName,
        nickname,
        priority: parseInt(priority) || 1,
        apiKey: isDeepSeekWeb ? undefined : (apiKey || undefined),
        email: isDeepSeekWeb ? email : undefined,
        endpoint: endpoint || undefined,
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
          }
        },
        onError: (err: any) => {
          toast.error(err.response?.data?.error?.message ?? err.message)
        },
      }
    )
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/* base-ui uses `render`, not asChild. A caller-supplied trigger is passed
          through directly; otherwise fall back to the default button. */}
      <DialogTrigger
        render={
          trigger ?? (
            <Button>
              <Plus size={16} className="mr-2" />
              Add Account
            </Button>
          )
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isFixed
              ? `Add ${providerLabels[urlName] ?? provider} Account`
              : "Add Provider Account"}
          </DialogTitle>
          <DialogDescription>
            {isFixed
              ? `Configure your ${providerLabels[urlName] ?? provider} credentials.`
              : "Configure a new LLM provider account for Waypoint."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Nickname</label>
            <Input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="e.g., My Work Key, Personal Account"
              required
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Priority</label>
            <Popover open={priorityOpen} onOpenChange={setPriorityOpen}>
              <PopoverTrigger
                render={
                  <Button
                    variant="outline"
                    role="combobox"
                    aria-expanded={priorityOpen}
                    className="w-full justify-between font-normal"
                  />
                }
              >
                {priority || "1 (highest)"}
                <ChevronsUpDown className="opacity-50" />
              </PopoverTrigger>
              <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0">
                <Command>
                  <CommandInput placeholder="Search priority..." className="h-9" />
                  <CommandList>
                    <CommandEmpty>No priority found.</CommandEmpty>
                    <CommandGroup>
                      {["1", "2", "3", "4", "5"].map((p) => (
                        <CommandItem
                          key={p}
                          value={p}
                          onSelect={(currentValue) => {
                            setPriority(currentValue)
                            setPriorityOpen(false)
                          }}
                        >
                          {p}
                          <Check
                            className={cn(
                              "ml-auto",
                              priority === p ? "opacity-100" : "opacity-0"
                            )}
                          />
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
            <p className="text-xs text-muted-foreground">
              1 = most important, 5 = least. Same priority accounts are used round-robin.
            </p>
          </div>

          {/* Provider selector — only when no fixed provider */}
          {!isFixed && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Provider</label>
              <Select
                value={provider}
                onValueChange={(v) => {
                  // base-ui may emit null when cleared; the state is a plain string.
                  if (v == null) return;
                  setProvider(v);
                  setEndpoint(defaultEndpoints[v] ?? "");
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select a provider" />
                </SelectTrigger>
                <SelectContent>
                  {filteredProviders.map((p: any) => (
                    <SelectItem key={p.name} value={p.name}>
                      <span className="flex items-center gap-2">
                        <img src={providerLogos[p.name]} alt="" className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert" />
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
          {providerEndpoints[provider]?.length === 1 && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Input
                type="url"
                value={endpoint || providerEndpoints[provider][0].url}
                disabled
                className="bg-muted text-muted-foreground"
              />
            </div>
          )}

          {/* Endpoint selector for providers with multiple endpoints */}
          {providerEndpoints[provider]?.length > 1 && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Select value={endpoint} onValueChange={(v) => v != null && setEndpoint(v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select an endpoint" />
                </SelectTrigger>
                <SelectContent>
                  {providerEndpoints[provider].map((ep) => (
                    <SelectItem key={ep.url} value={ep.url}>
                      {ep.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Custom URL for providers without predefined endpoints */}
          {!providerEndpoints[provider] && selectedProvider?.type !== "oauth" && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint <span className="text-muted-foreground">(optional)</span></label>
              <Input
                type="url"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://api.example.com/v1"
              />
            </div>
          )}

          {/* API Key for api_key providers (not DeepSeek which has its own) */}
          {selectedProvider?.type === "api_key" && provider !== "deepseek" && (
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

          {/* DeepSeek Web mode */}
          {provider === "deepseek" && endpoint === "web" && (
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
          {selectedProvider?.type === "oauth" && (
            <OAuthDeviceFlow
              provider={provider}
              onDone={() => {
                setOpen(false)
                window.location.reload()
              }}
            />
          )}

          <Button
            type="submit"
            className="w-full"
            disabled={!provider || createAccount.isPending}
          >
            {createAccount.isPending ? "Adding..." : "Add Account"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}
