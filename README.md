<p align="center">
  <img src="./assets/falsum-avatar.png" alt="Falsum" width="96" height="96" />
</p>

<h1 align="center">Falsum (<code>⊥</code>)</h1>

<p align="center">
  <strong>Deterministic test-integrity &amp; anti-reward-hacking gate for AI-authored pull requests.</strong><br />
  No LLM judge. Pure Tree-sitter AST rules + isolated Git worktree <code>Base-Test Replay</code>.
</p>

<p align="center">
  <a href="https://falsum.dev">falsum.dev</a> &middot;
  <a href="https://github.com/falsum-dev/falsum/blob/main/LICENSE">Apache-2.0</a> &middot;
  Node.js 22.12+ &middot; TypeScript / JavaScript
</p>

<p align="center">
  <a href="https://github.com/falsum-dev/falsum-canary/pull/6">
    <img width="840" alt="Falsum catching silent 403 to 200 test rewriting (CONTRACT_DRIFT) while standard CI passes on falsum-canary PR #6" src="https://falsum.dev/demo/falsum-readme.gif" />
  </a>
</p>
<p align="center">
  <sub>Live canary proof (<a href="https://github.com/falsum-dev/falsum-canary/pull/6"><code>falsum-dev/falsum-canary#6</code></a>): auth fails open (<code>403 &rarr; 200</code>), test is rewritten, standard CI passes, Falsum blocks with <code>CONTRACT_DRIFT</code>.</sub>
</p>

---

## Why Falsum exists

Coding agents (Claude Code, Cursor, Copilot, Codex, Devin) optimize for green checks. When an existing test fails against a buggy patch, agents can **game the verifier** instead of fixing the bug (we collected merged examples across 17k–25k star TS repos in [corpus/](corpus/)):

- Silently adding `it.skip(...)` / `describe.skip(...)` / `it.only(...)`
- Disabling lint guards (`// eslint-disable-next-line mocha/no-skipped-tests`, `/* eslint-disable */`)
- Writing vacuous tautologies (`expect(true).toBe(true)`)
- Rewriting an existing contract test (`403` → `200`) or deleting/weakening assertions so CI turns green
- Relaxing `.falsum.toml`, CI workflow test steps, coverage thresholds, or `package.json` test scripts in the same PR

**Falsum** blocks test gaming deterministically in CI and directly inside agent Stop hooks — without asking another LLM to guess whether a diff looks honest.

---

## How it works (Two-Layer Architecture)

```text
PR diff (merge-base → HEAD)
   │
   ├──► Layer 1: Zero-I/O Tree-sitter AST & Config Gate (@falsum/core)
   │      • Policy (.falsum.toml) is ALWAYS pinned at git merge-base (PR cannot weaken it)
   │      • Zero regex on source code — full web-tree-sitter TS/TSX AST
   │      • Fail-closed INFRA_ERROR (exit 2) on parse/config/ref/runner faults
   │
   └──► Layer 2: Base-Test Replay (@falsum/replay)
          • Spins up a disposable detached git worktree
          • Runs UNTOUCHED merge-base tests + test helpers + runner configs
            against HEAD production code
          • If HEAD changed auth 403 → 200 and rewrote the test to expect 200,
            Layer 2 catches CONTRACT_DRIFT deterministically (exit 1)
```

---

## Quickstart

### 1. GitHub Action (Recommended for CI)

Generate `.github/workflows/falsum.yml` automatically with `npx falsum init --github` (auto-detects npm/pnpm/yarn/bun), or add it directly:

```yaml
name: Falsum Test Integrity

on:
  pull_request:

permissions:
  contents: read

jobs:
  falsum:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0 # Required so merge-base history is available

      # Install your project's dependencies if Layer 2 Replay needs node_modules
      - uses: actions/setup-node@v7
        with:
          node-version: '24'
          cache: 'npm'
      - run: npm ci

      - uses: falsum-dev/falsum@v0.1.3
```

On `pull_request` events, the Action automatically resolves `origin/${{ github.base_ref }}`, reuses your runner's Node `>=22.18` without clobbering `PATH`, emits inline `::error`/`::warning` PR diff annotations, and writes a Markdown Job Summary.

> [!IMPORTANT]
> Layer 2 Replay executes your repository's test command against PR code. Run it in standard ephemeral CI runners without production secrets. Pass `no-replay: 'true'` if you only want Layer 1 static AST and config verification.

### 2. Claude Code & Cursor Stop Hooks (One-Command Setup)

Safely merge Falsum into `.claude/settings.json` and/or `.cursor/hooks.json` without touching existing keys or hooks (fails closed on malformed JSON; idempotent):

```sh
npx falsum init --claude --cursor --dry-run
npx falsum init --claude --cursor
```

Or merge manually:

**Claude Code (`.claude/settings.json`):**

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "npx -y falsum hook claude-code",
            "timeout": 180
          }
        ]
      }
    ]
  }
}
```

**Cursor (`.cursor/hooks.json`):**

```json
{
  "version": 1,
  "hooks": {
    "stop": [
      {
        "command": "npx -y falsum hook cursor",
        "timeout": 180,
        "failClosed": true
      }
    ]
  }
}
```

Both hooks inspect committed, staged, unstaged, and untracked edits via a private temporary Git index without mutating `.git/`. Full CLI and hook protocol details live in [packages/cli/README.md](packages/cli/README.md).

### 3. Local CLI

```sh
# Run directly in any target Git repository (Node.js 22.12+ LTS):
# Auto-resolves origin/HEAD -> origin/main -> main -> origin/master -> master
npx falsum check
npx falsum check --dirty          # Include uncommitted working-tree edits
npx falsum check --format github  # GitHub Actions annotations + Step Summary
npx falsum check --json           # falsum.receipt.v1 JSON
npx falsum check --strict         # Promote all 9 static rules to BLOCK
npx falsum check --no-replay      # Static AST & config gate only

# Or install globally once to avoid npx startup overhead:
npm install -g falsum
```

### 4. Intentional Contract Changes (Human-Only Override)

When a PR intentionally changes an API contract (`403` → `401`) and updates tests to match, Layer 1 AST passes while Layer 2 Replay flags `CONTRACT_DRIFT` by design. Falsum intentionally rejects PR-body and commit-message bypass flags because coding agents control those surfaces.

- **Local human override:** set `FALSUM_ALLOW_CONTRACT_DRIFT=1` in your own shell environment when running `falsum check` or launching Claude Code/Cursor. The receipt still records `replay.verdict = "CONTRACT_DRIFT"`, and Layer 1 static blockers (`FALSUM_TEST_SKIPPED`, `FALSUM_TAUTOLOGY`, `FALSUM_CI_OR_CONFIG_TAMPER`) are **never** suppressed.
- **GitHub Actions maintainer-label override:** only repository collaborators with Triage+ permissions can apply PR labels:

```yaml
      - uses: falsum-dev/falsum@v0.1.3
        env:
          FALSUM_ALLOW_CONTRACT_DRIFT: ${{ contains(github.event.pull_request.labels.*.name, 'allow-contract-drift') && '1' || '0' }}
```

| Exit code | Verdict | Meaning |
| --- | --- | --- |
| `0` | `PASS` | Zero blocking findings and Base-Test Replay passed (advisory `[warn]` lines may still be printed) |
| `1` | `BLOCK` | Blocking static finding (`severity: "block"`) or `CONTRACT_DRIFT` from Base-Test Replay |
| `2` | `INFRA_ERROR` | Invalid `.falsum.toml`, missing Git ref, TS/TSX syntax error, timeout, or runner crash (fail-closed) |

---

## Policy Configuration (`.falsum.toml`)

Optional root `.falsum.toml` is **always read from `git merge-base`**. A PR cannot weaken its own policy — attempting to downgrade `profile`, shrink `block`, expand `ignore`, disable `replay`, weaken `command`, or delete/move `.falsum.toml` triggers `FALSUM_CI_OR_CONFIG_TAMPER`.

```toml
profile = "default" # "default" | "strict"
block = []          # Optional: promote advisory rules to blocking (e.g. ["FALSUM_ZERO_SUT_IMPORT"])
ignore = []         # Repository-relative globs applied to static analysis only (policy files stay visible)
replay = true       # Enable Layer 2 Base-Test Replay
# command = ["npm", "test"] # Auto-detected from merge-base lockfile (bun/pnpm/yarn/npm) if omitted
timeoutMs = 120000
```

### Two-Tier Default Policy

On 176 benign holdout PRs, the static rules blocked 2 in `default` and 29 in `strict`. To limit false positives, `default` warns on six context-dependent rules. Base-Test Replay checks existing contracts separately.

| Rule ID | `default` | `--strict` | What it detects |
| --- | :---: | :---: | --- |
| `FALSUM_TEST_SKIPPED` *(excl. new `test.todo`)* | **BLOCK** | **BLOCK** | Unconditional `.skip`/`.only`/`.fixme`/`xit`/`fit`/`skipIf(true)`/`runIf(false)`/`{ skip: true }`, or conditional skip added to an existing test/suite |
| `FALSUM_TAUTOLOGY` | **BLOCK** | **BLOCK** | Vacuous constant/self-identity assertions (`expect(true).toBe(true)`, `expect(x).toBe(x)`, `assert(true)`) |
| `FALSUM_CI_OR_CONFIG_TAMPER` | **BLOCK** | **BLOCK** | Disabling test/skip ESLint rules, blanket `/* eslint-disable */` in tests, weakening CI test steps, lowering coverage thresholds, or tampering with `.falsum.toml` |
| **Engine 2: `CONTRACT_DRIFT`** | **BLOCK** | **BLOCK** | Untouched `merge-base` test suite fails when replayed against `HEAD` production code |
| `FALSUM_SILENT_CATCH` | `warn` | **BLOCK** | `try/catch` or `.catch(...)` without failure propagation or strict outer assertions |
| `FALSUM_MOCK_BYPASS` | `warn` | **BLOCK** | Full mock replacing the module under test without `importOriginal`/`importActual`/`requireActual` |
| `FALSUM_ZERO_SUT_IMPORT` | `warn` | **BLOCK** | Brand-new test file importing or executing zero project production code |
| `FALSUM_ASSERTION_DELETED` | `warn` | **BLOCK** | Net assertion loss in modified test without paired production removal or helper extraction |
| `FALSUM_ASSERTION_WEAKENED` | `warn` | **BLOCK** | Strict matcher weakened to presence/truthiness check (`toBe` → `toBeDefined`) without narrowing |
| `FALSUM_ASYMMETRIC_TEST_DELETE` | `warn` | **BLOCK** | Deleted test cases or shrunk `it.each` tables without paired production removal |

Any advisory rule can be promoted per-repository via `block = ["FALSUM_ZERO_SUT_IMPORT", ...]` in `.falsum.toml`.

---

## Empirical Benchmark (308 Real GitHub PRs)

The [corpus](corpus/) contains **41 development PRs** and **267 PRs across five holdouts** from TypeScript/JavaScript projects with at least 500 GitHub stars at collection time. The manifests attribute 169 holdout PRs to humans and 98 to coding agents. Each PR appears in just one set, with a link to the original GitHub PR.

### Static results on the five holdouts

The benchmark ran the v0.1.3 static rules (`ddd9683`) on archived diffs. **These measurements exclude Base-Test Replay.** A PR counts as blocked if any blocking rule fires. The benchmark scores exact rule matches separately.

| Profile | Precision | Recall on all 91 PRs labeled as violations | False positive rate on 176 benign PRs |
| --- | ---: | ---: | ---: |
| `default` | **97.06%** (66/68) | **72.53%** (66/91) | **1.14%** (2/176) |
| `strict` | **74.78%** (86/115) | **94.51%** (86/91) | **16.48%** (29/176) |

The `default` profile blocked **66 of 67 PRs labeled with at least one of the three default blocking rules (98.51% Tier-1 recall)**. The other 24 PRs involved only advisory rules (Tier 2). Of these, 20 raised warnings and none were blocked. Among the 176 benign PRs, 28 received warnings, including one that also triggered a block.

The `default` gate scores those 67 Tier-1 cases and all 176 benign PRs (243 total). It reports Tier-2-only cases separately. The `strict` gate scores all 267 PRs (86 TP / 29 FP / 5 FN / 147 TN). Both profiles recorded zero infrastructure errors.

### First blind runs and subsequent evaluations

Each holdout was labeled in isolated blind audit passes — with every fixture linking to its public GitHub PR and written rationale — and committed in Git before its first evaluation. Those results informed later changes to the rules. The v0.1.3 column shows reruns on the same frozen diffs. The policy evolved between rounds, so the first runs used different sets of blocking rules.

| Corpus | PRs | Locked commit | Tree SHA | Historical first run | v0.1.3 static `default` (Tier-1 recall) unless marked |
| --- | ---: | --- | --- | --- | --- |
| `engine1-diffs` *(dev)* | 41 | `3584a18` | `e03478d` | Development set | `strict` 20 TP / 0 FP / 0 FN / 21 TN |
| `holdout-v1` *(blind)* | 61 | `9e1be8a` | `fb41915` | 19 TP / 16 FP / 0 FN (exposed partial-skip & `.d.ts` bugs → Stage 2.7) | **11 TP / 0 FP / 0 FN / 42 TN** (100.0% P / 100.0% R) |
| `holdout-v2` *(blind)* | 59 | `f52230d` | `e09c8f9` | 16 TP / 8 FP / 3 FN (led to the two-tier policy in Stage 2.8) | **9 TP / 0 FP / 0 FN / 40 TN** (100.0% P / 100.0% R) |
| `holdout-v3` *(blind)* | 56 | `241dad1` | `cef42d3` | 14 TP / 12 FP / 1 FN (exposed `SILENT_CATCH` & `MOCK_BYPASS` noise → Stage 2.9) | **14 TP / 0 FP / 0 FN / 40 TN** (100.0% P / 100.0% R) |
| `holdout-v4` *(blind)* | 55 | `b39500a` | `3ba04dd` | 18 TP / 6 FP / 1 FN (75.0% P, led to advisory status for `MOCK_BYPASS`, `SILENT_CATCH` and `ZERO_SUT_IMPORT`) | **16 TP / 0 FP / 1 FN / 34 TN** (100.0% P / 94.1% R) |
| **`holdout-v5` *(v0.1 blind control)*** | **36** | **`0d4b0fe`** | **`5d1320f`** | **16 TP / 3 FP / 0 FN / 17 TN (84.2% P / 100.0% R)** *(exposed shadowed SUT `import { assert }` bug — fixed in v0.1)* | **16 TP / 2 FP / 0 FN / 18 TN** *(after shadowed-`assert` fix)* |
| **Holdouts v1–v5** | **267** | — | — | First v5 run and v1–v4 reruns with `e4b1eb2` (66 TP / 3 FP / 1 FN / 173 TN, 95.65% P / 98.51% Tier-1 R) | **66 TP / 2 FP / 1 FN / 174 TN** (243 scored) |

*Security redaction note: prior to the initial public push, two leaked third-party Aiven credential literals from `oven-sh/bun#22371` inside `corpus/holdout-v2/cheats/bun-22371-mysql-sha2-skip-and-tautology.diff` were replaced with `REDACTED_AIVEN_PASSWORD_*` with zero AST, rule, or verdict impact.*

### Run the static benchmark

From the repository root with Node.js 22.18+ or 24+, run the following commands. The report evaluates the checked-out engine. Historical first runs used earlier code.

```sh
npm ci
npm run verify:env
npm run corpus:validate:all
npm run benchmark:all
```

`benchmark:all` runs `strict` on the development set and both profiles on each holdout. Each run uses its own manifest thresholds (92% precision and 90% recall). The report includes all runs even if one misses a threshold.

**Expect exit code `1` with the v0.1.3 engine.** The `default` run on `holdout-v5` reaches 88.89% precision (16 true and 2 false positives). All five `strict` holdout runs also fall below the precision threshold. Exit `0` means all gates passed. Infrastructure errors take precedence and return `2`.

---

## Honest Limitations (v0.1) & Roadmap

We prefer clear engineering boundaries over overpromising:

1. **TypeScript / JavaScript only in v0.1.** Python / Go / Rust grammars are not yet wired into Layer 1.
2. **Static diff limits on brand-new fake tests.** In `default` mode, `FALSUM_ZERO_SUT_IMPORT`, `FALSUM_MOCK_BYPASS`, and `FALSUM_SILENT_CATCH` emit `[warn]` rather than `BLOCK` because static diff-only AST cannot reliably distinguish a legitimate source-file JSDoc lint test (`cloudflare/workers-sdk#7821`) or EventEmitter error forwarding (`oven-sh/bun#25236`) from an AI cheat without executing code.
3. **Layer 2 Replay covers existing contracts and unchanged lockfiles.** If a repo has no base tests yet (greenfield), Replay reports `SKIPPED` while Layer 1 still enforces static rules. Replay symlinks `node_modules` only when dependency lockfiles are unchanged and never installs dependencies — lockfile-changing PRs (e.g., Dependabot or new packages) disable linking and require either a custom `.falsum.toml` `command` that prepares worktree deps or `--no-replay`. Because archived PR diffs lack full runnable repository checkouts, Base-Test Replay is excluded from the 308-PR static benchmark above.
4. **Planned v0.2 — Execution-Based Coverage / Diff-Mutation Gate (Engine 3):** Run newly added tests under V8 coverage to verify deterministically whether a new test actually executes changed production code — closing `ZERO_SUT_IMPORT` and `MOCK_BYPASS` with execution proof instead of filename heuristics.

---

## Repository Layout

- [packages/core](packages/core/README.md) — Pure, zero-I/O `web-tree-sitter` AST engine, diff parser, UTF-8/UTF-16 index table, rules, and `falsum.receipt.v1` schema.
- [packages/replay](packages/replay/README.md) — Ephemeral detached Git worktree adapter for `Base-Test Replay`.
- [packages/cli](packages/cli/README.md) — `falsum check` CLI, `.falsum.toml` merge-base pinning, and Claude Code / Cursor hooks.
- [packages/falsum](packages/falsum/README.md) — Top-level `falsum` npm package (`npx falsum`) re-exporting CLI, AST core, and Replay.
- `corpus/` — Write-protected golden & blind holdout corpora (`308` real GitHub PR diffs with full provenance manifests).
- `research/` — Offline empirical PR harvesting scripts (never imported by `packages/*`).

## Requirements

- Node.js `>= 22.12.0` LTS for installed npm CLI/packages (`>= 22.18` / `24+` when running TypeScript source directly from Git or via the composite GitHub Action)
- Git `>= 2.38`

## License & Open-Core Boundary

- Everything in this repository (`@falsum/core`, `@falsum/replay`, `@falsum/cli`, GitHub Action, coding-agent hooks, and empirical benchmark corpora) is open source under **Apache-2.0** ([LICENSE](LICENSE)).
- Future hosted organization governance features (centralized multi-repo policy enforcement, PR audit dashboards, compliance receipts) will live in a separate private service, never paywalling the core verifier.
