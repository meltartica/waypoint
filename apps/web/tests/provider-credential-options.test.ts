/**
 * Credential option layout: providers that support both an account flow and an
 * API key (OpenCode Zen/Go, Mistral) choose between OAuth and API Key with one
 * Select; the old underline fallback link is gone.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const dialog = readFileSync("apps/web/src/components/add-account-dialog.tsx", "utf8");

describe("provider credential options", () => {
  test("OAuth/API key is a Select, not a fallback link", () => {
    expect(dialog).not.toContain("Use an API key instead");
    expect(dialog).not.toContain("Use OpenCode account instead");
    expect(dialog).toContain("const [authMethod, setAuthMethod] = useState<\"oauth\" | \"api_key\">(\"oauth\")");
    expect(dialog).toContain("const canChooseAuth = Boolean(accountFlow) && selectedProvider?.type === \"api_key\"");
    expect(dialog).toContain("const oauthSelected = canChooseAuth && authMethod === \"oauth\"");
    expect(dialog).toContain("<SelectItem value=\"oauth\">OAuth</SelectItem>");
    expect(dialog).toContain("<SelectItem value=\"api_key\">API Key</SelectItem>");
  });

  test("OAuth mode shows the sign-in action and API Key mode shows the key field + Add button", () => {
    expect(dialog).toContain("{oauthSelected ? (");
    expect(dialog).toContain("<ProviderSignIn");
    expect(dialog).toContain("!oauthSelected && (");
    expect(dialog).toContain("{!oauthSelected ? (");
  });

  test("OAuth mode hides manual console cookie/workspace fields and pairs priority/client identity", () => {
    expect(dialog).toContain('provider.startsWith("opencode") && !oauthSelected ?');
    expect(dialog).toContain('clientProfiles.length > 0 ? "grid grid-cols-2 gap-3"');
    expect(dialog).toContain("const clientProfiles = clientProfileItems(provider)");
  });
});
