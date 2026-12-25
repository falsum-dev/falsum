import { lstatSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, isAbsolute } from 'node:path';
import { classify, dependencies, isSource, moduleKey } from '@falsum/core';
import { blobs, candidateCallers, git, helperStems, paths } from './git.ts';
import { grammars } from './grammars.ts';

const lockfiles = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);
function testAsset(file: string): boolean {
  const name = basename(file).toLowerCase();
  return (
    classify(file) === 'test' ||
    name.endsWith('.snap') ||
    file
      .split('/')
      .some((p) =>
        ['__tests__', '__snapshots__', 'test', 'tests', '__mocks__', 'e2e'].includes(
          p.toLowerCase(),
        ),
      ) ||
    name === '.npmrc' ||
    name === 'jest.json' ||
    name === 'bunfig.toml' ||
    name.startsWith('.yarnrc') ||
    [
      'vitest.config.',
      'vitest.workspace.',
      'jest.config.',
      'playwright.config.',
      'vite.config.',
      '.mocharc',
      'babel.config.',
      '.babelrc',
      '.swcrc',
    ].some((prefix) => name.startsWith(prefix)) ||
    (name.startsWith('tsconfig') && name.endsWith('.json'))
  );
}

function helperPath(file: string) {
  return moduleKey(file)
    .toLowerCase()
    .split('/')
    .some((name) =>
      [
        'test-utils',
        'test-helpers',
        'testhelpers',
        'testutils',
        'fixtures',
        '__fixtures__',
        'test-support',
      ].includes(name),
    );
}

// A relative import alone cannot distinguish a helper from the implementation.
// Evaluate touched non-test candidates FIRST so unrelated untouched tests are never parsed
// on normal production PRs; only grep-matched callers are parsed when a touched helper exists.
// Also catches newly added files that shadow a merge-base index assertion helper (e.g. adding
// `support/verify.js` to shadow `support/verify/index.js`).
async function localHelpers(
  cwd: string,
  ancestor: string,
  tests: string[],
  touched: string[],
  base: Set<string>,
  isIgnored: (p: string) => boolean,
) {
  const candidates = touched.filter((path) => isSource(path) && !testAsset(path) && !isIgnored(path));
  if (!candidates.length) return [];

  // Map moduleKey -> base files so newly added files shadowing a base index module are checked too.
  const baseByKey = new Map<string, string[]>();
  for (const p of base) {
    if (!isSource(p) || isIgnored(p)) continue;
    const k = moduleKey(p);
    let list = baseByKey.get(k);
    if (!list) {
      list = [];
      baseByKey.set(k, list);
    }
    list.push(p);
  }

  const pathHelpers = new Set(candidates.filter((path) => helperPath(path)));
  const toScan = new Set<string>();
  const shadowToBase = new Map<string, string[]>();
  for (const p of candidates) {
    if (pathHelpers.has(p)) continue;
    if (base.has(p)) {
      toScan.add(p);
    } else {
      const shadowed = (baseByKey.get(moduleKey(p)) ?? []).filter((b) => !testAsset(b));
      if (shadowed.length) {
        shadowToBase.set(p, shadowed);
        for (const b of shadowed) {
          if (helperPath(b)) pathHelpers.add(p);
          else toScan.add(b);
        }
      }
    }
  }

  let languages: Awaited<ReturnType<typeof grammars>> | undefined;
  const loadLanguages = async () => (languages ??= await grammars());
  const scan = async (files: string[]) =>
    dependencies(await loadLanguages(), [], { old: blobs(cwd, ancestor, files), new: new Map() });
  const assertions = toScan.size ? (await scan([...toScan])).assertionModules : new Set<string>();
  const potential = candidates.filter((path) => {
    if (pathHelpers.has(path) || assertions.has(path)) return true;
    const shadowed = shadowToBase.get(path);
    return Boolean(shadowed?.some((b) => assertions.has(b)));
  });
  if (!potential.length) return [];
  const stemSources = new Set<string>(potential);
  for (const p of potential) {
    for (const b of shadowToBase.get(p) ?? []) stemSources.add(b);
  }
  const matchedTests = candidateCallers(cwd, ancestor, tests, helperStems(stemSources));
  if (!matchedTests.length) return [];
  const imports = (await scan(matchedTests)).old;
  return potential.filter((path) => imports.has(moduleKey(path)));
}

const PINNED_MANIFEST_KEYS = [
  'scripts',
  'jest',
  'vitest',
  'mocha',
  'ava',
  'tap',
  'babel',
  'nyc',
  'c8',
] as const;

function stripBom(raw: string): string {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
}

function patchScripts(
  dir: string,
  ancestor: string,
  tip: string,
  base: Set<string>,
  manifests: string[],
) {
  const previous = blobs(
    dir,
    ancestor,
    manifests.filter((p) => base.has(p)),
  );
  const current = blobs(dir, tip, manifests);
  for (const [file, text] of current) {
    const original = JSON.parse(stripBom(previous.get(file) ?? '{}')) as Record<string, unknown>;
    const manifest = JSON.parse(stripBom(text)) as Record<string, unknown>;
    let modified = false;
    for (const key of PINNED_MANIFEST_KEYS) {
      if (JSON.stringify(manifest[key]) === JSON.stringify(original[key])) continue;
      if (original[key] === undefined) delete manifest[key];
      else manifest[key] = original[key];
      modified = true;
    }
    if (!modified) continue;
    const path = join(dir, file);
    if (!lstatSync(path).isFile()) throw new Error('Expected regular package manifest: ' + file);
    unlinkSync(path);
    writeFileSync(path, JSON.stringify(manifest), { flag: 'wx' });
  }
}

function mount(dir: string, root: string, manifest: string, links: string[]) {
  const folder = dirname(manifest);
  const source = join(root, folder, 'node_modules');
  const dest = join(dir, folder, 'node_modules');
  if (!lstatSync(source, { throwIfNoEntry: false })) return;
  const delta = relative(root, realpathSync(join(root, folder)));
  if (isAbsolute(delta) || delta.split(/[\\/]/).includes('..'))
    throw new Error('Workspace escapes dependency root: ' + folder);
  if (!lstatSync(join(dir, folder), { throwIfNoEntry: false })?.isDirectory())
    throw new Error('Unsafe workspace path: ' + folder);
  if (lstatSync(dest, { throwIfNoEntry: false }))
    throw new Error('Unexpected tracked node_modules at ' + folder);
  symlinkSync(realpathSync(source), dest, process.platform === 'win32' ? 'junction' : 'dir');
  links.push(dest);
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isNodeModulesEntry(key: string): boolean {
  return key.startsWith('node_modules/') || key.includes('/node_modules/');
}

function nodeModulesPackageName(key: string): string {
  const marker = 'node_modules/';
  const idx = key.lastIndexOf(marker);
  return idx >= 0 ? key.slice(idx + marker.length) : '';
}

function normalizeWorkspaceMeta(
  entry: Record<string, unknown>,
  internalLinkNames: ReadonlySet<string>,
  removedExternalNames?: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(entry).sort(codeUnitCompare)) {
    if (key === 'version' || key === 'engines') continue;
    const val = entry[key];
    if (
      (key === 'dependencies' ||
        key === 'devDependencies' ||
        key === 'optionalDependencies' ||
        key === 'peerDependencies') &&
      isPlainRecord(val)
    ) {
      const deps: Record<string, unknown> = {};
      for (const depName of Object.keys(val).sort(codeUnitCompare)) {
        if (removedExternalNames?.has(depName)) continue;
        // Internal workspace link pins (e.g. `"@falsum/core": "0.1.3"`) may bump alongside version;
        // every remaining external dependency name and range must remain byte-for-byte identical.
        deps[depName] = internalLinkNames.has(depName) ? '<workspace-link>' : val[depName];
      }
      if (Object.keys(deps).length > 0) out[key] = deps;
    } else {
      out[key] = val;
    }
  }
  return out;
}

// Allow reusing HEAD node_modules ONLY when package-lock.json is a strictly trusted subset
// of merge-base: zero added external packages, zero modified external package entries, zero
// version fallback to another hoisted copy of a removed package, and workspace metadata differs
// only in version/engines, internal workspace-link pins, or removal of completely deleted packages.
function isTrustedNpmLockfileSubset(
  dir: string,
  ancestor: string,
  tip: string,
  lockfilePath: string,
): boolean {
  if (basename(lockfilePath).toLowerCase() !== 'package-lock.json') return false;
  try {
    const oldRaw = blobs(dir, ancestor, [lockfilePath]).get(lockfilePath);
    const newRaw = blobs(dir, tip, [lockfilePath]).get(lockfilePath);
    if (!oldRaw || !newRaw) return false;
    const oldDoc = JSON.parse(stripBom(oldRaw)) as Record<string, unknown>;
    const newDoc = JSON.parse(stripBom(newRaw)) as Record<string, unknown>;
    if (!isPlainRecord(oldDoc) || !isPlainRecord(newDoc)) return false;

    // 1. All top-level keys except `version` and `packages` (including lockfileVersion and
    //    lockfileVersion 2 `dependencies`) must match verbatim.
    const oldTopKeys = Object.keys(oldDoc)
      .filter((k) => k !== 'version' && k !== 'packages')
      .sort(codeUnitCompare);
    const newTopKeys = Object.keys(newDoc)
      .filter((k) => k !== 'version' && k !== 'packages')
      .sort(codeUnitCompare);
    if (oldTopKeys.length !== newTopKeys.length) return false;
    for (let i = 0; i < oldTopKeys.length; i += 1) {
      const k = oldTopKeys[i]!;
      if (k !== newTopKeys[i] || JSON.stringify(oldDoc[k]) !== JSON.stringify(newDoc[k])) {
        return false;
      }
    }

    if (!isPlainRecord(oldDoc.packages) || !isPlainRecord(newDoc.packages)) return false;
    const oldPkgs = oldDoc.packages;
    const newPkgs = newDoc.packages;

    const oldKeys = Object.keys(oldPkgs).sort(codeUnitCompare);
    const newKeys = Object.keys(newPkgs).sort(codeUnitCompare);
    const oldKeySet = new Set(oldKeys);
    const newKeySet = new Set(newKeys);

    // 2. No added packages or workspaces: newKeys must be a subset of oldKeys.
    for (const k of newKeys) {
      if (!oldKeySet.has(k)) return false;
    }

    // 3. Removed keys may only be non-link external node_modules packages.
    const removedPkgNames = new Set<string>();
    for (const k of oldKeys) {
      if (newKeySet.has(k)) continue;
      if (!isNodeModulesEntry(k)) return false;
      const ov = oldPkgs[k];
      if (!isPlainRecord(ov) || ov.link === true) return false;
      const pkgName = nodeModulesPackageName(k);
      if (!pkgName) return false;
      removedPkgNames.add(pkgName);
    }

    // 4. Every remaining node_modules entry must be byte-for-byte identical and must not share
    //    a package name with a removed nested copy (prevents fallback to a different hoisted version).
    const internalLinks = new Set<string>();
    let externalCount = 0;
    for (const k of newKeys) {
      const ov = oldPkgs[k];
      const nv = newPkgs[k];
      if (!isPlainRecord(ov) || !isPlainRecord(nv)) return false;
      if (isNodeModulesEntry(k)) {
        if (JSON.stringify(ov) !== JSON.stringify(nv)) return false;
        const pkgName = nodeModulesPackageName(k);
        if (removedPkgNames.has(pkgName)) return false;
        if (ov.link === true && k.startsWith('node_modules/')) {
          internalLinks.add(k.slice('node_modules/'.length));
        } else {
          externalCount += 1;
        }
      }
    }
    if (externalCount === 0) return false;

    // 5. Every workspace entry (`""`, `"packages/*"`, ...) may differ ONLY in `version`,
    //    `engines`, internal workspace-link pins, or deletion of completely removed packages.
    for (const k of newKeys) {
      if (isNodeModulesEntry(k)) continue;
      const oldNorm = normalizeWorkspaceMeta(
        oldPkgs[k] as Record<string, unknown>,
        internalLinks,
        removedPkgNames,
      );
      const newNorm = normalizeWorkspaceMeta(newPkgs[k] as Record<string, unknown>, internalLinks);
      if (JSON.stringify(oldNorm) !== JSON.stringify(newNorm)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface RestoreInfo {
  lockfileChanged?: string;
  mountedCount: number;
}

export async function restore(
  dir: string,
  ancestor: string,
  tip: string,
  basePaths: string[],
  tests: string[],
  dependencyRoot: string,
  links: string[],
  isIgnored: (p: string) => boolean = () => false,
): Promise<RestoreInfo> {
  const base = new Set(basePaths);
  const head = paths(dir, tip);
  const touched = git(dir, ['diff', '--no-renames', '--name-only', '-z', ancestor, tip, '--'])
    .split('\0')
    .filter(Boolean);
  const restore = new Set(
    touched.filter(
      (f) => testAsset(f) || (basename(f).toLowerCase() === 'package.json' && !head.includes(f)),
    ),
  );
  for (const helper of await localHelpers(dir, ancestor, tests, touched, base, isIgnored)) restore.add(helper);
  if (restore.size)
    git(
      dir,
      [
        'restore',
        '--source=' + ancestor,
        '--staged',
        '--worktree',
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      [...restore].join('\0') + '\0',
    );
  const manifests = head.filter(
    (p) => basename(p).toLowerCase() === 'package.json' && !restore.has(p),
  );
  const restoredManifests = [...restore].filter(
    (p) => basename(p).toLowerCase() === 'package.json' && base.has(p),
  );
  const changed = new Set(touched);
  patchScripts(
    dir,
    ancestor,
    tip,
    base,
    manifests.filter((p) => changed.has(p)),
  );
  const changedLockfile = touched.find(
    (p) =>
      lockfiles.has(basename(p).toLowerCase()) &&
      !isTrustedNpmLockfileSubset(dir, ancestor, tip, p),
  );
  if (changedLockfile) return { lockfileChanged: changedLockfile, mountedCount: 0 };
  const root = realpathSync(dependencyRoot);
  const beforeLinks = links.length;
  for (const path of new Set(['package.json', ...manifests, ...restoredManifests]))
    mount(dir, root, path, links);
  return { mountedCount: links.length - beforeLinks };
}
