/**
 * One row of the request log, as the API returns it.
 *
 * A type-only module on purpose: the dashboard's summary, the log page and the detail drawer all
 * read this shape, and it used to live inside the table component that rendered it - so every
 * consumer imported a 280-line table just to name a type.
 */
export interface RequestRow {
  id: string
  provider: string
  model: string
  /** models.dev display name; null when the catalog does not know this model. */
  name?: string | null
  inputTokens: number
  outputTokens: number
  cost: number
  /** True when no catalog price matched, so cost is 0 rather than an estimate. */
  unpriced?: boolean
  status: string
  /** HTTP-style status: 200 on success, the upstream code on failure. */
  statusCode?: number | null
  /** Upstream error message, present only on failed rows. */
  error?: string | null
  latencyMs: number
  /** Time to first visible token, ms - streamed requests only. */
  ttftMs?: number | null
  tokensPerSecond?: number | null
  /** Which gateway key made the call. Null for a dashboard JWT. */
  gatewayKeyPrefix?: string | null
  clientIp?: string | null
  clientLocation?: string | null
  userAgent?: string | null
  requestHeaders?: Record<string, string> | null
  responseHeaders?: Record<string, string> | null
  timestamp: string
}
