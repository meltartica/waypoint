# Code Conventions — Modularity Budgets and Documentation Contract

Two rules, both enforced by `bun run check:budget` (`scripts/check-code-budget.ts`):

1. **No file becomes a directory's worth of concerns.** Hard line budgets, and
   existing debt may only shrink.
2. **Every non-trivial file and every export explains itself** — the contract,
   the failure modes, the ordering constraints. Not what the code does; a
   reader can see that.

Why this file exists: the backend's invariants are carried by its comments (27.8%
comment density) and its maintainability is carried by small files. Both erode
the moment nobody checks. This is the check.

---

## 1. Line budgets

| Rule | Limit | Applies to |
|---|---:|---|
| Non-blank lines per file | **300** | `.ts`, `.tsx`, `.rs` |
| Lines per function | **80** | counted from signature to closing brace |
| Parameters per function | **4** | beyond that, one named options object |
| Nesting depth | **3** | deeper → early return or extract |

Non-blank means a line with at least one non-whitespace character. Comments
count — a 280-line file that is 200 lines of comment is still 280 lines to hold
in context.

### 1.1 The allowlist, and why it only shrinks

35 files currently exceed the line budget, and 82 files over 60 lines carry no
header docblock. A flag day would stop all work, so the script keeps
`scripts/code-budget.allow.json` with two independent grandfathers:

- **`entries`** — files over 300 non-blank lines, with their measured count.
  A file **not** listed must obey the budget; a file **listed** must not exceed
  its recorded count.
- **`headerExempt`** — files that were already too long to skip documenting. A
  *new* file gets no such grace, which is the point of writing the rule down.

Editing the allowlist upward fails review. The only accepted edits are lowering
a number after a split, and deleting an entry.

This is the difference between a budget and a wish.

### 1.2 Exceeding a budget

Do not raise the limit. Either:

- **Split by concern**, not by line count. A 900-line route file is usually
  request-parsing, business logic, and response-framing — three files.
- **Extract the sequence**, not the length. A long function is usually two
  named steps; give each a name that appears in its docblock.

Splitting on a line boundary (a `part-2.ts` continuation file) is rejected: it
moves the problem into the import graph.

---

## 2. Directory shape

```
<concern>/
  index.ts          # composition + re-export only. No logic, no side effects.
  <verb>-<noun>.ts  # one exported concern per file
  types.ts          # only when shared by 3+ siblings
```

- A directory may hold a single file (`services/redis.ts`). A file may not hold
  a directory's worth of concerns.
- `index.ts` re-exports. If it has an `if`, the concern belongs in a sibling.
- Prefer a flat directory of well-named files over `a/a.ts`, `a/a-utils.ts`,
  `a/a-helpers.ts`. "Utils" and "helpers" are names for things that were not
  understood yet.

### 2.1 Naming

| Kind | Pattern | Example |
|---|---|---|
| Route module | `routes/<surface>/<part>.ts` | `routes/anthropic/envelope.ts` |
| Service | `services/<concern>/<aspect>.ts` | `services/gateway-limits/admission.ts` |
| Provider adapter | `providers/<name>/<aspect>.ts` | `providers/codex/body.ts` |
| Pure helper | `<verb>-<noun>.ts` | `resolve-alias.ts`, `build-envelope.ts` |

Local imports keep the `.js` extension even in TypeScript (Bun resolves to
`.ts`). This is not a style preference; omitting it breaks the built output.

---

## 3. Documentation contract

### 3.1 File header docblock — required above 60 non-blank lines

The first thing in the file, `/** ... */`. Three parts, in this order:

1. **What this file owns.** One sentence, the responsibility only.
2. **What it does not own**, when a sibling is easily confused with it.
3. **Invariants** it protects, and what breaks if they are violated.

```ts
/**
 * SSE/NDJSON writing that survives the client hanging up.
 *
 * Every streaming route wraps its raw controller in this.
 *
 * Two things go wrong without it, and both only appear once cancellation is
 * wired up:
 *  - `controller.enqueue()` on a cancelled stream throws, and the throw lands
 *    inside the route's own `catch`, whose first action is another enqueue.
 *  - The terminal frame is written after the generator returns; for an aborted
 *    request nobody receives it, and writing it triggers the throw above.
 *
 * Deliberately not a queue: it adds no latency and holds no backpressure state.
 */
```

That is the standard this repo already meets in its best files. Note what it
does *not* do: it never restates the function signatures below it.

### 3.2 Every export gets a doc comment

Contract, failure modes, ordering. In that order.

```ts
/**
 * Resolves the caller from a gateway key or a dashboard JWT and enforces
 * per-key policy.
 *
 * Ordering is load-bearing: key policy is enforced BEFORE the role lookup, so a
 * throttled request spends no database round trip.
 *
 * Permissions must be resolved exactly as `authMiddleware` resolves them. An
 * earlier version set `userId` but left `permissions` empty, which denied every
 * key-authenticated request and made the MCP gate inert rather than restricted.
 *
 * @throws GatewayPolicyError when the key is over budget, rate limited, or the
 *   model is not in `allowedModels`. Callers map this to a 4xx in their own
 *   protocol envelope; it must never be logged as a provider failure.
 */
```

Requirements per export:

| Element | Required when |
|---|---|
| One-line contract | Always |
| Failure modes / thrown errors | The function can throw or return an error variant |
| Ordering constraints | Two or more calls must happen in sequence |
| Unit of a numeric parameter | Always (`ms`, Unix **seconds**, USD per 1M tokens) |
| Historical `why` | A non-obvious decision is being preserved |

### 3.3 Invariants live at the site that can break them

Not in a central document — those rot without anyone noticing they are stale.
The comment sits beside the line that violates it:

```ts
// `completed` is emitted exactly once, here. Adapters emit their own `done`;
// it is swallowed below. Two `done` events close the caller's stream twice and
// the second one is silent.
```

`TRAP:`-prefixed comments are reserved for failure modes this repo keeps
rediscovering. Grep `TRAP:` for the complete list. Current members:

- `TRAP:` Prisma `create`/`update` `data` is a mapped union — a removed field
  typechecks and fails only at runtime.
- `TRAP:` `DbNull` vs `JsonNull`. Clearing a nullable `Json` column needs raw SQL.
- `TRAP:` `model_prices."syncedAt"` and `requests."timestamp"` are camelCase with
  no `@map`. Unquoted, Postgres lowercases them and errors.
- `TRAP:` Route order beats specificity. `/mcp/check-all` after `/:slug` is read
  as a slug.
- `TRAP:` Never set `Connection` on the origin SSE response — it is hop-by-hop.
- `TRAP:` Do not re-emit `tool_call` for a gateway-executed tool; the row spins
  forever.
- `TRAP:` `Account.tokenExpiresAt` is Unix **seconds**; `sessionExpiresAt` is an
  ISO string. Rendering them alike puts one 50 years out.

### 3.4 Constants

A constant's value is a fact. Its *reason* is knowledge:

```ts
/** 120 s: a provider 5xx storm clears in under two minutes, and a shorter
 *  window put healthy accounts back in rotation mid-outage. */
const QUARANTINE_MS = 120_000;

// Minutes, not a duration string: this value is compared against a Unix
// *seconds* column, so a "5m" spelling here would be off by 60x.
const TOUCH_INTERVAL_MIN = 5;
```

Units always. Seconds vs milliseconds has cost this repo real bugs (the
`instance-settings` duration bounds were validated in ms while displayed in
hours, which made both session lifetimes unsettable).

### 3.5 Prohibited

- Changelog comments (`// 2026-03-14: changed X`) — git holds it.
- Commented-out code — git holds it.
- Restating the signature (`// returns a string`).
- Personal notes, ticket numbers without a decision, `TODO` without an owner.
- Any em dash in user-visible copy (labels, toasts, titles). Use a period,
  comma, semicolon or hyphen.

---

## 4. Rust specifics

If and when Rust code lands, the contract gets mechanically enforced instead of
reviewed:

```rust
#![deny(missing_docs)]        // crate root of every public crate
#![deny(clippy::missing_errors_doc)]
```

| Element | Form |
|---|---|
| Module doc | `//!` at the top of `mod.rs` / the module file |
| Public item | `///` with a `# Errors` and `# Panics` section where applicable |
| Invariant | A `debug_assert!` plus the comment, so tests enforce it |
| Trap | `// TRAP:` same prefix, same meaning |

Same 300-line ceiling per `.rs` file. A Rust file past 300 lines is almost
always two modules that were not split.

---

## 5. Running the check

```sh
bun run check:budget                       # report; fails on new debt or growth
bun run check:budget --strict               # also fail on undocumented exports
bun run check:budget --json                 # machine-readable, for a pre-commit hook
bun run check:budget --write-allowlist      # re-baseline (only after a split)
bun run typecheck:scripts                   # tsc -p scripts/tsconfig.json
```

Exit codes: `0` clean, `1` violations, `2` bad config.

The check is deliberately **not** part of `bun run verify`. `verify` is the CI
gate and must stay green; the budget is a ratchet a reviewer runs with the diff.
Wiring it into `verify` today would fail every build on pre-existing debt, which
is how a control becomes decorative - people append `|| true` and stop reading.

### 5.1 Current state

Measured on the tree as committed:

| Metric | Count |
|---|---:|
| Files scanned | 158 |
| Files over 300 non-blank lines | 35 (allowlisted) |
| Files over 60 lines with no header docblock | 82 (header-exempt) |
| Functions over 80 lines | 21 (warn) |
| Failing violations | **0** |

The worst offenders and their target splits are in
[`rust-backend-migration-plan.md` §6.3](./rust-backend-migration-plan.md#63-current-debt-and-the-target-split),
and each allowlist entry carries its own split target in `reason`.

---

## 6. Review checklist

Copy this into the PR description:

```
- [ ] No new file over 300 non-blank lines (or allowlist entry added: why?)
- [ ] No function over 80 lines
- [ ] Header docblock on every file over 60 lines
- [ ] Every export documents contract + failure modes
- [ ] New invariants documented at the site that can break them
- [ ] New traps prefixed `TRAP:`
- [ ] Units on every constant
- [ ] No em dash in user-visible copy
- [ ] bun run verify green
- [ ] FEATURES.md carries the live evidence for any behavioural change
```
