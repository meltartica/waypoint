/**
 * OAuth flow manager for GitHub Copilot / Codex and other OAuth providers.
 * Handles authorization URL generation, token exchange, and refresh.
 */
export class OAuthManager {
  /**
   * Generate an OAuth authorization URL for the given provider.
   */
  getAuthorizationUrl(
    provider: string,
    clientId: string,
    redirectUri: string,
    scopes: string[] = [],
  ): string {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: scopes.join(" "),
      response_type: "code",
    });

    switch (provider) {
      case "github_copilot":
      case "github_codex":
        return `https://github.com/login/oauth/authorize?${params}`;
      default:
        throw new Error(`OAuth not supported for provider: ${provider}`);
    }
  }

  /**
   * Exchange an authorization code for access + refresh tokens.
   */
  async exchangeCode(
    provider: string,
    code: string,
    clientId: string,
    clientSecret: string,
    redirectUri: string,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number }> {
    switch (provider) {
      case "github_copilot":
      case "github_codex": {
        const resp = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: clientId,
            client_secret: clientSecret,
            code,
            redirect_uri: redirectUri,
          }),
        });
        const data = (await resp.json()) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          error?: string;
        };
        if (data.error || !data.access_token) {
          throw new Error(`OAuth exchange failed: ${data.error ?? "no token"}`);
        }
        return {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresIn: data.expires_in ?? 3600,
        };
      }
      default:
        throw new Error(`OAuth not supported for provider: ${provider}`);
    }
  }

  /**
   * Refresh an expired access token.
   */
  async refreshToken(
    provider: string,
    refreshToken: string,
    clientId: string,
    clientSecret: string,
  ): Promise<{ accessToken: string; expiresIn: number }> {
    switch (provider) {
      case "github_copilot":
      case "github_codex": {
        const resp = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          }),
        });
        const data = (await resp.json()) as {
          access_token?: string;
          expires_in?: number;
          error?: string;
        };
        if (data.error || !data.access_token) {
          throw new Error(`Token refresh failed: ${data.error ?? "no token"}`);
        }
        return {
          accessToken: data.access_token,
          expiresIn: data.expires_in ?? 3600,
        };
      }
      default:
        throw new Error(`Token refresh not supported for provider: ${provider}`);
    }
  }
}
