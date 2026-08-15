import { useEffect, useState } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Activity, Server, Database, Clock, Tag, Info } from "lucide-react"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card"

interface HealthData {
  status: string
  version: string
  uptime: number
  timestamp: string
  services: {
    api: { status: string; history: string[] }
    database: { status: string; history: string[] }
  }
}

function statusBadge(status: string) {
  switch (status) {
    case "ok":
      return <Badge className="bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/15">Operational</Badge>
    case "degraded":
      return <Badge variant="secondary" className="bg-amber-500/15 text-amber-500">Degraded</Badge>
    case "down":
      return <Badge variant="destructive">Down</Badge>
    default:
      return <Badge variant="secondary">Unknown</Badge>
  }
}

function statusColor(status: string) {
  switch (status) {
    case "ok":
      return "bg-emerald-500"
    case "degraded":
      return "bg-amber-500"
    case "down":
      return "bg-red-500"
    default:
      return "bg-muted"
  }
}

function formatUptime(seconds: number) {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}d ${h}h ${m}m`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function uptimePercent(history: string[]) {
  const known = history.filter((s) => s !== "unknown")
  if (known.length === 0) return "0.00"
  const ok = known.filter((s) => s === "ok").length
  return ((ok / known.length) * 100).toFixed(2)
}

export default function Health() {
  const [data, setData] = useState<HealthData | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const fetchHealth = async () => {
      try {
        const res = await fetch("/api/health")
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = await res.json()
        if (!cancelled) {
          setData(json)
          setError(null)
        }
      } catch (e: any) {
        if (!cancelled) setError(e.message ?? "Failed to fetch health")
      }
    }
    fetchHealth()
    const timer = setInterval(fetchHealth, 30000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  const services = data
    ? [
        { name: "API", description: "The Waypoint API gateway. Routes requests to configured providers and records usage.", icon: <Server className="h-4 w-4" />, status: data.services.api.status, history: data.services.api.history },
        { name: "Database", description: "PostgreSQL backing store for accounts, keys, settings, and request logs.", icon: <Database className="h-4 w-4" />, status: data.services.database.status, history: data.services.database.history },
      ]
    : null

  return (
    <div className="w-full max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
      {/* Header */}
      <div>
        <h2 className="text-2xl font-bold">System Status</h2>
        <p className="text-sm text-muted-foreground">
          Live operational snapshot for Waypoint core services.
        </p>
      </div>

      {/* Per-service uptime graphs */}
      {services ? (
        services.map((s) => (
          <ServiceGraph key={s.name} name={s.name} description={s.description} icon={s.icon} status={s.status} history={s.history} />
        ))
      ) : (
        <>
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </>
      )}

      {/* Version & uptime */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
              <Tag className="h-4 w-4" /> Version
            </CardTitle>
          </CardHeader>
          <CardContent>
            {data ? (
              <div className="text-xl font-bold">{data.version}</div>
            ) : (
              <Skeleton className="h-7 w-20" />
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
              <Clock className="h-4 w-4" /> Uptime
            </CardTitle>
          </CardHeader>
          <CardContent>
            {data ? (
              <div className="text-xl font-bold">{formatUptime(data.uptime)}</div>
            ) : (
              <Skeleton className="h-7 w-24" />
            )}
          </CardContent>
        </Card>
      </div>

      {error && (
        <Card>
          <CardContent className="text-sm text-destructive flex items-center gap-2">
            <Activity className="h-4 w-4" />
            Health check failed: {error}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

function ServiceGraph({
  name,
  description,
  icon,
  status,
  history,
}: {
  name: string
  description: string
  icon: React.ReactNode
  status: string
  history: string[]
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">{icon}</span>
          <CardTitle className="text-sm font-medium">{name}</CardTitle>
          <HoverCard>
            <HoverCardTrigger className="cursor-help">
              <Info className="h-3.5 w-3.5 text-muted-foreground" />
            </HoverCardTrigger>
            <HoverCardContent className="w-72">
              <div className="space-y-1">
                <div className="font-semibold">{name}</div>
                <div className="text-sm text-muted-foreground">{description}</div>
              </div>
            </HoverCardContent>
          </HoverCard>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">{uptimePercent(history)}% uptime</span>
          {statusBadge(status)}
        </div>
      </CardHeader>
      <CardContent>
        <div className="space-y-2">
          {/* 90-day uptime bar */}
          <div className="flex gap-[3px]">
            {history.map((s, i) => (
              <div
                key={i}
                title={`${s}`}
                className={`flex-1 h-8 rounded-sm ${statusColor(s)} opacity-80`}
              />
            ))}
          </div>
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>90 days ago</span>
            <span>Today</span>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
