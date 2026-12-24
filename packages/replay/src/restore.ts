import { lstatSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, isAbsolute } from 'node:path';
import { classify, dependencies, isSource, moduleKey } from '@falsum/core';
import { blobs, git, paths } from './git.ts';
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
// Use the base tree for both import resolution and the assertion evidence.
async function localHelpers(
  cwd: string,
  ancestor: string,
  tests: string[],
  touched: string[],
  base: Set<string>,
) {
  const candidates = touched.filter((path) => isSource(path) && !testAsset(path));
  if (!candidates.length) return [];
  const languages = await grammars();
  const scan = (files: string[]) =>
    dependencies(languages, [], { old: blobs(cwd, ancestor, files), new: new Map() });
  const imports = scan(tests).old;
  const local = candidates.filter((path) => imports.has(moduleKey(path)));
  const assertions = scan(local.filter((path) => base.has(path))).assertionModules;
  return local.filter((path) => assertions.has(path) || helperPath(path));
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
    const original = JSON.parse(previous.get(file) ?? '{}') as Record<string, unknown>;
    const manifest = JSON.parse(text) as Record<string, unknown>;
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

function isPureNpmWorkspaceVersionBump(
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
    const oldDoc = JSON.parse(oldRaw) as Record<string, unknown>;
    const newDoc = JSON.parse(newRaw) as Record<string, unknown>;
    if (
      oldDoc.lockfileVersion !== newDoc.lockfileVersion ||
      !oldDoc.packages ||
      !newDoc.packages ||
      typeof oldDoc.packages !== 'object' ||
      typeof newDoc.packages !== 'object' ||
      Array.isArray(oldDoc.packages) ||
      Array.isArray(newDoc.packages)
    ) {
      return false;
    }
    const extractExternal = (pkgs: Record<string, unknown>) => {
      const entries: Array<[string, string]> = [];
      for (const [k, v] of Object.entries(pkgs)) {
        if (!k.startsWith('node_modules/') && !k.includes('/node_modules/')) continue;
        if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
        entries.push([k, JSON.stringify(v)]);
      }
      entries.sort((a, b) => a[0].localeCompare(b[0]));
      return entries;
    };
    const oldExt = extractExternal(oldDoc.packages as Record<string, unknown>);
    const newExt = extractExternal(newDoc.packages as Record<string, unknown>);
    if (!oldExt || !newExt || oldExt.length === 0 || oldExt.length !== newExt.length) return false;
    for (let i = 0; i < oldExt.length; i += 1) {
      if (oldExt[i]![0] !== newExt[i]![0] || oldExt[i]![1] !== newExt[i]![1]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface RestoreInfo {
  lockfileChanged?: string;
}

export async function restore(
  dir: string,
  ancestor: string,
  tip: string,
  basePaths: string[],
  tests: string[],
  dependencyRoot: string,
  links: string[],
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
  for (const helper of await localHelpers(dir, ancestor, tests, touched, base)) restore.add(helper);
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
      !isPureNpmWorkspaceVersionBump(dir, ancestor, tip, p),
  );
  if (changedLockfile) return { lockfileChanged: changedLockfile };
  const root = realpathSync(dependencyRoot);
  for (const path of new Set(['package.json', ...manifests, ...restoredManifests]))
    mount(dir, root, path, links);
  return {};
}
