/**
 * OAuth flows for the two GitHub-family providers.
 *
 * Both use **public** OAuth client ids — the same class of credential as a
 * native app's client id, which is distributed inside the official CLI and is
 * not a secret. They are embedded so the flows work without configuration and
 * can be overridden by env for anyone who wants their own app.
 *
 *   github_copilot → GitHub **device flow** (`Iv1.b507a08c87ecfe98`). A browser
 *     redirect needs a registered callback URL, which a self-hosted gateway does
 *     not have; the device flow does not, and it is what the GitHub Copilot CLI
 *     itself uses. The GitHub token that comes back is exchanged for a
 *     short-lived Copilot token that inference actually authenticates with.
 *
 *   codex → OpenAI **authorization-code + PKCE** against
 *     `auth.openai.com`, using the public Codex client id
 *     (`app_EMoamEEZ73f0CkXaXp7hrann`). There is no device flow for this client,
 *     so it needs a redirect URI and a local callback.
 *
 * GitHub refresh tokens are only issued when the OAuth app opts in, so the
 * GitHub token is normally long-lived and simply re-exchanged for a fresh
 * Copilot token; `refresh()` handles both cases.
 */

/** GitHub Copilot CLI's public OAuth app id (device flow). */
const COPILOT_CLIENT_ID = process.env.COPILOT_OAUTH_CLIENT_ID ?? "Iv1.b507a08c87ecfe98";
/** The Codex CLI's public OAuth client id (authorization code + PKCE). */
const CODEX_CLIENT_ID = process.env.CODEX_OAUTH_CLIENT_ID ?? "app_EMoamEEZ73f0CkXaXp7hrann";

const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
/** Exchanges a GitHub token for the short-lived Copilot inference token. */
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";

const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OPENAI_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";

/**
 * Headers the Copilot token endpoint expects. It is part of GitHub's internal
 * surface, so it gates on the editor identity rather than only the token.
 */
function copilotIdentityHeaders(authorization: string): Record<string, string> {
  return {
    Authorization: authorization,
    Accept: "application/json",
    "User-Agent": "GitHubCopilotChat/0.26.7",
    "Editor-Version": "vscode/1.99.3",
    "Editor-Plugin-Version": "copilot-chat/0.26.7",
  };
}

export interface DeviceCodeGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds until the device code expires. */
  expiresIn: number;
  /** Minimum seconds between polls; polling faster gets `slow_down`. */
  interval: number;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  /** Provider-reported account identity, when the flow can read it. */
  email?: string;
  /**
   * The OIDC id_token, when the provider returns one. Codex carries the ChatGPT
   * account id in its claims (`https://api.openai.com/auth`), and that id has to
   * be sent back as `chatgpt-account-id` on every inference call — it appears
   * nowhere else in the response.
   */
  idToken?: string;
  /** Copilot only: the minted inference token and its expiry. */
  copilotToken?: string;
  copilotTokenExpiresAt?: number;
}

export type PollResult =
  | { status: "pending"; interval?: number }
  | { status: "complete"; tokens: OAuthTokens }
  | { status: "error"; message: string };

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
}

export class OAuthManager {
  /**
   * Begin the GitHub device flow. Returns the code the operator types into
   * `verificationUri`; nothing happens until they do.
   */
  async startDeviceFlow(
    provider: string,
    scopes: string[] = ["read:user"],
  ): Promise<DeviceCodeGrant> {
    if (provider !== "github_copilot") {
      throw new Error(
        `${provider} does not use the device flow — it needs an authorization-code ` +
          `redirect (see getAuthorizationUrl).`,
      );
    }

    const res = await fetch(GITHUB_DEVICE_CODE_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Waypoint/1.0",
      },
      body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, scope: scopes.join(" ") }),
    });

    const data = (await res.json()) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    };

    if (!res.ok || !data.device_code || !data.user_code) {
      throw new Error(
        `GitHub device flow failed: ${data.error_description ?? data.error ?? `HTTP ${res.status}`}`,
      );
    }

    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri ?? "https://github.com/login/device",
      expiresIn: data.expires_in ?? 900,
      // GitHub asks for nothing faster than this; the default is 5s.
      interval: data.interval ?? 5,
    };
  }

  /**
   * Poll once for the device flow's outcome.
   *
   * GitHub answers 200 with an `error` body for the pending states rather than
   * an HTTP error, so the body decides — treating `authorization_pending` as a
   * transport failure would abort a flow that is working correctly.
   */
  async pollDeviceFlow(deviceCode: string): Promise<PollResult> {
    const res = await fetch(GITHUB_ACCESS_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Waypoint/1.0",
      },
      body: JSON.stringify({
        client_id: COPILOT_CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });

    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
      interval?: number;
    };

    switch (data.error) {
      case "authorization_pending":
        return { status: "pending" };
      case "slow_down":
        // GitHub wants a longer gap; honour the new interval it sends back.
        return { status: "pending", interval: data.interval ?? 10 };
      case "expired_token":
        return { status: "error", message: "The device code expired — start again." };
      case "access_denied":
        return { status: "error", message: "Authorization was denied in the browser." };
      default:
        break;
    }

    if (!data.access_token) {
      return {
        status: "error",
        message: data.error_description ?? data.error ?? `GitHub returned HTTP ${res.status}`,
      };
    }

    // Mint the Copilot inference token now: the account is useless without it,
    // and failing here gives a clear error instead of a silent dead account.
    const copilot = await this.mintCopilotToken(data.access_token);
    const identity = await this.fetchGitHubIdentity(data.access_token);

    return {
      status: "complete",
      tokens: {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        // A GitHub token without an expiry is long-lived; report the Copilot
        // token's life, since that is what expires in practice.
        expiresIn: data.expires_in ?? Math.max(0, (copilot.expiresAt ?? 0) - Math.floor(Date.now() / 1000)),
        email: identity.email,
        copilotToken: copilot.token,
        copilotTokenExpiresAt: copilot.expiresAt,
      },
    };
  }

  /**
   * Exchange a GitHub token for the short-lived Copilot token that the Copilot
   * API (`api.githubcopilot.com`) authenticates with — for both inference and
   * model discovery.
   */
  async mintCopilotToken(
    githubToken: string,
  ): Promise<{ token?: string; expiresAt?: number }> {
    const res = await fetch(COPILOT_TOKEN_URL, {
      headers: copilotIdentityHeaders(`token ${githubToken}`),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `Copilot token exchange failed (HTTP ${res.status}). ` +
          `This usually means the GitHub account has no Copilot subscription. ${detail.slice(0, 120)}`,
      );
    }
    const data = (await res.json()) as { token?: string; expires_at?: number };
    if (!data.token) throw new Error("Copilot token exchange returned no token.");
    return { token: data.token, expiresAt: data.expires_at };
  }

  /** Reads the account's login/email so the dashboard can label the account. */
  async fetchGitHubIdentity(
    githubToken: string,
  ): Promise<{ login?: string; email?: string }> {
    try {
      const res = await fetch(GITHUB_USER_URL, {
        headers: { Authorization: `token ${githubToken}`, Accept: "application/json", "User-Agent": "Waypoint/1.0" },
      });
      if (!res.ok) return {};
      const data = (await res.json()) as { login?: string; email?: string };
      return { login: data.login, email: data.email ?? undefined };
    } catch {
      // Identity is a label, never a reason to fail the flow.
      return {};
    }
  }

  /**
   * Authorization-code URL with PKCE, for a provider that needs a redirect.
   *
   * Codex has no device flow, so this is the only route: the caller supplies a
   * `redirectUri` it can actually receive a callback on, plus the verifier's
   * challenge.
   */
  getAuthorizationUrl(
    provider: string,
    redirectUri: string,
    codeChallenge: string,
    state: string,
  ): string {
    if (provider !== "codex") {
      throw new Error(
        `${provider} uses the device flow — call startDeviceFlow() instead.`,
      );
    }
    const params = new URLSearchParams({
      client_id: CODEX_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile email offline_access",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      // The Codex client asks for an id_token so it can read the account.
      id_token_add_organizations: "true",
    });
    return `${OPENAI_AUTHORIZE_URL}?${params}`;
  }

  /** Exchange an authorization code (with its PKCE verifier) for tokens. */
  async exchangeCode(
    provider: string,
    code: string,
    redirectUri: string,
    codeVerifier: string,
  ): Promise<OAuthTokens> {
    if (provider !== "codex") {
      throw new Error(`${provider} does not use an authorization code.`);
    }

    const res = await fetch(OPENAI_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: CODEX_CLIENT_ID,
        code_verifier: codeVerifier,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
      error?: { message?: string } | string;
    };

    if (!res.ok || !data.access_token) {
      const message =
        typeof data.error === "string" ? data.error : data.error?.message;
      throw new Error(`Codex token exchange failed: ${message ?? `HTTP ${res.status}`}`);
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
      expiresIn: data.expires_in ?? 3600,
    };
  }

  /**
   * Refresh an expired credential.
   *
   * Copilot: a GitHub OAuth app only issues refresh tokens when it opts in, so
   * the common case is re-exchanging the long-lived GitHub token for a new
   * Copilot token — and only falling back to a GitHub refresh when one exists.
   * Codex: a normal refresh-token grant (no client secret; it is a public
   * PKCE client).
   */
  async refreshToken(
    provider: string,
    refreshToken: string | null,
    githubToken: string | null,
  ): Promise<OAuthTokens> {
    switch (provider) {
      case "github_copilot": {
        // Prefer re-minting from the GitHub token: it is the path that
        // actually works without an opt-in refresh token.
        if (githubToken) {
          const copilot = await this.mintCopilotToken(githubToken);
          return {
            accessToken: githubToken,
            expiresIn: Math.max(
              0,
              (copilot.expiresAt ?? 0) - Math.floor(Date.now() / 1000),
            ),
            copilotToken: copilot.token,
            copilotTokenExpiresAt: copilot.expiresAt,
          };
        }
        if (!refreshToken) {
          throw new Error("No GitHub token or refresh token stored on this account.");
        }
        const refreshed = await this.refreshGitHubToken(refreshToken);
        const copilot = await this.mintCopilotToken(refreshed.accessToken);
        return { ...refreshed, copilotToken: copilot.token, copilotTokenExpiresAt: copilot.expiresAt };
      }

      case "codex": {
        if (!refreshToken) {
          throw new Error("No refresh token stored on this Codex account.");
        }
        const res = await fetch(OPENAI_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: CODEX_CLIENT_ID,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          error?: { message?: string } | string;
        };
        if (!res.ok || !data.access_token) {
          const message =
            typeof data.error === "string" ? data.error : data.error?.message;
          throw new Error(`Codex token refresh failed: ${message ?? `HTTP ${res.status}`}`);
        }
        return {
          accessToken: data.access_token,
          // OpenAI rotates refresh tokens; keep the old one when it does not.
          refreshToken: data.refresh_token ?? refreshToken,
          expiresIn: data.expires_in ?? 3600,
        };
      }

      default:
        throw new Error(`Token refresh not supported for provider: ${provider}`);
    }
  }

  /** GitHub token refresh; only reachable for apps that issue refresh tokens. */
  private async refreshGitHubToken(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number }> {
    const res = await fetch(GITHUB_ACCESS_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Waypoint/1.0",
      },
      body: JSON.stringify({
        client_id: COPILOT_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!data.access_token) {
      throw new Error(`GitHub token refresh failed: ${data.error ?? "no token"}`);
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresIn: data.expires_in ?? 3600,
    };
  }
}

export const oauthManager = new OAuthManager();

/** Exposed for the API layer to describe the flow without duplicating ids. */
export const oauthClientIds = {
  github_copilot: COPILOT_CLIENT_ID,
  codex: CODEX_CLIENT_ID,
};

// Keep `basicAuth` referenced for providers that do use a confidential client;
// removing it would silently drop support if one is added later.
void basicAuth;
