/**
 * What a MODEL can do, as opposed to what its provider's wire format accepts.
 *
 * Tool support is the case that made this distinction necessary: Groq speaks one OpenAI-compatible
 * protocol, and its older models reject a `tools` array while gpt-oss-120b takes one. A per-provider
 * flag could only ever be a compromise between those two, and the compromise silently dropped the
 * tool surface for models that support it - which surfaced as the model refusing to search.
 *
 * The catalogue is the authority. `undefined` (a model it does not know) means "do not narrow":
 * refusing tools over missing metadata would break callers on a price snapshot that lags a
 * provider's release, which is a much worse failure than one 400 from an over-eager model.
 */
import { buildModelCatalog, type CatalogEntry } from "./model-catalog.js";

/** Whether the catalogue says this model accepts tools. */
export async function modelTakesTools(model: string): Promise<boolean> {
  try {
    const catalog: CatalogEntry[] = await buildModelCatalog();
    const entry = catalog.find((candidate) => candidate.id === model);
    if (!entry) return true;
    const config = entry.config as { tool_call?: unknown } | null;
    // Absent is NOT "no": models.dev omits the flag for entries it has not characterised, and the
    // catalogue UI treats `true` as the only positive signal. Narrowing happens on an explicit
    // `false` alone, so an uncharacterised model keeps the caller's tools.
    return config?.tool_call !== false;
  } catch {
    return true;
  }
}
