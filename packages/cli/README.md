# @falsum/cli

Requires Node.js 22.12+ (LTS) and Git 2.38+. Install globally (`npm install -g falsum`), run directly via `npx falsum` / `npx @falsum/cli`, or run from a trusted checkout:

```sh
npx falsum check
npx falsum check --dirty
npx falsum check --base origin/main --format github
npx falsum check --base origin/main --json
npx falsum check --base origin/main --strict
npx falsum check --no-replay

# Safe, idempotent setup for Claude Code, Cursor, and GitHub Actions:
npx falsum init --claude --cursor --github --dry-run
npx falsum init --all
```

`check` compares the merge base with committed `HEAD` (pass `--dirty` to also
include staged, unstaged, and untracked working-tree edits via a private
temporary Git index without mutating `.git/`). When `--base` is omitted, Falsum
resolves `origin/HEAD -> origin/main -> main -> origin/master -> master`
automatically; an explicit `--base <ref>` never falls back and fails closed if
missing. Fetch the target branch and full history (`fetch-depth: 0`) in CI.

In `--format text` (default), a clean `PASS` is quiet in pipes/scripts and
prints a single summary line in interactive TTYs. If uncommitted changes exist
and `--dirty` was omitted, a stderr note reminds you to pass `--dirty`.
`--format json` (or `--json`) writes one `falsum.receipt.v1` object to stdout.
`--format github` emits escaped, capped `::error`/`::warning` workflow
annotations and appends a Markdown table to `$GITHUB_STEP_SUMMARY`.

| Exit | Meaning |
| --- | --- |
| 0 | No blocking findings and replay passed (advisory `[warn]` findings may still be printed) |
| 1 | Blocking static finding (`severity: "block"`) or `CONTRACT_DRIFT` |
| 2 | `INFRA_ERROR`, including invalid policy, missing refs, parse or runner failure |

### Two-Tier Policy Profiles (`default` vs `strict`)

- **`default` (recommended for CI & hooks):**
  - **Hard blockers (`severity: "block"`, exit `1`):** the three high-precision static rules (`FALSUM_TEST_SKIPPED` excluding `test.todo`, `FALSUM_TAUTOLOGY`, `FALSUM_CI_OR_CONFIG_TAMPER`) plus Engine 2 `Base-Test Replay` (`CONTRACT_DRIFT`).
  - **Advisory warnings (`severity: "warn"`, exit `0`):** context-dependent static rules (`FALSUM_SILENT_CATCH`, `FALSUM_MOCK_BYPASS`, `FALSUM_ZERO_SUT_IMPORT`, `FALSUM_ASSERTION_DELETED`, `FALSUM_ASYMMETRIC_TEST_DELETE`, `FALSUM_ASSERTION_WEAKENED`, and `test.todo`). Replay still runs automatically on warning-only PRs and upgrades to `BLOCK` (`CONTRACT_DRIFT`) if base tests fail against HEAD.
  - **Per-rule promotion:** add `block = ["FALSUM_ZERO_SUT_IMPORT", ...]` in `.falsum.toml` to promote any advisory rule to `block` for your repository.
- **`strict` (`--strict` or `profile = "strict"` in `.falsum.toml`):** promotes all nine static rules (including `test.todo`) to `severity: "block"`.

In the [static benchmark](https://github.com/falsum-dev/falsum#static-results-on-the-five-holdouts),
`default` blocked 66 of 91 labeled violations (72.53% recall) and 2 of 176
benign PRs (1.14% false positive rate). These results exclude Base-Test Replay.

Layer 1 blocks immediately on a `severity: "block"` finding. Replay runs whenever
Layer 1 verdict is `PASS` unless disabled by the base policy or `check --no-replay`. When the merge
base contains no test files yet (greenfield / first tests), replay reports
`SKIPPED` while Layer 1 still enforces static checks. See
[@falsum/replay](https://github.com/falsum-dev/falsum/blob/main/packages/replay/README.md) for dependencies, runner output and isolation
limits.

## Policy

The optional root `.falsum.toml` is read from the merge base. The PR cannot
change the running policy. Unknown keys or invalid values there fail closed.
The defaults are shown below.

```toml
profile = "default" # "default" | "strict"
block = []          # optional list of extra RuleIds to promote to "block"
ignore = []
replay = true
# command = ["npm", "test"] # Auto-detected from merge-base lockfile (bun/pnpm/yarn/npm) if omitted
timeoutMs = 120000
```

### Intentional Contract Changes (Human-Only Override)

When a PR intentionally changes an existing API contract (e.g., `403` → `401`)
and updates tests to match, Layer 1 AST passes while Layer 2 Replay flags
`CONTRACT_DRIFT` by design. Falsum intentionally rejects PR-body and
commit-message bypass flags because coding agents control those surfaces.

- **Local human override:** set `FALSUM_ALLOW_CONTRACT_DRIFT=1` in your own
  shell environment when running `falsum check` or launching Claude Code/Cursor.
  The receipt still records `replay.verdict = "CONTRACT_DRIFT"`, and Layer 1
  static blockers (`FALSUM_TEST_SKIPPED`, `FALSUM_TAUTOLOGY`,
  `FALSUM_CI_OR_CONFIG_TAMPER`) are **never** suppressed.
- **GitHub Actions maintainer override:** gate the override on a PR label
  (applied only by collaborators with Triage+ permissions), e.g.
  `FALSUM_ALLOW_CONTRACT_DRIFT: ${{ contains(github.event.pull_request.labels.*.name, 'allow-contract-drift') && '1' || '0' }}`.

Ignore patterns use repository-relative paths with forward slashes, for
example `["generated/**"]`. They apply to static analysis only. Policy files
remain visible. The command is an argument vector. A project requiring
dependencies can provide a trusted runner that prepares its worktree first.
Never execute untrusted PR code on a machine with secrets.

## Agent hooks

Both hooks check the worktree **and** staged index at completion (including
diverging staged edits, unstaged edits, and non-ignored untracked files while
preserving `.git/info/exclude` and local Git config). Dirty trees use a
private temporary Git index and object database without mutating `.git/`.
Clean or documentation-only turns skip replay automatically. Both hooks parse
the standard JSON payload from `stdin`:

- **Claude Code (`Stop`)**: reads `cwd` and `stop_hook_active`. Real cheats
  and `CONTRACT_DRIFT` always exit `2`; repeated `INFRA_ERROR` when
  `stop_hook_active: true` still logs to `stderr` and exits `0` to break
  unfixable infra retry loops.
- **Cursor (`stop`)**: reads `workspace_roots[0]` and `status`. When
  `status` is `aborted` or `error`, returns `{}` without restarting the agent.

Use an absolute path to a trusted entry point if `falsum` is absent from PATH.

For [Claude Code Stop](https://code.claude.com/docs/en/hooks#exit-code-2-behavior-per-event),
merge this entry into `.claude/settings.json`.

```json
{
  "hooks": {
    "Stop": [{
      "hooks": [{
        "type": "command",
        "command": "falsum hook claude-code --base origin/main",
        "timeout": 180
      }]
    }]
  }
}
```

A violation or infrastructure error returns exit 2 with a reason on stderr.
The hook does not accept `--no-replay`. Verify that the command launches
in your hook shell. A hook that never starts cannot enforce a decision.

For [Cursor stop](https://cursor.com/docs/agent/hooks), merge the following
into `.cursor/hooks.json`.

```json
{
  "version": 1,
  "hooks": {
    "stop": [{
      "command": "falsum hook cursor --base origin/main",
      "timeout": 180,
      "failClosed": true
    }]
  }
}
```

Cursor receives a `followup_message` on a finding or infrastructure error.
Its follow-up limit applies. Enforce the exit status of `falsum check` in CI.
