import { useState } from "react"
import { useCreateAccount } from "@/hooks/useApi"
import { useProviders } from "@/hooks/useApi"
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
import { Plus } from "lucide-react"
import { toast } from "sonner"

const providerEndpoints: Record<string, { label: string; url: string }[]> = {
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

const providerLogos: Record<string, string> = {
  openai: "/src/assets/logo/openai.svg",
  anthropic: "/src/assets/logo/claude.svg",
  google: "/src/assets/logo/gemini.svg",
  groq: "/src/assets/logo/groq.svg",
  deepseek: "/src/assets/logo/deepseek.svg",
  mistral: "/src/assets/logo/mistral.svg",
  ollama: "/src/assets/logo/ollama.svg",
  "github-copilot": "/src/assets/logo/githubcopilot.svg",
  "github-codex": "/src/assets/logo/codex.svg",
  "xiaomi-mimo": "/src/assets/logo/xiaomi.svg",
  "opencode-zen": "/src/assets/logo/opencode.svg",
}

export function AddAccountDialog() {
  const [open, setOpen] = useState(false)
  const [provider, setProvider] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [endpoint, setEndpoint] = useState("")

  const { data: providers } = useProviders()
  const createAccount = useCreateAccount()

  const selectedProvider = (providers ?? []).find((p: any) => p.name === provider)

  // Filter out deepseek_web since it's merged into deepseek
  const filteredProviders = (providers ?? []).filter((p: any) => p.name !== "deepseek_web")

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()

    // For DeepSeek Web mode, use different fields
    const isDeepSeekWeb = provider === "deepseek" && endpoint === "web"
    const providerName = isDeepSeekWeb ? "deepseek_web" : provider

    createAccount.mutate(
      {
        provider: providerName,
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
            setProvider("")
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
      <DialogTrigger asChild>
        <Button>
          <Plus size={16} className="mr-2" />
          Add Account
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Provider Account</DialogTitle>
          <DialogDescription>
            Configure a new LLM provider account for Waypoint.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Provider</label>
            <Select value={provider} onValueChange={(v) => { setProvider(v); setEndpoint(""); }}>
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

          {/* DeepSeek mode selector */}
          {provider === "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Mode</label>
              <Select value={endpoint} onValueChange={setEndpoint}>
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

          {/* API Key field for API-based providers */}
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

          {selectedProvider?.type === "oauth" && (
            <p className="text-sm text-muted-foreground">
              OAuth flow will redirect you to the provider&apos;s authorization page.
            </p>
          )}

          {/* Endpoint selector for providers with predefined endpoints (MiMo) */}
          {providerEndpoints[provider] && provider !== "deepseek" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Endpoint</label>
              <Select value={endpoint} onValueChange={setEndpoint}>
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

          {/* Custom URL for other providers */}
          {!providerEndpoints[provider] && selectedProvider?.type !== "oauth" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Custom URL <span className="text-muted-foreground">(optional)</span></label>
              <Input
                type="url"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://api.example.com/v1"
              />
              <p className="text-xs text-muted-foreground">
                Override the default API endpoint for this provider.
              </p>
            </div>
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
