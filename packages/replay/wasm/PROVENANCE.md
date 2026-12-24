# Vendored TypeScript & TSX Tree-sitter WASM Grammars

- **Source package:** `tree-sitter-typescript-next@0.25.5` (npm registry)
- **Upstream repository:** https://github.com/inth3shadows/tree-sitter-typescript (tsc-differential-checked fork of `tree-sitter/tree-sitter-typescript`)
- **License:** MIT (see `LICENSE` in this directory)
- **Tree-sitter ABI:** 15 (compiled with `tree-sitter-cli@0.25.10`, compatible with `web-tree-sitter@~0.25.10`)
- **Why vendored:** Upstream `tree-sitter-typescript@0.23.2` (bundled by `@vscode/tree-sitter-wasm@0.3.1`) stalled in Jan 2025 and rejects valid TypeScript 4.7–5.x syntax (`export type * from`, `<out T, in U>` / `<const in out T>` variance & `const` type parameters, `vi.importActual<typeof import(...)>()`, nested generic function types `<<T>() => ...>`, multi-line interface call-signature intersections). Vendoring only the 2 `.wasm` files also removes 11 unused languages and native `.node` prebuilds from install payloads.

## SHA-256 Checksums

- `tree-sitter-typescript.wasm`: `2FA2B5FCE5C639C963F7D69DAD8F1C87BF18A070D1BD8C2D726E98B7B6684452`
- `tree-sitter-tsx.wasm`: `74522A0BB6909AB67716B4A536CDD624865C78FEC196ACD30D87564947F6098E`
