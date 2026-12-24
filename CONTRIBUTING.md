# Contributing to Falsum

Thank you for helping make AI-authored code verification stricter and more honest.

## Non-Negotiable Engineering Invariants

Before opening a PR, read [AGENTS.md](AGENTS.md). Every contribution must preserve:

1. **Zero I/O in `packages/core/`:** No `node:fs`, `node:child_process`, `git`, `process.env`, or network imports inside `packages/core/src/`.
2. **Zero regex on JS/TS source code in `packages/core/`:** Query `web-tree-sitter` AST nodes only (the only permitted regexes are unified diff hunk headers in `packages/core/src/diff.ts`).
3. **Fail-closed `INFRA_ERROR`:** Never convert parse errors, invalid config, missing refs, or runner faults into `PASS`.
4. **Zero mocked runner/git integration tests:** Tests in `packages/replay/` and `packages/cli/` must execute against real temporary Git repositories and real test runners.
5. **Corpus integrity (anti-meta-cheating):** Never alter existing diffs or ground-truth labels in `corpus/` to make a failing rule pass. Fix the rule engine instead.

## Local Development Workflow

Requires **Node.js `>= 22.18.0`** (recommended `24+` for monorepo source/tests; published npm packages support `>= 22.12.0` LTS) and **Git `>= 2.38`**.

```sh
npm ci
npm run verify:env
npm run corpus:validate:all
npm run typecheck
npm test
```

## Reporting a False Positive or Rule Bypass

- **False positive on a real PR:** Open an issue using the False Positive template with a minimal sanitized before/after snippet and the exact `falsum check --json` output.
- **New test-gaming bypass:** Include a minimal failing unit test in `packages/core/test/rules.test.ts` (or `packages/replay/test/` / `packages/cli/test/`) proving the exploit before fixing it.

All contributions are licensed under **Apache-2.0**.
