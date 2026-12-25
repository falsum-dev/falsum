import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { isSource, moduleKey } from '@falsum/core';

const GIT_ENV_OVERRIDES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
] as const;

export function cleanGitEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const key of GIT_ENV_OVERRIDES) Reflect.deleteProperty(env, key);
  return env;
}

export function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', ['--no-pager', '--literal-pathspecs', ...args], {
    cwd,
    env: cleanGitEnv(),
    input,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function isShallowRepository(cwd: string): boolean {
  try {
    return git(cwd, ['rev-parse', '--is-shallow-repository']).trim() === 'true';
  } catch {
    return false;
  }
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string' && err.stderr.trim()) {
    return err.stderr.trim();
  }
  return err instanceof Error ? err.message : String(err);
}

export function revisions(cwd: string, base: string, head = 'HEAD') {
  function commit(ref: string) {
    return git(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  }
  const tip = commit(head);
  let baseCommit: string;
  try {
    baseCommit = commit(base);
  } catch (err) {
    if (isShallowRepository(cwd)) {
      throw new Error(
        `${errorText(err)} (shallow clone detected — in GitHub Actions, set "fetch-depth: 0" on actions/checkout so base ref "${base}" and merge-base history are available)`,
      );
    }
    throw err;
  }
  let ancestor: string;
  try {
    ancestor = git(cwd, ['merge-base', baseCommit, tip]).trim();
  } catch (err) {
    if (isShallowRepository(cwd)) {
      throw new Error(
        `${errorText(err)} (shallow clone detected — set "fetch-depth: 0" on actions/checkout so merge-base history between "${base}" and "${head}" is available)`,
      );
    }
    throw err;
  }
  if (!ancestor) {
    const hint = isShallowRepository(cwd)
      ? ` (shallow clone detected — set "fetch-depth: 0" on actions/checkout)`
      : '';
    throw new Error('No merge base' + hint);
  }
  return { ancestor, tip };
}

export function paths(cwd: string, ref: string) {
  return git(cwd, ['ls-tree', '-rz', '--name-only', '--end-of-options', ref])
    .split('\0')
    .filter(Boolean);
}

// Read NUL-delimited batches. Git sizes are bytes, so decode only after
// slicing the Buffer. Source offsets in the parser stay in UTF-16.
export function blobs(cwd: string, ref: string, files: string[]) {
  const result = new Map<string, string>();
  if (!files.length) return result;
  const data = execFileSync('git', ['cat-file', '--batch', '-Z'], {
    cwd,
    env: cleanGitEnv(),
    windowsHide: true,
    stdio: 'pipe',
    timeout: 30000,
    maxBuffer: 128 * 1024 * 1024,
    input: files.map((p) => ref + ':' + p + '\0').join(''),
  });
  let offset = 0;
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  for (const path of files) {
    const headerEnd = data.indexOf(0, offset);
    const [, type, length] = data.toString('utf8', offset, headerEnd).split(' ');
    const start = headerEnd + 1,
      end = start + Number(length);
    if (headerEnd < 0 || type !== 'blob' || !Number.isSafeInteger(end) || data[end] !== 0)
      throw new Error('Missing or invalid blob: ' + path);
    result.set(path, decoder.decode(data.subarray(start, end)));
    offset = end + 1;
  }
  return result;
}

export function helperStems(modulePaths: Iterable<string>): string[] {
  const stems = new Set<string>();
  for (const p of modulePaths) {
    if (!isSource(p)) continue;
    const stem = basename(moduleKey(p));
    if (stem) stems.add(stem);
    if (/^index\.[^.]+$/i.test(basename(p))) {
      for (const token of [
        "'.'",
        '"."',
        "'..'",
        '".."',
        "'./'",
        '"./"',
        "'../",
        '"../',
        "..'",
        '.."',
      ]) {
        stems.add(token);
      }
    }
  }
  return [...stems];
}

export function candidateCallers(
  cwd: string,
  ancestor: string,
  unchangedTests: string[],
  stems: string[],
): string[] {
  if (!unchangedTests.length || !stems.length) return [];
  const allowed = new Set(unchangedTests);
  const args = ['grep', '-l', '-z', '-F'];
  for (const s of stems) args.push('-e', s);
  args.push(ancestor);
  try {
    return git(cwd, args)
      .split('\0')
      .filter(Boolean)
      .map((entry) => entry.slice(ancestor.length + 1))
      .filter((path) => allowed.has(path));
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err && err.status === 1) return [];
    throw err;
  }
}
