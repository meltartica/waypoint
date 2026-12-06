/**
 * The fallback adapter: an OpenAI-compatible endpoint for a provider this build has no spec for.
 *
 * The Providers page lists every provider models.dev knows (329 of them), and a list you cannot act
 * on is decoration. Most of those providers speak the OpenAI chat protocol at a base URL - which is
 * all `OpenAICompatibleAdapter` needs - so an account created for one of them routes through this
 * rather than failing the way an unregistered provider does (`ProviderRouter` skips those with
 * `if (!adapter) continue`, and the symptom is "All providers in fallback chain exhausted", which
 * reads as every provider being down).
 *
 * What it deliberately does NOT claim:
 *
 * - **No capabilities.** Tools, vision and `stream_options` are off. A provider advertises what it
 *   accepts, and guessing "yes" turns an unsupported field into a 400 on the first request. The
 *   operator turns them on by giving the provider a spec (one folder, one line in the registry).
 * - **No default endpoint.** `account.endpoint` is authoritative, because models.dev does not carry
 *   a base URL for every provider (many ship only an SDK). The add dialog pre-fills it from the
 *   catalogue when it does.
 * - **No quota, no discovery, no custom auth flow.** Those are per-provider facts; inventing a
 *   default for them would be subtly wrong in twelve different ways.
 */
import { OpenAICompatibleAdapter } from "./openai-compatible.js";
import type { ProviderAdapter, ProviderName } from "@waypoint/types";

/**
 * One instance, not one per provider: the adapter holds only a token counter, and the provider id
 * it reports is what a caller passes at construction. Created lazily so a deployment that never
 * adds an unknown provider never builds it.
 */
const cache = new Map<string, ProviderAdapter>();

export function genericAdapter(provider: string): ProviderAdapter {
  const hit = cache.get(provider);
  if (hit) return hit;

  const adapter = new OpenAICompatibleAdapter({
    // `as ProviderName`: the union names the twelve providers this build knows. A catalogue
    // provider is by definition outside it, and the value is only ever used as a label - routing
    // keys on the account's own `provider` string.
    name: provider as ProviderName,
    defaultEndpoint: undefined,
    tools: false,
    vision: false,
    streamUsage: false,
  });
  cache.set(provider, adapter);
  return adapter;
}
