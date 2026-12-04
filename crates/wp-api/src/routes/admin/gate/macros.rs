//! The `gates!` macro and the seventeen permission extractors it declares.
//!
//! One line per permission, and the macro exists so a gate cannot be written with a body
//! that forgets half the job: authenticate, then compare, then wrap. Written by hand
//! seventeen times, that is seventeen chances to leave out the `may()` check — which is the
//! "gated in the sidebar only" bug in a different spelling.
//!
//! Each struct is zero-sized apart from the [`Who`] inside it and derefs to that `Who`, so a
//! handler writes `who.user_id()` and `who.acted(response)` exactly as it would with a bare
//! `Who`, and the named type in the parameter list is what proves the route is gated.

use std::ops::Deref;
use std::sync::Arc;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use wp_types::permissions::Permission;

use crate::error::ApiError;
use crate::state::AppState;

use super::{denied, Who};

macro_rules! gates {
    ($($name:ident => $perm:ident,)*) => {$(
        #[doc = "A route gate: authenticates, then refuses unless the caller holds the permission this route declares."]
        #[allow(dead_code)] // the full seventeen exist so any route may name one
        pub(crate) struct $name(pub Who);

        impl FromRequestParts<Arc<AppState>> for $name {
            type Rejection = ApiError;

            async fn from_request_parts(
                parts: &mut Parts,
                state: &Arc<AppState>,
            ) -> Result<Self, Self::Rejection> {
                let who = Who::from_request_parts(parts, state).await?;
                if who.may(Permission::$perm) {
                    Ok($name(who))
                } else {
                    Err(denied(Permission::$perm))
                }
            }
        }

        impl Deref for $name {
            type Target = Who;

            fn deref(&self) -> &Who {
                &self.0
            }
        }
    )*};
}

gates! {
    AccountsView => AccountsView,
    AccountsManage => AccountsManage,
    ModelsView => ModelsView,
    ModelsManage => ModelsManage,
    PricesSync => PricesSync,
    UsageView => UsageView,
    UsageViewAll => UsageViewAll,
    QuotaView => QuotaView,
    McpView => McpView,
    McpManage => McpManage,
    McpInvoke => McpInvoke,
    UsersView => UsersView,
    UsersManage => UsersManage,
    RolesManage => RolesManage,
    KeysView => KeysView,
    KeysManage => KeysManage,
    SettingsManage => SettingsManage,
}
