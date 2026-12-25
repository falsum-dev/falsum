import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { classify, type ReplayFailure } from '@falsum/core';
import { blobs, candidateCallers, git, helperStems, paths, revisions } from './git.ts';
import { restore } from './restore.ts';
import { infra, run, type Result } from './runner.ts';

export { blobs, candidateCallers, git, helperStems, paths, revisions };
export { grammars } from './grammars.ts';
export type { ReplayFailure, Result };

export interface ReplayOptions {
  cwd: string;
  base: string;
  head?: string;
  dependencyRoot?: string;
  command?: readonly string[];
  timeoutMs?: number;
  ignore?: readonly string[];
}

function canonical(path: string) {
  const full = lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : resolve(path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function registered(cwd: string, dir: string) {
  return git(cwd, ['worktree', 'list', '--porcelain', '-z'])
    .split('\0')
    .some((entry) => entry.startsWith('worktree ') && canonical(entry.slice(9)) === canonical(dir));
}

async function unlinkWithRetry(link: string) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await unlink(link);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (code === 'ENOENT') return;
      if (attempt === 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw error;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function cleanup(cwd: string, temp: string, links: string[], attached: boolean) {
  const dir = join(temp, 'tree');
  // Never ask Git or recursive deletion to walk a borrowed dependency tree.
  for (const link of links.reverse()) {
    const stat = lstatSync(link, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) await unlinkWithRetry(link);
  }
  const remove = { recursive: true, force: true, maxRetries: 6, retryDelay: 150 };
  try {
    if (attached || registered(cwd, dir)) {
      try {
        git(cwd, ['worktree', 'remove', '--force', dir]);
      } catch {
        rmSync(dir, remove);
        try {
          git(cwd, ['worktree', 'remove', '--force', '--force', dir]);
        } catch {
          // Git prune has repository-wide scope. Never prune another stale worktree.
          if (!registered(cwd, dir)) return;
          const pending = git(cwd, ['worktree', 'prune', '--expire=now', '--dry-run', '--verbose'])
            .trim()
            .split('\n')
            .filter(Boolean);
          const dirToken = dir.replaceAll('\\', '/').toLowerCase();
          if (pending.length !== 1 || !pending[0]!.replaceAll('\\', '/').toLowerCase().includes(dirToken))
            throw new Error('Cannot safely prune temporary worktree ' + dir);
          git(cwd, ['worktree', 'prune', '--expire=now']);
          if (registered(cwd, dir)) throw new Error('Cannot unregister temporary worktree ' + dir);
        }
      }
    }
  } finally {
    rmSync(temp, remove);
  }
}

type AllowedPm = 'bun' | 'pnpm' | 'yarn' | 'npm';

interface RootManifest {
  packageManager?: string;
  devEngines?: {
    packageManager?: { name?: unknown; version?: unknown } | Array<{ name?: unknown; version?: unknown }>;
  };
  scripts?: Record<string, unknown>;
}

function readAncestorManifest(cwd: string, ancestor: string, basePaths: string[]): RootManifest | null {
  if (!basePaths.includes('package.json')) return null;
  try {
    const raw = blobs(cwd, ancestor, ['package.json']).get('package.json');
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as RootManifest;
  } catch {
    return null;
  }
}

function detectMergeBasePm(
  basePaths: string[],
  manifest: RootManifest | null,
): { pm: AllowedPm; source: string } {
  const baseSet = new Set(basePaths);
  if (baseSet.has('bun.lock') || baseSet.has('bun.lockb')) return { pm: 'bun', source: 'bun.lock' };
  if (baseSet.has('pnpm-lock.yaml')) return { pm: 'pnpm', source: 'pnpm-lock.yaml' };
  if (baseSet.has('yarn.lock')) return { pm: 'yarn', source: 'yarn.lock' };
  if (baseSet.has('package-lock.json') || baseSet.has('npm-shrinkwrap.json')) {
    return { pm: 'npm', source: 'package-lock.json' };
  }
  const pmField = typeof manifest?.packageManager === 'string' ? manifest.packageManager.trim() : '';
  const pmLower = pmField.toLowerCase();
  for (const allowed of ['bun', 'pnpm', 'yarn', 'npm'] as const) {
    if (pmLower.startsWith(allowed + '@')) return { pm: allowed, source: `packageManager "${pmField}"` };
  }
  const devPm = manifest?.devEngines?.packageManager;
  const devEntries = Array.isArray(devPm) ? devPm : devPm ? [devPm] : [];
  for (const entry of devEntries) {
    const nm = typeof entry?.name === 'string' ? entry.name.trim().toLowerCase() : '';
    if (nm === 'bun' || nm === 'pnpm' || nm === 'yarn' || nm === 'npm') {
      return { pm: nm, source: `devEngines.packageManager "${nm}"` };
    }
  }
  return { pm: 'npm', source: 'default' };
}

function missingTestScriptHint(
  pm: AllowedPm,
  manifest: RootManifest | null,
  basePaths: string[],
): string {
  const scripts = manifest?.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  const testScripts = Object.keys(scripts)
    .filter((k) => k.startsWith('test:') && typeof scripts[k] === 'string' && scripts[k].trim())
    .sort()
    .slice(0, 4);
  if (testScripts.length) {
    const example =
      pm === 'yarn'
        ? ['yarn', testScripts[0]!]
        : [pm, 'run', testScripts[0]!];
    return `Set command = ${JSON.stringify(example)} in .falsum.toml (found root scripts: ${testScripts.join(', ')}).`;
  }
  const hasWorkspaceManifests = basePaths.some((p) => p !== 'package.json' && p.endsWith('/package.json'));
  if (hasWorkspaceManifests && pm === 'pnpm') {
    return 'Monorepo root has no "test" script. Set command = ["pnpm", "-r", "test"] (or a workspace filter) in .falsum.toml.';
  }
  return 'Add a "test" script in package.json or set command = [...] in .falsum.toml.';
}

function usesDefaultTestScript(cmd: readonly string[]): AllowedPm | null {
  const exe = (cmd[0] ?? '').toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
  if ((exe === 'npm' || exe === 'pnpm' || exe === 'yarn') && cmd[1] === 'test' && cmd.length === 2) {
    return exe;
  }
  if (exe === 'bun' && cmd[1] === 'run' && cmd[2] === 'test' && cmd.length === 3) {
    return 'bun';
  }
  return null;
}

export async function replay(options: ReplayOptions): Promise<Result> {
  const { base, head, timeoutMs = 120000, ignore = [] } = options;
  const links: string[] = [];
  try {
    const cwd = realpathSync(options.cwd);
    const { ancestor, tip } = revisions(cwd, base, head);
    const basePaths = paths(cwd, ancestor);
    const isIgnored = (p: string) =>
      p !== '.falsum.toml' && ignore.some((glob) => posix.matchesGlob(p, glob));
    const tests = basePaths.filter((p) => classify(p) === 'test' && !isIgnored(p));
    if (!tests.length) return { verdict: 'SKIPPED', reason: 'No tests at merge base' };

    const manifest = readAncestorManifest(cwd, ancestor, basePaths);
    const detected = detectMergeBasePm(basePaths, manifest);
    const hasRootTestScript =
      typeof manifest?.scripts?.test === 'string' && manifest.scripts.test.trim().length > 0;
    const command: readonly string[] = options.command?.length
      ? options.command
      : detected.pm === 'bun'
        ? hasRootTestScript
          ? ['bun', 'run', 'test']
          : ['bun', 'test']
        : [detected.pm, 'test'];

    const scriptPm = usesDefaultTestScript(command);
    if (scriptPm && !hasRootTestScript) {
      return infra(`Missing ${scriptPm} test script at merge base`, {
        command: [...command],
        hint: missingTestScriptHint(scriptPm, manifest, basePaths),
      });
    }

    const temp = mkdtempSync(join(realpathSync(tmpdir()), 'falsum-replay-'));
    const dir = join(temp, 'tree');
    let attached = false;
    let outcome: Result | undefined;
    try {
      git(cwd, ['worktree', 'add', '--detach', dir, tip]);
      attached = true;
      const restoreInfo = await restore(
        dir,
        ancestor,
        tip,
        basePaths,
        tests,
        options.dependencyRoot ?? cwd,
        links,
        isIgnored,
      );
      outcome = await run(dir, command, timeoutMs);
      if (outcome.verdict === 'INFRA_ERROR') {
        if (restoreInfo.lockfileChanged) {
          const lockNote = `lockfile "${restoreInfo.lockfileChanged}" changed in PR, so workspace node_modules were not linked into the isolated replay worktree`;
          outcome = {
            ...outcome,
            reason: `${outcome.reason} (note: ${lockNote})`,
            hint:
              outcome.hint ??
              `Lockfile "${restoreInfo.lockfileChanged}" added or updated dependencies in this PR, so HEAD node_modules were not mounted for isolation. Use --no-replay for pure dependency-bump PRs or configure a custom replay command that installs merge-base dependencies.`,
          };
        } else if (!options.command?.length && /\bENOENT\b/.test(outcome.reason)) {
          outcome = {
            ...outcome,
            hint: `Detected "${detected.pm}" from merge-base ${detected.source}, but "${detected.pm}" is not installed on PATH. Install ${detected.pm} or set command = [...] in .falsum.toml.`,
          };
        } else if (
          !outcome.hint &&
          process.platform === 'win32' &&
          scriptPm &&
          typeof manifest?.scripts?.test === 'string' &&
          /^(?:\.\/|sh\s+|bash\s+)/.test(manifest.scripts.test.trim())
        ) {
          outcome = {
            ...outcome,
            hint: `Root test script "${manifest.scripts.test.trim()}" requires a POSIX shell on Windows. Run in Linux/WSL/CI or point command in .falsum.toml to the underlying JS test runner.`,
          };
        } else if (!outcome.hint && restoreInfo.mountedCount === 0) {
          outcome = {
            ...outcome,
            hint: 'No node_modules directory was found to link into the replay worktree. Run your package manager install before running falsum check.',
          };
        }
      }
    } finally {
      try {
        await cleanup(cwd, temp, links, attached);
      } catch (cleanupErr) {
        // Never allow a worktree cleanup fault to downgrade CONTRACT_DRIFT to INFRA_ERROR.
        if (outcome?.verdict !== 'CONTRACT_DRIFT') throw cleanupErr;
      }
    }
    return outcome;
  } catch (error) {
    return infra(error);
  }
}
