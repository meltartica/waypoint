//! The router as data: which handler a method and path reach.
//!
//! Split from `mcp/mod.rs` at the 300-line budget, along the seam that actually exists: this
//! file is **dispatch order**, and `mcp/endpoint.rs` is what a handler does once it is chosen.
//!
//! Hono dispatches to the **first** matching pattern, so a literal segment is only preferred over
//! a `:param` when it is declared first. Expressing the registration order as a value (rather than
//! a comment above the routes) is what lets `check_all_after_wildcard()` exist and prove the trap.

use crate::mcp::MOUNT;

/// Which HTTP method a request used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    /// Read.
    Get,
    /// Write or invoke.
    Post,
    /// Partial update.
    Patch,
    /// Remove.
    Delete,
}

/// One path segment of a registered route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Segment {
    /// A literal segment, matched exactly.
    Literal(&'static str),
    /// A `:param` segment, captured.
    Param,
}

/// A dashboard handler. It needs auth and a database, so `wp-api` owns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DashboardRoute {
    /// `POST /check-all`: probe every server of the caller.
    CheckAll,
    /// `GET /`: the caller's servers.
    List,
    /// `POST /`: register one.
    Create,
    /// `PATCH /:id`.
    Patch,
    /// `DELETE /:id`.
    Delete,
    /// `POST /:id/probe`.
    Probe,
}

/// A public gateway handler.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicHandler {
    /// `POST /:slug`, the JSON-RPC endpoint.
    Post,
    /// `GET /:slug`, which answers 405.
    Get,
}

/// What a path resolved to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    /// A public handler, with the captured slug.
    Public(PublicHandler, Option<String>),
    /// A dashboard handler.
    Dashboard(DashboardRoute),
    /// Nothing matched.
    NoMatch,
}

/// What a route is registered to do, before a slug is captured.
#[derive(Debug, Clone, Copy)]
enum Target {
    Public(PublicHandler),
    Dashboard(DashboardRoute),
}

/// One registered route.
#[derive(Debug, Clone, Copy)]
struct Route {
    method: Method,
    segments: &'static [Segment],
    target: Target,
}

impl Route {
    /// `Some(capture)` when the path matches, `None` when it does not.
    fn matches(&self, path: &[&str]) -> Option<Option<String>> {
        if self.segments.len() != path.len() {
            return None;
        }
        let mut captured = None;
        for (segment, actual) in self.segments.iter().zip(path) {
            match segment {
                Segment::Literal(literal) if literal == actual => {}
                Segment::Literal(_) => return None,
                Segment::Param => captured = Some((*actual).to_owned()),
            }
        }
        Some(captured)
    }
}

/// The registration order of the MCP router, as data.
#[derive(Debug, Clone)]
pub struct RouteTable {
    routes: Vec<Route>,
}

impl RouteTable {
    /// The order `routes/mcp.ts` registers, which is the working one.
    pub fn documented() -> Self {
        use Segment::{Literal, Param};
        use Target::{Dashboard, Public};
        Self {
            routes: vec![
                Route { method: Method::Post, segments: &[Literal("check-all")], target: Dashboard(DashboardRoute::CheckAll) },
                Route { method: Method::Post, segments: &[Param], target: Public(PublicHandler::Post) },
                Route { method: Method::Get, segments: &[Param], target: Public(PublicHandler::Get) },
                Route { method: Method::Get, segments: &[], target: Dashboard(DashboardRoute::List) },
                Route { method: Method::Post, segments: &[], target: Dashboard(DashboardRoute::Create) },
                Route { method: Method::Patch, segments: &[Param], target: Dashboard(DashboardRoute::Patch) },
                Route { method: Method::Delete, segments: &[Param], target: Dashboard(DashboardRoute::Delete) },
                Route { method: Method::Post, segments: &[Param, Literal("probe")], target: Dashboard(DashboardRoute::Probe) },
            ],
        }
    }

    /// The same routes with `/check-all` declared **after** `/:slug`: the trap.
    pub fn check_all_after_wildcard() -> Self {
        let mut table = Self::documented();
        let check_all = table.routes.remove(0);
        table.routes.insert(1, check_all);
        table
    }

    /// Resolve a method and path, first match wins.
    ///
    /// The paths are the **mounted** ones (`/mcp/<slug>`), while the table is written the way
    /// the TS router is registered (relative to its mount). [`MOUNT`] is stripped here so the
    /// two readings cannot drift.
    pub fn resolve(&self, method: Method, path: &str) -> Resolution {
        let path = path.trim_matches('/');
        let segments: Vec<&str> = path
            .split('/')
            .filter(|segment| !segment.is_empty())
            .skip(usize::from(path.starts_with(MOUNT)))
            .collect();
        for route in &self.routes {
            if route.method != method {
                continue;
            }
            let Some(captured) = route.matches(&segments) else {
                continue;
            };
            return match route.target {
                Target::Dashboard(handler) => Resolution::Dashboard(handler),
                Target::Public(handler) => Resolution::Public(handler, captured),
            };
        }
        Resolution::NoMatch
    }
}

