//! A fake credential exchange, so no test needs a GitHub or ChatGPT account.
//!
//! Copilot is the one provider whose request cannot be built from the stored credential, so
//! a fake that mints a known token is what makes "the request carried the minted token, not
//! the GitHub one" an assertion instead of an inspection.

use std::sync::Mutex;

use wp_adapters::oauth::{DeviceCodeGrant, MintedToken, OAuthClient, OAuthTokens, PollResult};
use wp_adapters::{AdapterError, BoxFuture, ProviderName};

/// Mints a fixed token from any GitHub token, and records what it was given.
pub struct FakeOAuth {
    /// The GitHub tokens presented for exchange, in order.
    pub github_tokens: Mutex<Vec<String>>,
    /// The token to mint.
    pub minted: String,
}

impl FakeOAuth {
    /// A fake that mints `minted` from any GitHub token.
    pub fn minting(minted: &str) -> Self {
        Self {
            github_tokens: Mutex::new(Vec::new()),
            minted: minted.to_owned(),
        }
    }
}

impl OAuthClient for FakeOAuth {
    fn start_device_flow<'a>(
        &'a self,
        provider: ProviderName,
        _scopes: &'a [String],
    ) -> BoxFuture<'a, Result<DeviceCodeGrant, AdapterError>> {
        Box::pin(async move { Err(AdapterError::missing(provider, "the fake starts no flow")) })
    }

    fn poll_device_flow<'a>(
        &'a self,
        _device_code: &'a str,
    ) -> BoxFuture<'a, Result<PollResult, AdapterError>> {
        Box::pin(async { Ok(PollResult::Pending { interval: None }) })
    }

    fn mint_copilot_token<'a>(
        &'a self,
        github_token: &'a str,
    ) -> BoxFuture<'a, Result<MintedToken, AdapterError>> {
        Box::pin(async move {
            self.github_tokens
                .lock()
                .unwrap()
                .push(github_token.to_owned());
            Ok(MintedToken::new(self.minted.clone(), Some(1_900_000_000)))
        })
    }

    fn authorization_url(
        &self,
        _redirect_uri: &str,
        _code_challenge: &str,
        _state: &str,
    ) -> Result<String, AdapterError> {
        Ok("https://auth.openai.com/oauth/authorize?fake".to_owned())
    }

    fn exchange_code<'a>(
        &'a self,
        _code: &'a str,
        _redirect_uri: &'a str,
        _code_verifier: &'a str,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async { Ok(OAuthTokens::default()) })
    }

    fn refresh<'a>(
        &'a self,
        _provider: ProviderName,
        _refresh_token: Option<&'a str>,
        _github_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<OAuthTokens, AdapterError>> {
        Box::pin(async { Ok(OAuthTokens::default()) })
    }
}
