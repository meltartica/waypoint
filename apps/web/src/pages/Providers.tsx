import { useAccounts, useProviders } from "@/hooks/useApi"
import { Link } from "react-router-dom"
import { ChevronRight } from "lucide-react"
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"

export const providerLogos: Record<string, string> = {
  openai: "/src/assets/logo/openai.svg",
  anthropic: "/src/assets/logo/claude.svg",
  google: "/src/assets/logo/gemini.svg",
  groq: "/src/assets/logo/groq.svg",
  deepseek: "/src/assets/logo/deepseek.svg",
  "deepseek-web": "/src/assets/logo/deepseek.svg",
  mistral: "/src/assets/logo/mistral.svg",
  ollama: "/src/assets/logo/ollama.svg",
  "github-copilot": "/src/assets/logo/githubcopilot.svg",
  "github-codex": "/src/assets/logo/codex.svg",
  "xiaomi-mimo": "/src/assets/logo/xiaomi.svg",
  "opencode-zen": "/src/assets/logo/opencode.svg",
}

export const providerLabels: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google Gemini",
  groq: "Groq",
  deepseek: "DeepSeek API",
  "deepseek-web": "DeepSeek Web",
  mistral: "Mistral AI",
  ollama: "Ollama",
  "github-copilot": "GitHub Copilot",
  "github-codex": "GitHub Codex",
  "xiaomi-mimo": "Xiaomi MiMo",
  "opencode-zen": "OpenCode Zen",
}

/** Convert provider name from API (underscores) to URL (hyphens) */
export function toUrlName(name: string): string {
  return name.replace(/_/g, "-")
}

/** Convert provider name from URL (hyphens) back to API format (underscores) */
export function toApiName(name: string): string {
  return name.replace(/-/g, "_")
}

export default function Providers() {
  const { data: accounts, isLoading, isError } = useAccounts()
  const { data: providers } = useProviders()

  const allProviders = (providers ?? []).map((p: any) => {
    const account = (accounts ?? []).find((a: any) => a.provider === p.name)
    return { ...p, account, urlName: toUrlName(p.name) }
  })

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-2xl font-bold">Providers</h2>
      </div>

      {isError ? (
        <Card>
          <CardContent className="text-center py-12 text-muted-foreground">
            Unable to load providers
          </CardContent>
        </Card>
      ) : isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i}>
              <CardHeader className="flex flex-row items-center gap-3 space-y-0">
                <Skeleton className="h-5 w-5" />
                <Skeleton className="h-5 w-24" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-5 w-16" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {allProviders.map((provider: any) => (
            <Link key={provider.name} to={`/providers/${provider.urlName}`}>
              <Card className="hover:border-primary/50 transition-colors cursor-pointer group">
                <CardHeader className="flex flex-row items-center gap-3 space-y-0">
                  <img
                    src={providerLogos[provider.urlName]}
                    alt={provider.label}
                    className="h-5 w-5 object-contain dark:grayscale dark:brightness-0 dark:invert"
                  />
                  <CardTitle className="text-base flex-1">{provider.label}</CardTitle>
                  <div className={`h-2 w-2 rounded-full ${provider.account ? "bg-green-500" : "bg-muted-foreground/30"}`} />
                  <ChevronRight size={16} className="text-muted-foreground group-hover:text-foreground transition-colors" />
                </CardHeader>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
