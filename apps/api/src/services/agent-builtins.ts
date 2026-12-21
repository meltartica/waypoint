/**
 * The gateway's own tools, dispatched by name.
 *
 * Every built-in answers with the same contract: a tool RESULT, never a thrown request. A search
 * with no results, an unreachable page, a sandbox that is down and a missing encryption key all
 * come back as text the model can act on, because the alternative is failing a turn over a tool
 * the gateway chose to offer.
 *
 * Kept out of `mcp-agent.ts` so that file stays about the LOOP - partitioning calls, running them
 * in parallel, preserving the model's order - rather than about five unrelated tools.
 */
import { WEB_SEARCH_TOOL, resultsToToolText, webSearch } from "./web-search.js";
import { FETCH_URL_TOOL, fetchUrl, pageToToolText } from "./web-fetch.js";
import { REMEMBER_TOOL, remember } from "./memory-tool.js";
import { KNOWLEDGE_SEARCH_TOOL, searchKnowledge } from "./knowledge-tool.js";
import { LOAD_SKILL_TOOL, loadSkillForTool } from "./skill-tool.js";
import { PYTHON_TOOL, pythonResultToToolText, runPython } from "./python-sandbox.js";
import { CREATE_DOCUMENT_TOOL, createDocument, type DocumentArtifact } from "./document-tool.js";

export interface BuiltinScope {
  userId?: string;
  conversationId?: string | null;
}

/**
 * Every name this file answers to.
 *
 * The same list the dispatcher checks, exported so `partitionToolCalls` cannot drift from it -
 * checking only the `mcp__` prefix once classified `web_search` as a CLIENT call, so nobody ran
 * it and the turn ended with tool calls and no answer.
 */
export const GATEWAY_BUILTIN_NAMES = new Set([
  WEB_SEARCH_TOOL.name,
  FETCH_URL_TOOL.name,
  REMEMBER_TOOL.name,
  KNOWLEDGE_SEARCH_TOOL.name,
  LOAD_SKILL_TOOL.name,
  PYTHON_TOOL.name,
  CREATE_DOCUMENT_TOOL.name,
]);

/** What a built-in answers with; `mcp-agent` wraps it in its own exchange shape. */
export interface BuiltinResult {
  ok: boolean;
  content: string;
  /**
   * A file the answer produced. Carried beside the result rather than inside it, because the model
   * reads `content` and the TRANSCRIPT needs the artifact: the download card is rendered from it.
   */
  document?: DocumentArtifact;
}

/**
 * Run one gateway tool, or return null when the name is not one of ours.
 *
 * `null` is the signal to fall through to MCP, so a name this function does not recognise is
 * never swallowed here.
 */
export async function gatewayBuiltin(
  call: { name: string },
  args: unknown,
  scope: BuiltinScope | undefined,
): Promise<BuiltinResult | null> {
  /* Search is gateway-owned, so it is handled here rather than given a fake MCP registration. */
  if (call.name === WEB_SEARCH_TOOL.name) {
    const query = String((args as any)?.query ?? "").trim();
    const response = await webSearch(query);
    // An empty result set is a FAILED call for logging, but the model still needs the
    // text: it must be told there were no results so it can say so, not invent an answer.
    return { ok: response.results.length > 0, content: resultsToToolText(response) };
  }

  /* `knowledge_search`: the model asks its own question of the person's notes. */
  if (call.name === KNOWLEDGE_SEARCH_TOOL.name) {
    const result = await searchKnowledge(
      { userId: scope?.userId ?? "" },
      { query: (args as any)?.query },
    );
    return { ok: result.ok, content: result.message };
  }

  /* `load_skill`: the model opens one skill from the index it was given. */
  if (call.name === LOAD_SKILL_TOOL.name) {
    const result = await loadSkillForTool(scope?.userId ?? "", { slug: (args as any)?.slug });
    return { ok: result.ok, content: result.content };
  }

  /* `remember`: durability, dedupe and the per-conversation cap live in the tool. */
  if (call.name === REMEMBER_TOOL.name) {
    const result = await remember(
      { userId: scope?.userId ?? "" },
      { content: (args as any)?.content, conversationId: scope?.conversationId ?? null },
    );
    return { ok: result.ok, content: result.message };
  }

  /* `fetch_url`: `ok` reports whether there is text, not whether the call was made. */
  if (call.name === FETCH_URL_TOOL.name) {
    const url = String((args as any)?.url ?? "").trim();
    const page = await fetchUrl(url);
    return { ok: Boolean(page.text), content: pageToToolText(page) };
  }

  /*
   * The other gateway built-in: model-authored Python, run in the sandbox
   * container. Like search, dispatched before `executeMcpTool` (which
   * would reject the name) and like search it needs no MCP permission —
   * the containment is the sandbox container itself, not a role check,
   * and a run that fails there is reported to the model as a result
   * rather than failing the request.
   */
  if (call.name === CREATE_DOCUMENT_TOOL.name) {
    const made = createDocument(args);
    return { ok: made.ok, content: made.content, document: made.document };
  }
  if (call.name === PYTHON_TOOL.name) {
    const code = String((args as any)?.code ?? "");
    const result = await runPython(code, (args as any)?.timeoutMs);
    return { ok: result.ok, content: pythonResultToToolText(result) };
  }
  return null;
}
