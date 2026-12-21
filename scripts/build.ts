import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PACKAGES = ['packages/core', 'packages/replay', 'packages/cli'] as const;

// 1. Clean stale dist/ and incremental tsbuildinfo so deleted/renamed files never linger
for (const pkg of PACKAGES) {
  rmSync(join(ROOT, pkg, 'dist'), { recursive: true, force: true });
  rmSync(join(ROOT, pkg, 'tsconfig.build.tsbuildinfo'), { force: true });
}

// 2. Compile TypeScript project references via local tsc
const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin, '-b', '--force', 'tsconfig.build.json'], {
  cwd: ROOT,
  stdio: 'inherit',
  windowsHide: true,
});

// 3. Work around TypeScript rewriteRelativeImportExtensions leaving `.ts` in emitted `.d.ts` files
// (microsoft/TypeScript#61037). Rewrite relative `.ts` specifiers in `.d.ts` to `.js` so external
// TS consumers with skipLibCheck:false and without allowImportingTsExtensions compile cleanly.
function walkDts(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkDts(full));
    else if (entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const relTsPattern = /((?:from|import)\s*\(?\s*['"])(\.\.?\/[^'"]+)\.ts(['"]\s*\)?)/g;
let rewrittenFiles = 0;

for (const pkg of PACKAGES) {
  const distDir = join(ROOT, pkg, 'dist');
  for (const dts of walkDts(distDir)) {
    const original = readFileSync(dts, 'utf8');
    const updated = original.replace(relTsPattern, '$1$2.js$3');
    if (updated !== original) {
      writeFileSync(dts, updated, 'utf8');
      rewrittenFiles += 1;
    }
    if (/['"]\.\.?\/[^'"]+\.ts['"]/.test(updated)) {
      throw new Error(`Unrewritten relative .ts specifier remains in ${dts}`);
    }
  }
}

// 4. Verify LF shebangs on both CLI entrypoints
for (const binRel of ['packages/cli/dist/bin.js', 'packages/falsum/bin.js']) {
  const buf = readFileSync(join(ROOT, binRel));
  if (!buf.subarray(0, 20).toString('utf8').startsWith('#!/usr/bin/env node\n')) {
    throw new Error(`${binRel} missing LF #!/usr/bin/env node shebang`);
  }
  if (buf.includes(0x0d)) {
    throw new Error(`${binRel} contains CR (\\r) line endings`);
  }
}

console.log(`OK: Built packages/{core,replay,cli}/dist cleanly (${rewrittenFiles} .d.ts files normalized).`);
