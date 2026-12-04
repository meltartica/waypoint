/**
 * Populates `reason` on existing allowlist entries from the split targets in
 * docs/rust-backend-migration-plan.md §6.3.
 *
 * One-off maintenance utility, not part of `bun run check:budget`. It only
 * writes `reason`; line counts are left exactly as measured, so running it can
 * never widen the budget.
 *
 * Usage: bun run scripts/annotate-code-budget.ts
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Target split for each file, keyed by repo-relative path. */
const REASONS: Record<string, string> = {
  "apps/api/src/services/provider.ts":
    "→ provider/{stream-once,routing-policy,capable-accounts,alias-resolve,gateway-guards,usage-normalize}.ts",
  "apps/api/src/routes/chat.ts":
    "→ chat/{handler,envelope,attachments,tool-loop}.ts",
  "apps/api/src/routes/conversations.ts":
    "→ conversations/{crud,folders,messages,search}.ts",
  "apps/api/src/middleware/protocol-auth.ts":
    "→ protocol-auth/{caller,policy,session,permissions}.ts",
  "apps/api/src/routes/providers.ts":
    "→ providers/{crud,models-list,discovery}.ts",
  "apps/api/src/services/quota.ts":
    "→ quota/index.ts + quota/providers/<name>.ts",
  "apps/api/src/routes/anthropic.ts": "→ anthropic/{handler,envelope,stream}.ts",
  "packages/adapters/src/providers/codex/adapter.ts":
    "→ codex/{adapter,body,stream,session}.ts",
  "apps/api/src/routes/users-admin.ts": "→ users-admin/{crud,roles,guards}.ts",
  "apps/api/src/routes/accounts.ts": "→ accounts/{crud,health,discovery}.ts",
  "apps/api/src/routes/account.ts": "→ account/{profile,password,sessions,2fa}.ts",
  "apps/api/src/services/instance-settings.ts":
    "→ instance-settings/{registry,validate,snapshot}.ts",
  "apps/api/src/routes/responses.ts": "→ responses/{handler,envelope,stream}.ts",
  "apps/api/src/index.ts": "→ app/{build,startup,routes,middleware}.ts",
  "apps/api/src/services/oidc.ts": "→ oidc/{discovery,verify,flow,ticket}.ts",
  "apps/api/src/services/legal-text.ts": "→ legal-text/{parse,render,markers}.ts",
  "apps/api/src/routes/gateway-keys.ts": "→ gateway-keys/{crud,rotation,usage}.ts",
  "packages/adapters/src/oauth-manager.ts": "→ oauth/{github-device,refresh,store}.ts",
  "packages/types/src/index.ts": "→ types/{chat,account,provider,settings}.ts",
  "apps/api/src/routes/oauth.ts": "→ oauth/{start,callback,status}.ts",
  "apps/api/src/services/gateway-limits.ts":
    "→ gateway-limits/{admission,body-cap,slot}.ts",
  "apps/api/src/routes/gemini.ts": "→ gemini/{handler,envelope,stream}.ts",
  "apps/api/src/services/mcp.ts": "→ mcp/{transport,stdio,http,health}.ts",
  "apps/api/src/routes/mcp.ts": "→ mcp/{crud,public-rpc,probe}.ts",
  "apps/api/src/services/legal.ts": "→ legal/{documents,footer,validate}.ts",
  "apps/api/src/services/audit.ts": "→ audit/{queue,diff,redact}.ts",
  "apps/api/src/routes/auth.ts": "→ auth/{login,refresh,register,logout}.ts",
  "apps/api/src/services/analytics.ts": "→ analytics/{summary,requests,tokens}.ts",
  "apps/api/src/routes/ollama.ts": "→ ollama/{handler,envelope,ndjson}.ts",
  "apps/api/src/services/model-catalog.ts": "→ model-catalog/{build,aliases,disabled}.ts",
  "apps/api/src/routes/scheduled-tasks.ts": "→ scheduled-tasks/{crud,run,sweep}.ts",
  "apps/api/src/routes/skills.ts": "→ skills/{crud,index,match}.ts",
  "apps/api/src/services/request-log.ts": "→ request-log/{record,flush,attribution}.ts",
  "apps/api/src/services/budgets.ts": "→ budgets/{check,spend,threshold}.ts",
  "apps/api/src/routes/quick-answers.ts": "→ quick-answers/{crud,resolve}.ts",
};

interface AllowEntry {
  file: string;
  lines: number;
  reason: string;
}

const path = join("scripts", "code-budget.allow.json");
const body = JSON.parse(readFileSync(path, "utf8")) as { entries: AllowEntry[]; headerExempt: string[] };

let annotated = 0;
for (const entry of body.entries) {
  const reason = REASONS[entry.file];
  if (!reason) {
    console.warn(`no split target recorded for ${entry.file}`);
    continue;
  }
  if (entry.reason !== reason) {
    entry.reason = reason;
    annotated++;
  }
}

writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`, "utf8");
console.log(`annotate-code-budget: ${annotated} of ${body.entries.length} entries annotated`);
