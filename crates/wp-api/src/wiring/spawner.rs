//! The stdio MCP spawner.
//!
//! `wp-features` ships [`TokioSpawner`], which is the whole implementation: one child
//! process, one JSON line on stdin, `kill_on_drop(true)` as the Rust spelling of the
//! TS `finally { child.kill() }`, and the Windows `cmd /C` shim for `npx`/`npm`.
//! Re-implementing it here would create a second definition of "what a spawn means"
//! that could drift from the one `wp-features`' tests assert on.
//!
//! ## What this file adds
//!
//! The **naming** and the assembly: `state.features.spawner` is an `Arc` of this
//! alias, and [`stdio_transport`] builds the [`StdioTransport`] the tool runner needs
//! for a stdio server. That is the layer's job — deciding which transport a row gets —
//! not the process call itself.
//!
//! ## The privilege this exposes, stated once
//!
//! stdio executes a **local process with the API's privileges**. Only a DB-registered
//! command is ever run, never one from a request path
//! ([`wp_features::mcp::stdio::RegisteredCommand::from_record`] is the only
//! constructor), and every spawn is bounded by [`STDIO_TIMEOUT`]. That is why the
//! `mcp.manage` permission is the gate for registering one.

pub use wp_features::mcp::process::TokioSpawner;
use wp_features::mcp::stdio::StdioTransport;

/// The spawner this process uses.
pub type StdioSpawner = TokioSpawner;

/// One stdio transport, for a server row whose transport is `stdio`.
pub fn stdio_transport() -> StdioTransport<StdioSpawner> {
    StdioTransport::new(TokioSpawner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_features::mcp::stdio::STDIO_TIMEOUT;

    /// The ceiling is thirty seconds and a spawn has no way to raise it: a hung server
    /// must not outlive the request that started it.
    #[test]
    fn the_spawn_ceiling_is_the_documented_thirty_seconds() {
        assert_eq!(STDIO_TIMEOUT.as_secs(), 30);
        let _ = stdio_transport();
    }
}
