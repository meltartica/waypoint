import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { JsonActions } from "@/components/json-actions"
import { providerLabels, toUrlName } from "@/pages/Providers"

/**
 * The fields available for one request.
 *
 * Mirrors what the gateway actually stores. Fields that are legitimately absent
 * (older rows, or background calls with no HTTP request) render as "-" / empty
 * rather than being guessed.
 */
export interface RequestDetail {
  id: string
  provider: string
  model: string
  name?: string | null
  status: string
  statusCode?: number | null
  error?: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cost: number
  unpriced?: boolean
  latencyMs: number
  ttftMs?: number | null
  tokensPerSecond?: number | null
  /** Which gateway key made the call. Null for a dashboard JWT. */
  gatewayKeyPrefix?: string | null
  /** Caller address, location, and `User-Agent`. */
  clientIp?: string | null
  clientLocation?: string | null
  userAgent?: string | null
  /** Sanitized HTTP headers, secrets redacted. Null on rows before capture. */
  requestHeaders?: Record<string, string> | null
  responseHeaders?: Record<string, string> | null
  timestamp: string
}

function formatNumber(n: number | undefined | null): string {
  if (n == null) return "-"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  return `${ms} ms`
}

function Panel({
  title,
  meta,
  children,
  className,
}: {
  title: string
  meta?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <section
      className={`min-w-0 rounded-xl border border-border/80 bg-card p-4 ${className ?? ""}`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold tracking-tight text-foreground">{title}</h4>
        {meta ? <span className="text-[11px] text-muted-foreground">{meta}</span> : null}
      </div>
      {children}
    </section>
  )
}

function Stat({
  label,
  value,
  mono,
  className,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
  className?: string
}) {
  return (
    <div className={`min-w-0 ${className ?? ""}`}>
      <dt className="text-[11px] leading-4 text-muted-foreground">{label}</dt>
      <dd
        className={`mt-0.5 break-words text-foreground ${
          mono ? "font-mono text-xs leading-5" : "text-sm font-medium tabular-nums"
        }`}
      >
        {value ?? "-"}
      </dd>
    </div>
  )
}

function MetaItem({
  label,
  value,
  mono,
  className,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
  className?: string
}) {
  return (
    <div className={`min-w-0 rounded-lg bg-muted/40 px-3 py-2 ${className ?? ""}`}>
      <dt className="text-[11px] leading-4 text-muted-foreground">{label}</dt>
      <dd
        className={`mt-0.5 break-words text-foreground ${
          mono ? "font-mono text-xs leading-5" : "text-xs font-medium"
        }`}
      >
        {value ?? "-"}
      </dd>
    </div>
  )
}

function HeaderBlock({ title, headers }: { title: string; headers?: Record<string, string> | null }) {
  const entries = Object.entries(headers ?? {})
  return (
    <Panel title={title} meta={entries.length > 0 ? `${entries.length}` : undefined}>
      {entries.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">No headers recorded.</p>
      ) : (
        <div className="mt-3 overflow-hidden rounded-lg border border-border/70 bg-muted/30">
          <ScrollArea className="-ms-1 -me-2.5 min-w-0" viewportClassName="ps-1 pe-2.5" viewportStyle={{ maxHeight: "15rem" }}>
            <dl className="divide-y divide-border/60 font-mono text-[11px] leading-5">
              {entries.map(([key, value]) => (
                <div
                  key={key}
                  className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-0.5 px-3 py-1.5 sm:grid-cols-[minmax(7rem,11rem)_minmax(0,1fr)]"
                >
                  <dt className="min-w-0 break-words text-muted-foreground">{key}</dt>
                  <dd className="min-w-0 break-words whitespace-pre-wrap text-foreground">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          </ScrollArea>
        </div>
      )}
    </Panel>
  )
}

/** The JSON handed to Copy/Download — the panel's own data plus identity fields. */
export function requestToJson(req: RequestDetail) {
  return {
    id: req.id,
    timestamp: req.timestamp,
    statusCode: req.statusCode ?? null,
    status: req.status,
    endpoint: "/v1/chat/completions",
    method: "POST",
    streaming: req.ttftMs != null,
    protocol: "openai-chat",
    provider: req.provider,
    model: { requested: req.model, name: req.name ?? null },
    latencyMs: req.latencyMs,
    ttftMs: req.ttftMs ?? null,
    tokensPerSecond: req.tokensPerSecond ?? null,
    tokens: {
      input: req.inputTokens,
      output: req.outputTokens,
      cacheRead: req.cacheReadTokens ?? 0,
      cacheWrite: req.cacheWriteTokens ?? 0,
    },
    cost: { total: req.cost, currency: "USD", unpriced: req.unpriced ?? false },
    error: req.error ?? null,
    caller: {
      gatewayKeyPrefix: req.gatewayKeyPrefix ?? null,
      clientIp: req.clientIp ?? null,
      clientLocation: req.clientLocation ?? null,
      userAgent: req.userAgent ?? null,
    },
    requestHeaders: req.requestHeaders ?? null,
    responseHeaders: req.responseHeaders ?? null,
  }
}

export function RequestDetailPanel({ req }: { req: RequestDetail }) {
  return (
    <div className="min-w-0 space-y-4">
        {/* Status and model live in the dialog title; this header keeps when + actions. */}
        <section className="min-w-0 rounded-xl border border-border/80 bg-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-medium text-muted-foreground">Request time</p>
              <p className="mt-1 text-sm font-medium tabular-nums">
                {new Date(req.timestamp).toLocaleString()}
              </p>
            </div>
            <JsonActions
              data={requestToJson(req)}
              filename={`request-${req.id}`}
              className="flex flex-wrap gap-2"
            />
          </div>
          <dl className="mt-4 grid grid-cols-2 gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2.5 min-[420px]:grid-cols-3">
            <Stat label="Duration" value={formatDuration(req.latencyMs)} />
            <Stat
              label="Tokens"
              value={formatNumber(req.inputTokens + req.outputTokens)}
            />
            <Stat
              label="Cost"
              value={
                req.unpriced ? <Badge variant="outline">unpriced</Badge> : `$${req.cost.toFixed(6)}`
              }
            />
          </dl>
        </section>

        <section className="min-w-0 rounded-xl border border-border/80 bg-card p-4">
          <h4 className="text-sm font-semibold tracking-tight text-foreground">Request</h4>
          <dl className="mt-3 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
            <MetaItem label="Request ID" value={req.id} mono className="sm:col-span-2" />
            <MetaItem label="Endpoint" value="/v1/chat/completions" mono />
            <MetaItem label="Method" value="POST" />
            <MetaItem label="Streaming" value={req.ttftMs != null ? "Yes" : "No"} />
            <MetaItem label="Protocol" value="openai-chat" mono />
            {/*
              Attribution. Rendered only when recorded: a dashboard call has no key
              behind it, and rows written before these columns were filled have none
              either, so a blank row would read as a bug. "-" is the documented
              rendering for a value that is genuinely absent.
            */}
            <MetaItem label="API key" value={req.gatewayKeyPrefix ?? "-"} mono />
            <MetaItem label="Client IP" value={req.clientIp ?? "-"} mono />
            <MetaItem label="Client location" value={req.clientLocation ?? "-"} />
            <MetaItem
              label="User agent"
              value={req.userAgent ?? "-"}
              className="sm:col-span-2"
            />
          </dl>
          {req.error ? (
            <div className="mt-3 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2.5">
              <p className="text-[11px] font-medium text-destructive">Error</p>
              <p className="mt-1 break-words text-xs text-destructive">{req.error}</p>
            </div>
          ) : null}
        </section>

        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <Panel title="Timing">
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
              <Stat
                label="Time to first token"
                value={req.ttftMs != null ? formatDuration(req.ttftMs) : "-"}
              />
              <Stat label="Duration" value={formatDuration(req.latencyMs)} />
              <Stat
                label="Output rate"
                value={
                  req.tokensPerSecond != null
                    ? `${req.tokensPerSecond.toFixed(1)} tok/s`
                    : "-"
                }
              />
            </dl>
          </Panel>

          <Panel title="Model">
            <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-3">
              <Stat label="Requested" value={req.model} mono />
              <Stat
                label="Provider"
                value={providerLabels[toUrlName(req.provider)] ?? req.provider}
              />
            </dl>
          </Panel>

          <Panel title="Tokens">
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
              <Stat label="Input" value={formatNumber(req.inputTokens)} />
              <Stat label="Output" value={formatNumber(req.outputTokens)} />
              <Stat label="Cache read" value={formatNumber(req.cacheReadTokens ?? 0)} />
              <Stat label="Cache write" value={formatNumber(req.cacheWriteTokens ?? 0)} />
            </dl>
          </Panel>

          <Panel title="Cost">
            <dl className="mt-3">
              <dt className="text-[11px] leading-4 text-muted-foreground">Total</dt>
              <dd className="mt-1 text-lg font-semibold tracking-tight tabular-nums">
                {req.unpriced ? (
                  <Badge variant="outline">unpriced</Badge>
                ) : (
                  `$${req.cost.toFixed(6)}`
                )}
              </dd>
            </dl>
          </Panel>
        </div>

        <HeaderBlock title="Request headers" headers={req.requestHeaders} />
        <HeaderBlock title="Response headers" headers={req.responseHeaders} />
    </div>
  )
}
