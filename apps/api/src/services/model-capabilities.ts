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

/**
 * Models the CATALOGUE calls tool-capable that cannot actually emit a tool call.
 *
 * Measured, not guessed: asked for a document with `create_document` on the table,
 * `deepseek-v4-1-flash-1017` (Mistral) answered with pseudo-code in the message body -
 * `<function_call>create_document(title=…, content="""…""")</function_call>` - and no structured
 * `tool_calls`. The gateway cannot execute that, so the person got raw markup in the bubble instead of a
 * file. Offering a tool to a model that answers in prose about it is worse than not offering it: with the
 * tool withheld and the document instruction in place, the same model writes the document itself, which
 * the reply's Download button turns into the file.
 *
 * A short, evidenced list is the right shape here. Anything broader would be guessing on every DeepSeek
 * or Qwen id, and the catalogue is right for the models that do speak the protocol.
 */
const CANNOT_EMIT_TOOL_CALLS = new Set(["deepseek-v4-1-flash-1017"]);

/** Whether the catalogue says this model accepts tools. */
export async function modelTakesTools(model: string): Promise<boolean> {
  if (CANNOT_EMIT_TOOL_CALLS.has(model)) return false;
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
