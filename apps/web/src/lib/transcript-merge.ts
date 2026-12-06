/**
 * Keep the attribution a transcript already knows when the server's copy lacks it.
 *
 * A turn's provider is the ROUTER's decision and it travels on the terminal stream event, so the
 * server row carries `provider: null` for as long as the turn is running - which is exactly when the
 * client is rendering it. Re-hydrating the transcript mid-turn (a new conversation being created, a
 * poll, another device) therefore used to replace "Groq" with nothing, and the header fell back to
 * the literal "AI" one second after sending.
 *
 * Only provider and model are merged. Content, segments and the footer's measurements stay the
 * server's, because those are the things a poll or another device actually wrote.
 */
export function mergeAttribution<T extends { id: string; provider?: string; model?: string }>(
  next: T[],
  previous: T[],
): T[] {
  if (previous.length === 0) return next
  const known = new Map(previous.map((message) => [message.id, message]))
  return next.map((message) => {
    const mine = known.get(message.id)
    if (!mine) return message
    return {
      ...message,
      provider: message.provider ?? mine.provider,
      model: message.model ?? mine.model,
    }
  })
}
