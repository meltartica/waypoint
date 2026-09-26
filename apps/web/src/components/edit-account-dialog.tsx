import { useState } from "react"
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
import { Settings2 } from "lucide-react"
import api from "@/lib/api"
import { toast } from "sonner"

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

interface EditAccountDialogProps {
  account: {
    id: string
    provider: string
    email?: string
    endpoint?: string
    apiKeyMasked?: string
    nickname?: string
    priority?: number
    /** Whether a dashboard cookie is already stored (the value never leaves the API). */
    hasSessionCookie?: boolean
    /** OpenCode console organisation id (`wrk_…`); not a secret. */
    orgId?: string
  }
  /**
   * A custom trigger element. Typed as ReactElement (not ReactNode) because
   * base-ui's `render` prop requires an element, not arbitrary children.
   */
  trigger?: React.ReactElement
}

export function EditAccountDialog({ account, trigger }: EditAccountDialogProps) {
  const [open, setOpen] = useState(false)
  const [nickname, setNickname] = useState(account.nickname ?? "")
  const [priority, setPriority] = useState(String(account.priority ?? 1))
  const [endpoint, setEndpoint] = useState(account.endpoint ?? "")
  const [apiKey, setApiKey] = useState("")
  const [email, setEmail] = useState(account.email ?? "")
  const [password, setPassword] = useState("")
  const [sessionCookie, setSessionCookie] = useState("")
  const [orgId, setOrgId] = useState(account.orgId ?? "")
  const [isSaving, setIsSaving] = useState(false)

  const hasEndpointDropdown = !!providerEndpoints[account.provider]

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!nickname.trim()) {
      toast.error("Nickname is required")
      return
    }
    setIsSaving(true)

    try {
      const { data } = await api.patch(`/accounts/${account.id}`, {
        nickname,
        priority: parseInt(priority) || 1,
        endpoint: endpoint || undefined,
        apiKey: apiKey || undefined,
        sessionCookie: sessionCookie || undefined,
        orgId: orgId || undefined,
      })

      if (data.success) {
        toast.success("Account updated")
        setOpen(false)
        window.location.reload()
      } else {
        toast.error(data.error?.message ?? "Failed to save")
      }
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/* base-ui uses `render`, not asChild. */}
      <DialogTrigger
        render={
          trigger ?? (
            <Button variant="ghost" size="icon" className="h-8 w-8">
              <Settings2 size={14} />
            </Button>
          )
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit Account</DialogTitle>
          <DialogDescription>
            Update settings for this account.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSave} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Nickname</label>
            <Input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="e.g., My Work Key, Personal Account"
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Priority</label>
            <Input
              type="number"
              min={1}
              max={100}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              placeholder="1"
            />
            <p className="text-xs text-muted-foreground">
              1 = most important, higher numbers = lower priority.
            </p>
          </div>

          {/* Endpoint — read-only for single fixed URL */}
          {providerEndpoints[account.provider]?.length === 1 ? (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Input
                type="url"
                value={endpoint || providerEndpoints[account.provider][0].url}
                disabled
                className="bg-muted text-muted-foreground"
              />
            </div>
          ) : hasEndpointDropdown ? (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Select value={endpoint} onValueChange={(v) => v != null && setEndpoint(v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select an endpoint" />
                </SelectTrigger>
                <SelectContent>
                  {providerEndpoints[account.provider].map((ep) => (
                    <SelectItem key={ep.url} value={ep.url}>
                      {ep.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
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

          {/* DeepSeek Web mode fields */}
          {account.provider === "deepseek" && endpoint === "web" && (
            <>
              <div className="space-y-2">
                <label className="text-sm font-medium">Email</label>
                <Input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">Password</label>
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                />
              </div>
            </>
          )}

          {/* API Key — show current masked + new input */}
          {account.provider !== "deepseek" || endpoint === "api" ? (
            <>
              <div className="space-y-2">
                <label className="text-sm font-medium">Current API Key</label>
                <Input
                  value={account.apiKeyMasked ?? "••••••••"}
                  disabled
                  className="font-mono text-sm"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">New API Key <span className="text-muted-foreground">(optional)</span></label>
                <Input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Leave blank to keep current key"
                />
              </div>
            </>
          ) : null}

          {/* OpenCode quota — its console API needs both of these. */}
          {(account.provider === "opencode_go" || account.provider === "opencode_zen") && (
            <>
              <div className="space-y-2">
                <label className="text-sm font-medium">
                  Workspace ID{" "}
                  <span className="text-muted-foreground">(for quota)</span>
                </label>
                <Input
                  value={orgId}
                  onChange={(e) => setOrgId(e.target.value)}
                  placeholder="wrk_…"
                  className="font-mono text-sm"
                />
                <p className="text-xs text-muted-foreground">
                  The <code>x-org-id</code> header from the console request below. The quota API
                  requires it and it cannot be read out of the cookie.
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">
                  Session cookie{" "}
                  <span className="text-muted-foreground">(for quota)</span>
                </label>
                <Input
                  type="password"
                  value={sessionCookie}
                  onChange={(e) => setSessionCookie(e.target.value)}
                  placeholder={
                    account.hasSessionCookie
                      ? "Cookie stored — paste to replace"
                      : "auth=Fe26.2**…; __Host-console_session=st_…"
                  }
                />
                <p className="text-xs text-muted-foreground">
                  On opencode.ai open DevTools → Network, click the{" "}
                  <code>/console/api/go/status</code> request, and copy its whole{" "}
                  <strong>Cookie</strong> header (both <code>auth</code> and{" "}
                  <code>__Host-console_session</code>) plus the <code>x-org-id</code> header. The{" "}
                  <code>auth</code> cookie on its own is rejected — the console requires both.
                </p>
              </div>
            </>
          )}

          <Button type="submit" className="w-full" disabled={isSaving}>
            {isSaving ? "Saving..." : "Save Changes"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}
