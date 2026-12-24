import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, revisions } from '@falsum/replay';

export interface Revision {
  cwd: string;
  dependencyRoot?: string;
  ancestor: string;
  tip: string;
}

const LOCAL_CONFIG_KEYS = [
  'core.autocrlf',
  'core.eol',
  'core.safecrlf',
  'core.longpaths',
  'core.excludesfile',
  'core.precomposeunicode',
  'core.symlinks',
  'core.filemode',
  'core.ignorecase',
  'core.trustctime',
  'core.checkstat',
] as const;

function copyLocalConfig(cwd: string, tempGitDir: string) {
  for (const key of LOCAL_CONFIG_KEYS) {
    let value: string;
    try {
      value = git(cwd, ['config', '--local', '--get', key]).trimEnd();
    } catch {
      continue;
    }
    if (value) git(tempGitDir, ['config', '--', key, value]);
  }
}

function commitSnapshot(tempGitDir: string, tree: string, parent: string, label: string): string {
  return git(tempGitDir, [
    '-c',
    'user.name=Falsum',
    '-c',
    'user.email=hook@example.invalid',
    'commit-tree',
    tree,
    '-p',
    parent,
    '-m',
    label,
  ]).trim();
}

export interface RevisionMeta {
  cwd: string;
  base: string;
  dirtyTree: boolean;
}

function hasCommit(cwd: string, ref: string): boolean {
  try {
    git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}']);
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultBase(cwd: string): string {
  try {
    const sym = git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).trim();
    if (sym && hasCommit(cwd, sym)) return sym;
  } catch {
    // origin/HEAD not configured; fall through to standard branch refs
  }
  for (const candidate of ['origin/main', 'main', 'origin/master', 'master']) {
    if (hasCommit(cwd, candidate)) return candidate;
  }
  throw new Error(
    'Could not determine default base branch (tried origin/HEAD, origin/main, main, origin/master, master). Pass --base <ref>.',
  );
}

export function hasDirtyWorkingTree(cwd: string): boolean {
  return Boolean(
    git(cwd, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=normal']),
  );
}

export async function withRevisions<T>(
  base: string | undefined,
  includeDirty: boolean,
  startCwd: string,
  run: (revisions: Revision[], meta: RevisionMeta) => Promise<T>,
): Promise<T> {
  const cwd = git(startCwd, ['rev-parse', '--show-toplevel']).trimEnd();
  const resolvedBase = base ?? resolveDefaultBase(cwd);
  const refs = revisions(cwd, resolvedBase);
  const dirtyTree = hasDirtyWorkingTree(cwd);
  const meta: RevisionMeta = { cwd, base: resolvedBase, dirtyTree };
  if (!includeDirty || !dirtyTree) {
    return run([{ cwd, dependencyRoot: cwd, ...refs }], meta);
  }
  if (git(cwd, ['ls-files', '-u', '-z'])) throw new Error('Unresolved index conflicts');

  // Build hook snapshots strictly inside a temporary bare Git database.
  // Alternates + copied index/exclude/config give read-only access to the real repo
  // with warm stat caching and zero writes to the user's .git directory.
  const temp = mkdtempSync(join(tmpdir(), 'falsum-hook-'));
  try {
    const objects = resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'objects']).trimEnd());
    const format = git(cwd, ['rev-parse', '--show-object-format']).trim();
    git(temp, ['init', '--bare', '--object-format=' + format]);
    writeFileSync(
      join(temp, 'objects', 'info', 'alternates'),
      objects.replaceAll('\\', '/') + '\n',
    );
    copyLocalConfig(cwd, temp);

    const excludePath = resolve(
      cwd,
      git(cwd, ['rev-parse', '--git-path', 'info/exclude']).trimEnd(),
    );
    if (existsSync(excludePath)) {
      mkdirSync(join(temp, 'info'), { recursive: true });
      copyFileSync(excludePath, join(temp, 'info', 'exclude'));
    }

    const headTree = git(cwd, ['rev-parse', refs.tip + '^{tree}']).trim();
    const realIndex = resolve(cwd, git(cwd, ['rev-parse', '--git-path', 'index']).trimEnd());
    const local = ['-c', 'core.fsmonitor=false', '--git-dir=' + temp, '--work-tree=' + cwd];

    let stagedTree = headTree;
    const tempIndex = join(temp, 'index');
    if (existsSync(realIndex)) {
      const realIndexStat = statSync(realIndex);
      copyFileSync(realIndex, tempIndex);
      stagedTree = git(temp, ['-c', 'core.fsmonitor=false', 'write-tree']).trim();
      // On Linux/macOS, copyFileSync + write-tree advance temp/index mtime to NOW, which defeats
      // Git's racy-git check for same-size edits made within the same filesystem timestamp tick.
      // Backdate temp/index by 2s relative to realIndex so Git re-hashes every potentially racy entry.
      const safeMtime = new Date(
        Math.max(0, Math.floor(realIndexStat.mtimeMs / 1000) - 2) * 1000,
      );
      utimesSync(tempIndex, realIndexStat.atime, safeMtime);
    } else {
      git(cwd, [...local, 'read-tree', refs.tip]);
    }

    git(cwd, [...local, 'add', '-A', '--', '.']);
    let workTree = git(temp, ['-c', 'core.fsmonitor=false', 'write-tree']).trim();
    // Safety net: real `git status` already reported dirty state; if cached stat metadata still
    // produced an unchanged tree, rebuild the temporary index from refs.tip without stat cache.
    if (workTree === headTree && stagedTree === headTree) {
      rmSync(tempIndex, { force: true });
      git(cwd, [...local, 'read-tree', refs.tip]);
      git(cwd, [...local, 'add', '-A', '--', '.']);
      workTree = git(temp, ['-c', 'core.fsmonitor=false', 'write-tree']).trim();
    }

    const snapshots: Revision[] = [];
    const seenTrees = new Set<string>();

    const addSnapshot = (tree: string, label: string) => {
      if (seenTrees.has(tree)) return;
      seenTrees.add(tree);
      const tip = tree === headTree ? refs.tip : commitSnapshot(temp, tree, refs.tip, label);
      snapshots.push({ cwd: temp, dependencyRoot: cwd, ancestor: refs.ancestor, tip });
    };

    // Always inspect the current working tree, AND inspect staged index if it diverges
    // from the working tree (prevents hiding cheats in git staging behind a clean worktree).
    addSnapshot(workTree, 'Hook working-tree snapshot');
    if (stagedTree !== workTree && stagedTree !== headTree) {
      addSnapshot(stagedTree, 'Hook staged-index snapshot');
    }

    return await run(snapshots, meta);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
}

export async function withRevision<T>(
  base: string | undefined,
  includeDirty: boolean,
  run: (revision: Revision) => Promise<T>,
  startCwd = process.cwd(),
): Promise<T> {
  return withRevisions(base, includeDirty, startCwd, (list) => run(list[0]!));
}
