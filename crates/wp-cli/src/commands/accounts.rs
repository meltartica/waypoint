//! `waypoint accounts`: the credential pool.
//!
//! `GET /accounts` is gated on `accounts.view` and answers [`wp_types::Account`]
//! rows with the credentials masked by the server (`apiKeyMasked`,
//! `hasSessionCookie`) and the cookie itself never sent. The TypeScript CLI showed
//! `provider` and an active flag; this adds the nickname and the priority group,
//! because "two OpenAI accounts, which one is quarantined" is unanswerable from
//! two lines of output.
//!
//! Reading only: adding, rotating or testing a credential stays a dashboard
//! action. `POST /accounts` needs `accounts.manage` and an OAuth round trip for
//! most providers, both of which belong where the browser can complete them.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use wp_types::{Account, Permission};

use crate::client::Client;
use crate::commands::get_json;
use crate::output::Output;

/// One row as this command renders it: the shared [`Account`] plus the two
/// server-computed hints, so `--json` carries exactly what the table shows.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountRow {
    /// The stored account.
    #[serde(flatten)]
    pub account: Account,
    /// Masked API key, e.g. `sk-abc••••••••1234`.
    #[serde(default, rename = "apiKeyMasked")]
    pub api_key_masked: Option<String>,
    /// Whether a web-session cookie is stored. The cookie itself never leaves the API.
    #[serde(default, rename = "hasSessionCookie")]
    pub has_session_cookie: bool,
}

impl AccountRow {
    /// `active` or `inactive`, the same two words the TS CLI printed.
    pub fn status(&self) -> &'static str {
        if self.account.active {
            "active"
        } else {
            "inactive"
        }
    }

    /// Display name: the nickname when set, else a dash, so a column is never blank.
    pub fn nickname(&self) -> &str {
        self.account
            .nickname
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("-")
    }

    /// Priority group. `None` and `0` are the same default group in the router, so
    /// both render as `-` rather than as a value the operator cannot act on.
    pub fn priority(&self) -> String {
        match self.account.priority.unwrap_or(0) {
            0 => "-".to_owned(),
            level => level.to_string(),
        }
    }
}

/// Run `waypoint accounts`.
pub async fn run(client: &Client, out: Output) -> Result<()> {
    let rows: Vec<AccountRow> = get_json(client, "/accounts", Some(Permission::AccountsView)).await?;

    if out.is_json() {
        println!("{}", out.json_value(&rows)?);
        return Ok(());
    }

    println!("\nYour accounts:\n");
    if rows.is_empty() {
        println!("  No accounts configured. Use the web dashboard to add one.");
        println!();
        return Ok(());
    }

    let table = out.table(
        &["PROVIDER", "STATUS", "NICKNAME", "PRIORITY"],
        &rows
            .iter()
            .map(|row| {
                vec![
                    row.account.provider.as_str().to_owned(),
                    row.status().to_owned(),
                    row.nickname().to_owned(),
                    row.priority(),
                ]
            })
            .collect::<Vec<_>>(),
    );
    print!("{table}");
    println!();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
        use crate::http::HttpResponse;
    use crate::client::Client;
    use crate::http::fake::FakeTransport;
    use crate::config::MemoryStore;
    use std::sync::Arc;
    use wp_types::ProviderName;

    fn client(transport: FakeTransport) -> Client {
        Client::new(
            "http://gw.test".to_owned(),
            Arc::new(transport),
            Arc::new(MemoryStore::new()),
        )
    }

    /// The server masks credentials and omits the cookie; the row type must decode
    /// that shape (including `apiKeyMasked`, which is not a field on `Account`)
    /// without inventing its own account shape.
    #[tokio::test]
    async fn the_pool_decodes_into_the_shared_account_type() {
        let body = r#"{"success":true,"data":[
            {"id":"a1","provider":"codex","active":true,"createdAt":"2026-01-01T00:00:00Z",
             "nickname":"main","priority":2,"apiKeyMasked":"sk-abc••••1234","hasSessionCookie":false}
        ]}"#;
        let transport =
            FakeTransport::new(move |_| HttpResponse { status: 200, body: body.to_owned() });
        let client = client(transport);

        let rows: Vec<AccountRow> = get_json(&client, "/accounts", Some(Permission::AccountsView))
            .await
            .expect("rows");

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].account.provider, ProviderName::Codex);
        assert_eq!(rows[0].api_key_masked.as_deref(), Some("sk-abc••••1234"));
        assert_eq!(rows[0].status(), "active");
        assert_eq!(rows[0].priority(), "2");
    }

    /// An empty pool is a normal state and must say what to do about it, as the TS
    /// CLI did: "no accounts" alone reads like a failure.
    #[tokio::test]
    async fn an_empty_pool_renders_the_hint_rather_than_nothing() {
        let transport = FakeTransport::new(|_| HttpResponse {
            status: 200,
            body: r#"{"success":true,"data":[]}"#.to_owned(),
        });
        let client = client(transport);
        let rows: Vec<AccountRow> = get_json(&client, "/accounts", None).await.expect("rows");
        assert!(rows.is_empty());
        run(&client, Output::new(false)).await.expect("empty pool is not an error");
    }

    /// Same gate, same rendering: `accounts.view` is required here too, and a 403
    /// names it instead of printing a generic failure.
    #[tokio::test]
    async fn a_forbidden_listing_names_the_missing_permission() {
        let transport = FakeTransport::new(|_| HttpResponse {
            status: 403,
            body: r#"{"success":false,"error":{"code":"FORBIDDEN","message":"Missing permission: accounts.view"}}"#
                .to_owned(),
        });
        let client = client(transport);

        let error = run(&client, Output::new(false)).await.expect_err("must fail");

        assert_eq!(format!("{error}"), "your role lacks accounts.view");
    }
}
