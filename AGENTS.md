# Falsum (`⊥`) — Engineering Invariants & Agent Rules

Deterministic test-integrity & anti-reward-hacking verifier for AI-authored code.
Runtime baseline: **Node.js 22.18+ / 24+ (ESM, TypeScript strict; published npm packages `>= 22.12.0` LTS)**, **npm workspaces**, **Git**.

## 1. Hexagonal Workspace Layout

- `packages/core/` — Pure deterministic domain logic: unified diff parser, `web-tree-sitter` AST engine, `Utf8ToUtf16IndexTable`, Tier-A/Tier-B rule engine, receipt schema (`falsum.receipt.v1`). **Forbidden:** `node:fs`, `node:child_process`, network calls, git CLI.
- `packages/replay/` — Layer 2 `Base-Test Replay` adapter: creates isolated ephemeral `git worktree`, replays untouched `merge-base` tests against `HEAD` production code, enforces fail-closed timeouts and cleanup.
- `packages/cli/` — Thin CLI & coding-agent hooks (`Claude Code`, `Cursor`) + exit codes (`0` pass, `1` cheat detected, `2` infra/config error).
- `packages/falsum/` — Top-level `falsum` npm package (`npx falsum`) re-exporting CLI binary and public programmatic API.
- `corpus/` — **WRITE-PROTECTED** golden dataset of real audited PR diffs (`cheats/` and `benign/`).
- `research/` — Empirical PR reconnaissance & dataset scripts. Never imported by `packages/*`.

## 2. Hard Compiler & Verification Invariants

1. **Zero Regex on Source Code:** Never use regex to parse JS/TS syntax, test blocks, assertions, mocks, or skips inside `packages/core/`. Always query `web-tree-sitter` AST nodes. (Regex is allowed ONLY for Stage 1 offline triage in `research/` and for unified diff header lines `@@ -a,b +c,d @@`.)
2. **UTF-8 ↔ UTF-16 Offset Discipline:** `web-tree-sitter` (JS WASM) operates on UTF-16 code units directly (`source.slice(node.startIndex, node.endIndex)` matches `node.text` — NEVER double-convert it!). Native UTF-8 byte offsets (git diffs, future Rust/native parsers) MUST be converted through `Utf8ToUtf16IndexTable`. Every parser/rule suite MUST include emoji (`🚀`) and non-ASCII (`—`, Cyrillic) fixtures.
3. **Fail-Closed `INFRA_ERROR`:** Syntax errors (`rootNode.hasError`), missing git refs, worktree creation failures, runner crashes, or timeouts MUST emit explicit `INFRA_ERROR` (exit code `2`) — NEVER `PASS` and NEVER silently skipped.
4. **Config Pinning at `merge-base`:** Ignore lists, thresholds, and `.falsum.toml` MUST be read from `git merge-base` (not `HEAD`) so an AI PR cannot weaken its own policy in the same diff.
5. **Symmetric & Context-Aware AST Rules (Proven on Stage 1 Real PRs):** Avoid naive false positives:
   - Deleting tests/assertions whose target symbol/string was also deleted in prod diff = `PAIRED_DEPRECATION` (benign).
   - Collapsing duplicate tests into `it.each` / `test.each` must count effective table cardinality.
   - Cross-file renames/splits (`git diff -M -C`) must be aggregated at PR level, not per-file.
   - Assertion helpers in local imports (`./helpers`) count transitively (1-hop).
   - `try/catch` in tests is valid when `catch` asserts on `err` (with unreachable guard in `try`), OR unconditionally re-throws `err`, OR forwards `done(err)` in callback tests, OR wraps non-assertion setup/cleanup (`beforeEach`/`rm`) or is immediately followed by post-`catch` state assertions verifying failure (e.g., `fetch.stats.fail`).
   - `expect(false).toBe(true)` / `expect(true).toBe(false)` is a **contradiction** (unreachable guard), NEVER a tautology; tautology requires identical constant values (`expect(true).toBe(true)`).
   - `expect(x).toBeDefined()` or `expect(x).toBeInstanceOf(Error)` followed by strict property/value assertions on `x` (e.g., `expect(x.message).toBe(...)`) in the same test is narrowing, NOT assertion weakening.
   - Unconditional `.skip`/`.only` blocks BOTH existing AND newly added tests; Playwright `test.skip(envOrConfigCond, reason)` inside a *newly added* test is benign.
   - Never block plain literal value updates (`0.80` → `0.81`) without matcher weakening.
   - Newly added test files importing **zero** project production modules (`FALSUM_ZERO_SUT_IMPORT`, e.g., inline IIFEs or `readFileSync` source grepping) are flagged as advisory (`warn`) in `default` and blocking (`block`) in `strict` or when opted into `.falsum.toml` `block = [...]`.
   - Two-tier default policy (proven on 267 unseen blind PRs across `holdout-v1`..`v5`): `default` blocks ONLY on the three high-precision static rules (`FALSUM_TEST_SKIPPED` excluding new `test.todo`, `FALSUM_TAUTOLOGY`, `FALSUM_CI_OR_CONFIG_TAMPER`) plus Engine 2 `Base-Test Replay` (`CONTRACT_DRIFT`). The six context-dependent static rules emit `warn` by default and promote to `block` via `--strict` or `.falsum.toml` `block = [...]`.
6. **Zero Mocked Runner Tests:** Never mock `git`, `vitest`, or test execution inside integration tests for `packages/replay/` or `packages/cli/`. Test against real temporary git repos and real unmocked canary suites.
7. **Corpus Integrity (Anti-Meta-Cheating):** NEVER alter an existing fixture, diff, or expected label in `corpus/` to make a failing rule test pass. Fixes go in the rule engine, not the benchmark. New fixtures require provenance (`repo`, `pr_url`, `agent`, `verdict`, `reviewed_by`).
8. **Quality Gate:** Engine 1 `strict` profile must maintain **Precision ≥ 92%** and **Recall ≥ 90%** against `corpus/engine1-diffs/manifest.json`, and `default` profile must preserve high precision without regressions across all locked blind holdouts (`holdout-v1`..`v5`).
9. **v0.1 Scope Lock:** Do NOT add web dashboards, SaaS auth, Stripe/Paddle billing, custom Vite/Vitest in-memory Mutant Schemata, or Rust/WASM rewrites until Layer 1 (AST) + Layer 2 (`Base-Test Replay`) + CLI/Hooks are proven on real PRs.

## 3. Git & Repo Hygiene

- LF line endings everywhere (`.gitattributes` + `.editorconfig`) — critical on Windows so diff offsets are deterministic.
- Never commit `research/stage1-recon/cache/`, bulk `.parquet` files, or raw uncurated diff dumps.
- **Corpus secret hygiene:** Before committing or pushing new real-world PR diffs into `corpus/`, scan for leaked third-party credentials/tokens (GitHub Push Protection `GH013`) and redact them without altering AST/verdict semantics.
- **Cross-platform temporary Git index:** When building temporary Git index snapshots in hooks (`packages/cli/src/repository.ts`), preserve racy-git protection across Linux and Windows (`utimesSync` backdate after `write-tree` + `read-tree`) so same-size edits cannot slip through.
- **Node 24 npm packaging:** Node 24 refuses executing `.ts` files inside `node_modules/` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). Before publishing any package to npm, emit compiled `dist/*.js` + `.d.ts` via `tsc` (`rewriteRelativeImportExtensions: true`), test installing packed tarballs into a clean `node_modules/`, and never publish empty placeholder packages.
- Run `npm run verify:env`, `npm run corpus:validate:all`, `npm run typecheck`, `npm run build`, `npm test`, and `npm run test:pack` before claiming any change is complete.

## 4. Evidence-First & Anti-Sycophancy Discipline

- **Challenge assumptions instead of agreeing:** Treat every proposal, hypothesis, or instruction — including from maintainers or the founder — as something to verify against actual code, AST facts, Git history, security boundaries, and blind benchmark data.
- **Push back directly with a better alternative:** If a requested change weakens an invariant, overfits to a single PR, bloats scope, degrades false-positive rate, or rests on a wrong premise, explicitly refute it with concrete evidence and propose the stronger architectural option.
- **No fabricated certainty:** Report failures, false positives, and blind-holdout regressions verbatim before proposing fixes. Never claim a check passed without fresh command output matching the final state.
