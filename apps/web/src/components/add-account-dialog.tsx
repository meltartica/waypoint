import { useState } from "react"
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
import { Check, ChevronsUpDown, Plus } from "lucide-react"
import { toast } from "sonner"
import { providerLabels, toUrlName } from "@/pages/Providers"
import { cn } from "@/lib/utils"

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

const providerLogos: Record<string, string> = {
  openai: "/src/assets/logo/openai.svg",
  anthropic: "/src/assets/logo/claude.svg",
  google: "/src/assets/logo/gemini.svg",
  groq: "/src/assets/logo/groq.svg",
  deepseek: "/src/assets/logo/deepseek.svg",
  mistral: "/src/assets/logo/mistral.svg",
  "github-copilot": "/src/assets/logo/githubcopilot.svg",
  "github-codex": "/src/assets/logo/codex.svg",
  "xiaomi-mimo": "/src/assets/logo/xiaomi.svg",
  "opencode-zen": "/src/assets/logo/opencode.svg",
  "opencode-go": "/src/assets/logo/opencode.svg",
}

interface AddAccountDialogProps {
  /** Provider name (API format, e.g. "xiaomi_mimo"). If set, skips provider dropdown. */
  provider?: string
  trigger?: React.ReactNode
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
      <DialogTrigger asChild>
        {trigger || (
          <Button>
            <Plus size={16} className="mr-2" />
            Add Account
          </Button>
        )}
      </DialogTrigger>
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
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  role="combobox"
                  aria-expanded={priorityOpen}
                  className="w-full justify-between font-normal"
                >
                  {priority || "1 (highest)"}
                  <ChevronsUpDown className="opacity-50" />
                </Button>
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
              <Select value={provider} onValueChange={(v) => { setProvider(v); setEndpoint(defaultEndpoints[v] ?? ""); }}>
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

          {/* OAuth notice */}
          {selectedProvider?.type === "oauth" && (
            <p className="text-sm text-muted-foreground">
              OAuth flow will redirect you to the provider&apos;s authorization page.
            </p>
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
