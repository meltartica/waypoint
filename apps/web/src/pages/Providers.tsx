import { useEffect, useRef, useState } from "react"
import { useAccounts, useProviders } from "@/hooks/useApi"
import { Link } from "react-router-dom"
import { ChevronRight } from "lucide-react"
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"

// Built from static asset imports so the URLs resolve in dev AND in the built
// dist/ (hardcoded "/src/..." paths 404 behind nginx). Imported here for
// local use and re-exported so existing `from "./Providers"` consumers keep
// working.
import { providerLogos } from "@/lib/logos"
export { providerLogos }

/**
 * Labels come from the catalogue the API serves (`GET /providers`), not from a
 * local table: the same list already drives the endpoint pickers, and a second
 * copy is how a provider ends up labelled with its raw id on one page and its
 * proper name on another. `lib/provider-catalog.ts` holds the fallback.
 */
export { providerLabels } from "@/lib/provider-catalog"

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

  /**
   * `deepseek_web` is a routing target, not a provider the operator picks: it is
   * reached by choosing "Web" under DeepSeek, which the add dialog translates
   * into this id. Listing it here would offer a card whose Add Account button
   * has nothing to ask for, so it is filtered out of both this page and the
   * dialog's provider list.
   */
  const allProviders = (providers ?? [])
    .filter((p: any) => p.name !== "deepseek_web")
    .map((p: any) => {
      const account = (accounts ?? []).find((a: any) => a.provider === p.name)
      return { ...p, account, urlName: toUrlName(p.name) }
    })

  // Measure the actual content width (sidebar included) and pick 1-5 columns
  // so cards stay ~280px+. ResizeObserver reacts to window and sidebar changes.
  const gridRef = useRef<HTMLDivElement>(null)
  const [cols, setCols] = useState(1)
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    const update = () => setCols(Math.max(1, Math.min(5, Math.floor(el.clientWidth / 280))))
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const gridCols = ["grid-cols-1", "grid-cols-2", "grid-cols-3", "grid-cols-4", "grid-cols-5"][cols - 1]
  const connected = allProviders.filter((p: any) => p.account).length

  return (
    <div ref={gridRef}>
      {/* Routing lives in Settings: which account pays is an operating decision, not a
          property of the provider list this page is about. */}
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="max-w-3xl">
          <h2 className="text-lg font-semibold">Providers</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Every provider Waypoint can route to. A filled dot marks one with a connected account.
          </p>
        </div>
        {isLoading || isError ? null : (
          <span className="text-xs text-muted-foreground">
            {connected} of {allProviders.length} connected
          </span>
        )}
      </div>

      {isError ? (
        <Card>
          <CardContent className="text-center py-12 text-muted-foreground">
            Unable to load providers
          </CardContent>
        </Card>
      ) : isLoading ? (
        <div className={`grid ${gridCols} gap-4`}>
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
        <div className={`grid ${gridCols} gap-4`}>
          {allProviders.map((provider: any) => (
            <Link key={provider.name} to={`/console/providers/${provider.urlName}`}>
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
