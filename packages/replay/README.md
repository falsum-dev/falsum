# @falsum/replay

Replay runs the merge-base suite against production code from the requested
tip in a temporary detached Git worktree. It restores runner settings,
test assets, one-hop local test helpers, package scripts and embedded
runner configs (`jest`/`vitest`/`mocha`/`ava`/`tap`/`babel`/`nyc`/`c8`). Other package
metadata, including exports, stays at the tip. A project without base tests
returns SKIPPED. A runner reporting zero tests returns INFRA_ERROR.

Root and nested package node_modules directories are linked into the worktree
when dependency lockfiles are unchanged. The links are removed before Git
cleanup. A changed lockfile disables reuse and appends an explicit note if
replay exits with `INFRA_ERROR`. Replay never installs dependencies.

When `command` is omitted, Replay auto-detects the package manager strictly from
merge-base lockfiles (`bun.lock`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`)
and allowlisted `packageManager` metadata (`bun`/`pnpm`/`yarn`/`npm`). Pass a custom
argv array in `.falsum.toml` for monorepo filters or custom runners.
On Windows standard JS shims resolve to the entry script without invoking
a shell. TAP, Node spec, Jest, Vitest, Bun, and monorepo task-runner (`turbo`, `pnpm -r`)
reports are recognized, and structured failure details (`file`, `line`, `test`,
`expected`, `actual`) are attached to `CONTRACT_DRIFT` receipts. Vendored MIT-licensed
TypeScript and TSX Tree-sitter WASM grammars (`wasm/`) eliminate third-party multi-language
grammar bloat. Unknown reports, crashes, timeouts, and Git failures (with `fetch-depth: 0`
guidance on shallow clones) yield `INFRA_ERROR`. The default timeout is 120 seconds plus
a shutdown grace period of up to two seconds.

Run untrusted code in a disposable worker without secrets. Worktrees share
Git metadata, and writes through dependency links can modify the originals.
