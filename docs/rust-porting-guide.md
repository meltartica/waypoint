# Rust Porting Guide

Binding rules for anyone (human or subagent) porting a module from the
TypeScript backend into `crates/`. Companion to
[`rust-backend-migration-plan.md`](./rust-backend-migration-plan.md) (the plan
and effort model) and [`code-conventions.md`](./code-conventions.md) (the
budgets and comment contract).

Read this before writing code. Every rule below has a counter-experiment in the
repo's history behind it, which is why it is a rule and not a preference.

---

## 1. The workspace

```
crates/
  wp-types/     DTOs, permission catalog          (from packages/types)
  wp-core/      crypto, logger, rate limiter, validators  (from packages/utils)
  wp-db/        sqlx models + migrations
  wp-stream/    StreamEvent, SSE + NDJSON framing, guarded writer
  wp-adapters/  provider specs, adapters, router
  wp-auth/      jwt, sessions, totp, oidc, permissions
  wp-proto/     the five protocol surfaces, one module each
  wp-features/  mcp, sandbox, search, attachments, cache, personalization, cron
  wp-api/       axum wiring, tower layers, controllers
  wp-cli/
```

Dependencies point **down** this list only. `wp-types` is data-only: no tokio, no
HTTP, no database. A crate that needs to *do* something depends on the crate that
holds the types, never the reverse.

## 2. Line and comment budgets — enforced, not advisory

| Rule | Limit |
|---|---:|
| Non-blank lines per `.rs` file | **300** |
| Lines per function | **80** |
| Parameters per function | 4 (else a named options struct) |
| Nesting depth | 3 |
| Module doc (`//!`) | **required**, every file |
| Item doc (`///`) | **required** on every public item |

`missing_docs = "deny"` and `unsafe_code = "forbid"` are set in
`[workspace.lints.rust]`, so a missing doc comment is a **build error**. That is
the point: in the TS version this was a review note and it eroded.

The line budgets are checked too, by `bun run check:crates` (file, header **and
function** length) and by `cargo clippy --workspace --all-targets -- -D warnings`
(which owns parameter count and nesting). Do not trust the bare `cargo clippy`: it
prints the same lints and exits 0. When the function rule was added it immediately
found four functions between 82 and 161 lines, in code that had been reviewed,
tested and green for weeks — a documented limit with no checker is a limit that is
already broken.

A file past 300 lines is two modules. Split by concern, never on a line
boundary — a `part2.rs` continuation file moves the problem into the module tree.
A function past 80 lines is usually two functions separated by a stage comment
(`// ── 2. Password`): that comment is where the cut goes.

## 3. Dependency policy — the build must need no C toolchain

**Forbidden:** `ring`, `rustls`, `jsonwebtoken`, `aws-lc-rs`, or anything else
whose build script invokes a C compiler.

Why: in this environment `cc-rs` cannot run `cl.exe` (the MSVC front-end `c1.dll`
fails to spawn from inside a cargo build script), so any crate that compiles C
fails the whole workspace build. This was measured, not assumed.

Use instead:

| Need | Use |
|---|---|
| TLS | `reqwest` with `native-tls` (**never** `rustls-tls`) |
| JWT (HS256) | `hmac` + `sha2` + `base64` |
| JWT (RS256/ES256, for JWKS) | `rsa`, `p256`, `pkcs8`, `spki` |
| Hashing | `sha2`, `sha1` |
| AEAD | `aes-gcm` |
| Password hashing | `bcrypt` (pure Rust) |
| Base32 (TOTP) | `data-encoding` |
| Redis | `redis` |
| Postgres | `sqlx` |

Shared versions live in `[workspace.dependencies]` at the repo root. Use
`serde.workspace = true` to pull one in. **Do not edit the root `Cargo.toml`.**
If a crate needs something not listed there, add it to **that crate's own**
`Cargo.toml` with an explicit version, and note it in your report.

## 4. How to build and test

```sh
# use your own target dir so parallel agents do not serialize on one lock
$env:CARGO_TARGET_DIR="target/agent-<crate>"
cargo check -p <crate>
cargo test  -p <crate>
```

`cargo` takes a file lock on the shared registry; if a command sits at
"Blocking waiting for file lock", it is another agent — wait, do not kill it.

## 5. Tests: encode the invariant, not the happy path

Every module that ports a documented invariant gets a test that **fails when the
invariant is broken**. A test that only proves the code runs is worthless here.

The invariants are in `../AGENTS.md` §6, §7, §9 and §11, and the porting tasks
name the ones each module owns. Examples of what "encode it" means:

```rust
// Not: "the router returns accounts".
// But: "a held slot is released even when the stream errors", and
//      "branching happens on `stream` before any provider is contacted".
```

Name the test after the invariant, and put the reason in a `///` on the test.

**A capability whose only caller is its own test is not ported.** This is the
expensive lesson of the port: `wp_features::agent::run_loop` was written, tested and
green for weeks while no request path called it, so `mcp: true` took a permission
gate and then made one provider call — a model asking for a tool got
`finish_reason: tool_calls` with nothing executed and an empty reply. The unit tests
could not see it, because the loop was correct; what was missing was the wire.

Two rules follow, and they apply to every remaining seam:

1. **Prove it through a route.** The test for a wired capability drives the real
   handler with `oneshot` and asserts a counter that only the wired path can move
   (`streams() == 2`, `upstream_attempts == 2`, one `[DONE]`), not the shape of an
   intermediate value.
2. **Give the harness the object the route uses.** `wiring::testing::state` built a
   `RouterChatExecutor` over a *fresh empty* router while the route resolved against
   a replaced one. Nothing noticed until something went through the executor. A test
   harness that constructs its own copy of a collaborator is testing a different
   system from the one that ships.

A `grep` for the entry point is the cheap version of this: if a public function's
only match outside its own module is `mod.rs` and its tests, it has no caller.

**A seam that answers a plausible default is the same bug wearing a type.** The
second instance of this class was `People::context`: the interface was right, every
route called it, every test was green — and the Postgres implementation returned
`PersonContext::default()`, so five tables of user-authored context were read by
nothing. It is worse than a missing function, because a missing one does not compile.
The rule: a `pg::` implementation may not answer an empty value it did not read. If
the query is not written yet, refuse (`ApiError::unavailable`) and let the route show
an honest error; do not let "nothing to send" and "nobody ever looked" share an
answer. Audit for it by checking that every `impl` in `seams/pg/` names a table in
its own SQL, and prove the reader at the route against the **adapter's view** of the
request (`RecordingAdapter::requests()`), because assembled context never appears in
a response body.
## 6. Traps to encode in the type system where possible

These are `AGENTS.md` §11 entries that are *fixable by types* in Rust. Fix them;
do not port the comment.

| Trap | Rust answer |
|---|---|
| 22: `tokenExpiresAt` is Unix **seconds**, `sessionExpiresAt` is ISO | distinct newtypes — already done in `wp-types` |
| 11: `DbNull` vs `JsonNull` for a nullable JSON column | `Option<Option<T>>` or a `JsonColumn<T>` newtype; never a bare `Option<T>` |
| 8: two camelCase columns with no `@map` | quote them in raw SQL, or use `#[sqlx(rename = ...)]` and never hand-write the identifier |
| 13: route order beats specificity | register literal segments before `/:id`; a test that asserts `/x/check-all` is not read as an id |
| 4: a model id is not unique across providers | key on `(ProviderName, String)`, not `String` |
| 10: `PROVIDER_MAP` is many-to-one | `fn billing_provider(p: ProviderName) -> BillingProvider` (a function, not an inverted map) |

## 7. Porting order inside a crate

1. Module doc, then types, then pure functions, then I/O.
2. Port the **tests** from the TS file where they exist
   (`apps/api/tests/`, `apps/web/tests/` are pure-logic only by design).
3. Take the doc comment from the TS file with the code. 27.8% of the backend is
   comment, and it is where the specification lives. A port without it is a
   rewrite that deleted the spec.

## 8. Definition of done

- `cargo check -p <crate>` clean, no warnings.
- `cargo test -p <crate>` green.
- No file over 300 non-blank lines; no function over 80 (`bun run check:crates`).
- Every file has `//!`; every public item has `///`.
- One test per invariant the module owns, named after the invariant.
- Nothing outside the crate's own directory was modified, except:
  `crates/<crate>/Cargo.toml` (its own deps) and files your task explicitly names.
