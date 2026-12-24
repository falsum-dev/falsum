# Falsum (`⊥`)

Deterministic, zero-LLM test-integrity and anti-reward-hacking gate for AI-authored TypeScript and JavaScript pull requests.

- **Website & 308-PR Empirical Audit:** https://falsum.dev
- **Repository (Apache-2.0):** https://github.com/falsum-dev/falsum
- **Live Canary PRs:** https://github.com/falsum-dev/falsum-canary

## Quickstart (`Node.js >= 22.12`, `Git >= 2.38`)

```sh
# Check current branch (auto-resolves origin/HEAD -> origin/main -> main -> origin/master -> master)
npx falsum check

# Include uncommitted working-tree edits before committing
npx falsum check --dirty

# Emit GitHub Actions annotations + Job Summary or falsum.receipt.v1 JSON
npx falsum check --base origin/main --format github
npx falsum check --base origin/main --json

# Static AST & merge-base config gate only (zero PR code execution)
npx falsum check --no-replay

# Safely wire Claude Code, Cursor, and/or GitHub Actions
npx falsum init --all --dry-run
npx falsum init --all
```

## Coding-Agent Hooks

Run `npx falsum init --claude --cursor` (or install globally via `npm install -g falsum` for zero hook startup latency):

- **Claude Code Stop hook (`.claude/settings.json`):** `falsum hook claude-code` — [guide](https://falsum.dev/docs/claude-code-hook)
- **Cursor stop hook (`.cursor/hooks.json`):** `falsum hook cursor` — [guide](https://falsum.dev/docs/cursor-hook)

## GitHub Action

```yaml
- uses: falsum-dev/falsum@v0.1.2
```

## Exit Codes

- `0` — `PASS`: zero blocking findings and Base-Test Replay passed (advisory `[warn]` lines may print)
- `1` — `BLOCK`: blocking static finding (`FALSUM_TEST_SKIPPED`, `FALSUM_TAUTOLOGY`, `FALSUM_CI_OR_CONFIG_TAMPER`, or promoted rules) or Layer 2 `CONTRACT_DRIFT`
- `2` — `INFRA_ERROR`: fail-closed on invalid `.falsum.toml`, missing Git ref, TS/TSX syntax error, timeout, or runner fault

Licensed under **Apache-2.0**.
