//! `waypoint providers`: the provider catalogue.
//!
//! `GET /providers` is gated on `accounts.view` (`apps/api/src/routes/providers.ts`)
//! and answers `ProviderCatalogEntry` rows: `name`, `label`, `type`,
//! `modelsUrl`, `endpoints`, `defaultEndpoint`. The TypeScript CLI printed `label`
//! padded to 20 characters and `type`; this keeps the same two facts, adds the id
//! (an alias pin and a `--model` choice are spelled with it), and lets the table
//! size itself.
//!
//! A 403 here is a role problem, not a gateway problem, so it is rendered as
//! "your role lacks accounts.view" by [`crate::commands::failure_message`].

use anyhow::Result;
use serde::{Deserialize, Serialize};
use wp_types::{Permission, ProviderName};

use crate::client::Client;
use crate::commands::get_json;
use crate::output::Output;

/// The permission every list route in this crate requires.
pub const LIST_PERMISSION: Permission = Permission::AccountsView;

/// One row of `GET /providers`, mirroring the server's `ProviderCatalogEntry`.
///
/// Only the three fields the terminal shows are declared; the endpoint table and
/// the catalogue URL are dashboard concerns and deserialize away unread.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderRow {
    /// Provider id, e.g. `github_copilot`. Reuses [`ProviderName`], so an id this
    /// client does not know is a decode error rather than a mystery row.
    pub name: ProviderName,
    /// Display label.
    pub label: String,
    /// Credential kind: `api_key`, `oauth` or `web_session`.
    #[serde(rename = "type")]
    pub credential: String,
}

/// Run `waypoint providers`.
pub async fn run(client: &Client, out: Output) -> Result<()> {
    let rows: Vec<ProviderRow> = get_json(client, "/providers", Some(LIST_PERMISSION)).await?;

    if out.is_json() {
        println!("{}", out.json_value(&rows)?);
        return Ok(());
    }

    let table = out.table(
        &["LABEL", "CREDENTIAL", "PROVIDER"],
        &rows
            .iter()
            .map(|row| {
                vec![row.label.clone(), row.credential.clone(), row.name.as_str().to_owned()]
            })
            .collect::<Vec<_>>(),
    );
    println!("\nAvailable providers:\n");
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

    fn client(transport: FakeTransport) -> Client {
        Client::new(
            "http://gw.test".to_owned(),
            Arc::new(transport),
            Arc::new(MemoryStore::new()),
        )
    }

    fn listing() -> String {
        r#"{"success":true,"data":[
            {"name":"openai","label":"OpenAI","type":"api_key","modelsUrl":"https://x","endpoints":[]},
            {"name":"github_copilot","label":"GitHub Copilot","type":"oauth","modelsUrl":null,"endpoints":[]}
        ]}"#
        .to_owned()
    }

    /// The row shape is the server's, including `type` over the wire while the
    /// Rust field is `credential`: renaming either side silently empties the table.
    #[tokio::test]
    async fn the_catalogue_decodes_into_the_shared_provider_ids() {
        let transport = FakeTransport::new(move |_| HttpResponse { status: 200, body: listing() });
        let client = client(transport);

        let rows: Vec<ProviderRow> = get_json(&client, "/providers", Some(LIST_PERMISSION))
            .await
            .expect("rows");

        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].name, ProviderName::Openai);
        assert_eq!(rows[1].name, ProviderName::GithubCopilot);
        assert_eq!(rows[1].credential, "oauth");
    }

    /// The whole reason this module exists rather than printing `err.message`: a
    /// role without `accounts.view` must be told which permission it lacks.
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

    /// `--json` must be the same data the table shows, not a reformatted string.
    #[tokio::test]
    async fn json_mode_keeps_the_provider_ids() {
        let transport = FakeTransport::new(move |_| HttpResponse { status: 200, body: listing() });
        let client = client(transport);
        let rows: Vec<ProviderRow> = get_json(&client, "/providers", None).await.expect("rows");
        let rendered = Output::new(true).json_value(&rows).expect("json");
        assert!(rendered.contains("\"github_copilot\""), "{rendered}");
    }
}
