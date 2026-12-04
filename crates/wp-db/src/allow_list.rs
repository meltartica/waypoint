//! The `"all"`-or-list column value, shared by three columns.
//!
//! `GatewayKey.allowed_models`, `GatewayKey.allowed_connections` and
//! `Account.models` all store either the JSON string `"all"` or a JSON array of ids.
//! Typed, because the difference between "unrestricted" and "nothing allowed" is the
//! difference between a working gateway and a 403 for every caller, and the two used to
//! be compared as opaque JSON.
//!
//! Its own file rather than a corner of `types.rs`: the tri-state `JsonColumn` and this
//! value are two independent concerns, and between them they outgrew one 300-line
//! module.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// The `"all"` sentinel versus an explicit allow-list, as one JSON column value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AllOrList {
    /// The literal `"all"`: no restriction.
    All,
    /// An explicit list. **An empty list allows nothing** — see [`AllOrList::covers`].
    List(Vec<String>),
}

impl AllOrList {
    /// The stored spelling of the unrestricted value.
    pub const SENTINEL: &'static str = "all";

    /// Whether `id` may pass.
    ///
    /// An empty list allows **nothing**. Widening an emptied pool back to the full set
    /// is what made `allowedConnections` decorative in TS (AGENTS.md §6 routing
    /// invariants), so this deliberately does not fall back to `true`.
    #[must_use]
    pub fn covers(&self, id: &str) -> bool {
        match self {
            Self::All => true,
            Self::List(items) => items.iter().any(|i| i == id),
        }
    }

    /// The list, or `None` for the unrestricted sentinel.
    #[must_use]
    pub fn as_list(&self) -> Option<&[String]> {
        match self {
            Self::All => None,
            Self::List(items) => Some(items),
        }
    }
}

impl Serialize for AllOrList {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Self::All => s.serialize_str(Self::SENTINEL),
            Self::List(items) => items.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for AllOrList {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        /// Exactly the string `"all"`, so a typo is a decode error and not a list that
        /// silently allows nothing.
        #[derive(Deserialize)]
        #[serde(rename_all = "lowercase")]
        enum Sentinel {
            All,
        }
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Sentinel(Sentinel),
            List(Vec<String>),
        }
        match Raw::deserialize(d)? {
            Raw::Sentinel(_) => Ok(Self::All),
            Raw::List(items) => Ok(Self::List(items)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The documented routing invariant: an emptied allow-list denies, it does not
    /// widen. This is the assertion that would have caught the decorative control.
    #[test]
    fn an_empty_allow_list_allows_nothing() {
        assert!(AllOrList::All.covers("gpt-4o"));
        assert!(AllOrList::List(vec!["gpt-4o".into()]).covers("gpt-4o"));
        assert!(!AllOrList::List(vec![]).covers("gpt-4o"));
        assert_eq!(AllOrList::All.as_list(), None);
        assert_eq!(AllOrList::List(vec!["a".into()]).as_list(), Some(&["a".to_string()][..]));
    }

    /// `"all"` must be the sentinel and nothing else; a list must round-trip.
    #[test]
    fn the_all_sentinel_round_trips_and_a_typo_does_not() {
        let all: AllOrList = serde_json::from_str("\"all\"").unwrap();
        assert_eq!(all, AllOrList::All);
        assert_eq!(serde_json::to_string(&all).unwrap(), "\"all\"");

        let list: AllOrList = serde_json::from_str("[\"openai\"]").unwrap();
        assert_eq!(list, AllOrList::List(vec!["openai".into()]));
        assert_eq!(serde_json::to_string(&list).unwrap(), "[\"openai\"]");

        assert!(serde_json::from_str::<AllOrList>("\"everything\"").is_err());
        assert!(serde_json::from_str::<AllOrList>("null").is_err());
    }
}
