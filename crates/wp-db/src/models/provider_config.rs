//! `provider_configs`: one user's overrides for one provider.
//!
//! A per-user **overlay** on top of the shared account, applied at request time,
//! so it cannot change what anyone else's request does. Two facts about the table
//! are worth stating where the row type is, because both are easy to get wrong:
//!
//! - It has **no foreign key to `users`**. The Prisma model declares `userId`
//!   without a relation, so no constraint was generated and deleting a user leaves
//!   the overlay behind. Reproducing that in the DDL is deliberate (a schema
//!   difference nobody knows about is worse than a documented one), and this crate
//!   does not quietly add the cascade.
//! - `@@unique([userId, provider])` exists so a write is an **upsert** rather than
//!   a second row that silently shadows the first.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::error::Result;
use crate::types::{iso_from_column, JsonColumn};
use wp_types::{ProviderConfig, ProviderName};
use std::collections::BTreeMap;

/// One row of `provider_configs`.
#[derive(Debug, Clone, FromRow)]
pub struct ProviderConfigRow {
    /// Row id.
    pub id: String,
    /// Owner. Not a foreign key — see the module doc.
    pub user_id: String,
    /// Provider id, as stored text.
    pub provider: String,
    /// Endpoint override for this provider, for this user.
    pub endpoint: Option<String>,
    /// Headers added to every upstream call made with this overlay.
    pub custom_headers: JsonColumn<BTreeMap<String, String>>,
    /// Whether the overlay is in force. A disabled overlay is kept, not deleted,
    /// so turning it back on does not mean retyping the headers.
    pub active: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
}

impl ProviderConfigRow {
    /// Project the row onto the overlay type the request path applies.
    ///
    /// `custom_headers` maps both empty states to `None`, unlike a budget: JSON
    /// `null` and SQL `NULL` both mean "no extra headers", and there is no
    /// enforcement decision hanging on which one it was. A cap is the opposite
    /// case, which is why `Budget` keeps the two states apart.
    pub fn into_domain(self) -> Result<ProviderConfig> {
        let provider: ProviderName = self.provider.parse()?;
        Ok(ProviderConfig {
            id: self.id,
            user_id: self.user_id,
            provider,
            endpoint: self.endpoint,
            custom_headers: self.custom_headers.into_value(),
            active: self.active,
            created_at: iso_from_column(self.created_at),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(headers: JsonColumn<BTreeMap<String, String>>) -> ProviderConfigRow {
        ProviderConfigRow {
            id: "p1".into(),
            user_id: "u1".into(),
            provider: "openai".into(),
            endpoint: Some("https://example.test/v1".into()),
            custom_headers: headers,
            active: true,
            created_at: crate::test_support::epoch(),
        }
    }

    /// A header map survives the projection; an empty column becomes `None`.
    #[test]
    fn headers_survive_and_an_empty_column_is_none() {
        let mut map = BTreeMap::new();
        map.insert("x-tenant".to_string(), "acme".to_string());
        let domain = config(JsonColumn::value_of(map)).into_domain().unwrap();
        assert_eq!(
            domain.custom_headers.unwrap().get("x-tenant").map(String::as_str),
            Some("acme")
        );
        assert!(config(JsonColumn::absent()).into_domain().unwrap().custom_headers.is_none());
        assert!(config(JsonColumn::json_null())
            .into_domain()
            .unwrap()
            .custom_headers
            .is_none());
    }

    /// An unknown provider id is reported rather than applied as a no-op overlay.
    #[test]
    fn an_unknown_provider_id_is_reported() {
        let mut row = config(JsonColumn::absent());
        row.provider = "nope".into();
        assert!(row.into_domain().is_err());
    }
}
