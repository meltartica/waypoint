//! Who is making the request.
//!
//! Kept out of [`crate::ChatRequest`] on purpose. In TS the caller id and the
//! abort signal rode on the same object as the wire fields, so "what to send
//! upstream" and "how this connection is doing" could not be told apart when a
//! body was stored for replay. Here transport state is separate, and the replay
//! path can serialize a request without serializing a socket.

use serde::{Deserialize, Serialize};

/// How the caller authenticated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallerKind {
    /// A gateway API key (`Authorization: Bearer wp-...`).
    GatewayKey,
    /// A dashboard session JWT.
    DashboardUser,
}

/// The resolved identity and grants behind one request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Caller {
    /// The owning user. For a gateway key this is the key's owner.
    pub user_id: String,
    /// The gateway key row, when the caller used one. `None` for a dashboard
    /// JWT, which is also why usage attribution is a soft reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_key_id: Option<String>,
    /// How they authenticated.
    pub kind: CallerKind,
    /// Effective permission keys, resolved **per request from the database**,
    /// never from a JWT claim: a claim keeps a demoted user privileged until it
    /// expires. An empty list denies every gated route, which is what made the
    /// MCP gate inert rather than restricted once.
    pub permissions: Vec<String>,
    /// The key's default for the MCP agent loop. A request may still override it
    /// explicitly in either direction.
    pub mcp_default: bool,
    /// When true, nothing about this request is persisted: no replay body, no
    /// request row detail.
    pub no_log: bool,
    /// Tenant pool for routing. Not a security boundary: two tenants share the
    /// request log, the audit log and the instance settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
}

impl Caller {
    /// True when the caller holds `permission`, or the wildcard.
    ///
    /// The wildcard means "everything, including permissions added later".
    /// Without it, every deployment's admin silently loses each new feature
    /// until someone edits the role by hand.
    pub fn may(&self, permission: crate::permissions::Permission) -> bool {
        crate::permissions::has_permission(&self.permissions, permission)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::Permission;

    fn caller(permissions: &[&str]) -> Caller {
        Caller {
            user_id: "u1".into(),
            gateway_key_id: None,
            kind: CallerKind::DashboardUser,
            permissions: permissions.iter().map(|p| (*p).to_owned()).collect(),
            mcp_default: false,
            no_log: false,
            tenant_id: None,
        }
    }

    #[test]
    fn wildcard_grants_a_permission_that_did_not_exist_yet() {
        assert!(caller(&["*"]).may(Permission::UsersManage));
    }

    #[test]
    fn an_empty_grant_list_denies_everything() {
        assert!(!caller(&[]).may(Permission::McpInvoke));
    }

    #[test]
    fn an_exact_grant_is_enough() {
        assert!(caller(&["mcp.invoke"]).may(Permission::McpInvoke));
    }
}
