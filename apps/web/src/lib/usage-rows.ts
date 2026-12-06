/**
 * The two breakdown rows the dashboard renders: per model and per user.
 *
 * Types only, and moved out of the table components that used to own them - the cards (and the
 * drawers beside them) need to name a row without importing an 84-line table for it.
 */

export interface ModelUsageRow {
  model: string
  /** The provider that served most of this model's requests; draws the mark. */
  provider?: string
  /** models.dev display name; falls back to the id when absent. */
  name?: string | null
  requests: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  cost: number
}

export interface UserUsageRow {
  id: string
  user: string
  email: string
  requests: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  cost: number
  lastUsed: string | null
}
