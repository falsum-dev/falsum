# @falsum/core

The adapter initializes web-tree-sitter and supplies TypeScript and TSX languages.
Use `analyze(languages, patch, {old, new})` with two maps of Git paths to full
UTF-8 decoded blobs. Include changed source and configuration files and any
unchanged local assertion helpers. A missing blob, mismatched hunk, bad syntax
or parser failure produces an `INFRA_ERROR` receipt.

`falsum.receipt.v1` has a verdict, findings and errors. A finding identifies
the rule, path, old or new side, one-based line and reason. Web grammar indices
are UTF-16. Only byte offsets from native sources require Utf8ToUtf16IndexTable.

## Offline evaluation

From the repository root, `npm run test:corpus` runs `strict` on the 41 development PRs.
Use `npm run test:corpus -- --verbose` for individual findings. `npm run benchmark:all`
adds both profiles on five holdouts (267 PRs) and reports their aggregate results.
The [benchmark guide](https://github.com/falsum-dev/falsum#run-the-static-benchmark)
explains the thresholds and the expected exit code `1` with the v0.1.3 engine.

The harness evaluates archived diffs without running Base-Test Replay. A single
blocking finding counts as a block for that PR. Exact rule matches are scored
separately. The `default` gate measures recall on Tier-1 violations and tracks
Tier-2-only cases separately. The `strict` gate scores all labeled violations.

The archive omits unchanged code and some hunks end mid-line. For incomplete
inputs the harness probes for missing context, tries closed syntax windows and
reports unframed changed rows. Only closed windows get a fresh strict parse
and reach the nine rules. No fragment can authorize a PASS. The offline mock
heuristic can infer an integration target from the imported path when the
production diff is absent. Full analysis requires a changed production module.
Unresolved imports, dynamic tables, hidden branches and generated test cases
limit static coverage. Literal value updates require base-test replay.
