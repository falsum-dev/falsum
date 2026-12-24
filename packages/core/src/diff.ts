export type Kind = 'prod' | 'test' | 'ci';
export type Side = 'old' | 'new';

export interface Line {
  old: number | null;
  new: number | null;
  text: string;
}

export interface Hunk {
  section: string;
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  lines: Line[];
  truncated: boolean;
}

export interface FileDiff {
  oldPath: string;
  path: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  kind: Kind;
  hunks: Hunk[];
  binary: boolean;
}

export function isSource(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) return false;
  const ext = lower.split('.').at(-1) ?? '';
  return ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'].includes(ext);
}

export function classify(path: string): Kind {
  const parts = path.split('/');
  const name = parts.pop()!;
  const lower = name.toLowerCase();
  const isGithubWorkflow =
    parts.length === 2 &&
    parts[0] === '.github' &&
    parts[1] === 'workflows' &&
    (lower.endsWith('.yml') || lower.endsWith('.yaml'));
  const isAgentHookConfig =
    (parts.length === 1 &&
      parts[0]!.toLowerCase() === '.claude' &&
      (lower === 'settings.json' || lower === 'settings.local.json')) ||
    (parts.length === 1 && parts[0]!.toLowerCase() === '.cursor' && lower === 'hooks.json');
  if (
    isGithubWorkflow ||
    isAgentHookConfig ||
    [
      '.gitlab-ci.yml',
      '.falsum.toml',
      'package.json',
      'jest.json',
      '.npmrc',
      '.yarnrc',
      '.yarnrc.yml',
      'bunfig.toml',
    ].includes(lower) ||
    [
      'vitest.config.',
      'vitest.workspace.',
      'jest.config.',
      'playwright.config.',
      'vite.config.',
      'eslint.config.',
      '.eslintrc',
    ].some((p) => lower.startsWith(p))
  ) {
    return 'ci';
  }
  if (
    isSource(path) &&
    (lower.split('.').some((p) => ['test', 'spec', 'servertest', 'e2e'].includes(p)) ||
      parts.some((p) => ['test', 'tests', '__tests__', 'e2e'].includes(p.toLowerCase())))
  )
    return 'test';
  return 'prod';
}

// Git's core.quotePath encodes each non-ASCII UTF-8 byte as an octal escape.
function unquote(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  if (!raw.endsWith('"')) throw new Error('Unterminated Git path');
  const bytes: number[] = [];
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    '\\': 92,
  };
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] !== '\\') {
      const cp = raw.codePointAt(i)!;
      bytes.push(...new TextEncoder().encode(String.fromCodePoint(cp)));
      if (cp > 65535) i++;
    } else {
      const code = escapes[raw[++i]!];
      if (code !== undefined) bytes.push(code);
      else {
        const octal = raw.slice(i, i + 3);
        if (octal.length !== 3 || [...octal].some((c) => c < '0' || c > '7'))
          throw new Error('Invalid Git path');
        bytes.push(parseInt(octal, 8));
        i += 2;
      }
    }
  }
  return new TextDecoder('utf8', { fatal: true }).decode(new Uint8Array(bytes));
}

function pathOf(value: string, prefix: string): string {
  const path = unquote(value.split('\t')[0]!);
  if (!path.startsWith(prefix) || path.length <= prefix.length)
    throw new Error('Invalid Git file header');
  return path.slice(prefix.length);
}

export function parseDiff(input: string, mode: 'strict' | 'archive' = 'strict'): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | undefined;
  let hunk: Hunk | undefined;
  let old = 0;
  let next = 0;
  function finish() {
    if (!hunk) return;
    hunk.truncated =
      old !== hunk.oldStart + hunk.oldCount || next !== hunk.newStart + hunk.newCount;
    if (hunk.truncated && mode === 'strict') throw new Error('Incomplete hunk in ' + file!.path);
    hunk = undefined;
  }
  for (const raw of input.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) {
      finish();
      const header = /^diff --git ("a\/(?:\\.|[^"])*"|a\/.*?) ("b\/(?:\\.|[^"])*"|b\/.+)$/.exec(
        line,
      );
      if (!header) throw new Error('Invalid diff --git header');
      const oldPath = pathOf(header[1]!, 'a/');
      const path = pathOf(header[2]!, 'b/');
      file = { oldPath, path, kind: classify(path), status: 'modified', hunks: [], binary: false };
      files.push(file);
    } else if (!file) {
      if (line && !line.startsWith('#')) throw new Error('Expected Git unified diff');
    } else if (line.startsWith('@@')) {
      finish();
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
      if (!m) throw new Error('Invalid hunk header in ' + file.path);
      old = Number(m[1]);
      next = Number(m[3]);
      const oldCount = Number(m[2] ?? 1);
      const newCount = Number(m[4] ?? 1);
      if (
        ![old + oldCount, next + newCount].every(Number.isSafeInteger) ||
        (!old && oldCount) ||
        (!next && newCount)
      )
        throw new Error('Invalid hunk range');
      const section = line.slice(line.indexOf('@@', 2) + 2).trim();
      hunk = {
        section,
        oldStart: old,
        newStart: next,
        oldCount,
        newCount,
        lines: [],
        truncated: false,
      };
      file.hunks.push(hunk);
    } else if (!line || line === '\\ No newline at end of file') {
      continue;
    } else if (hunk) {
      if (![' ', '+', '-'].includes(line[0]!)) throw new Error('Invalid hunk line in ' + file.path);
      hunk.lines.push({
        old: line[0] === '+' ? null : old++,
        new: line[0] === '-' ? null : next++,
        text: line.slice(1),
      });
      if (old > hunk.oldStart + hunk.oldCount || next > hunk.newStart + hunk.newCount) {
        throw new Error('Hunk exceeds declared range in ' + file.path);
      }
    } else if (line.startsWith('new file mode ') || line === '--- /dev/null') file.status = 'added';
    else if (line.startsWith('deleted file mode ') || line === '+++ /dev/null')
      file.status = 'removed';
    else if (line.startsWith('rename from ')) {
      file.status = 'renamed';
      file.oldPath = unquote(line.slice(12));
    } else if (line.startsWith('rename to ')) file.path = unquote(line.slice(10));
    else if (line.startsWith('copy to ')) {
      file.status = 'added';
      file.path = unquote(line.slice(8));
    } else if (line.startsWith('--- a/') || line.startsWith('--- "a/'))
      file.oldPath = pathOf(line.slice(4), 'a/');
    else if (line.startsWith('+++ b/') || line.startsWith('+++ "b/'))
      file.path = pathOf(line.slice(4), 'b/');
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true;
  }
  finish();
  if (input.trim() && !files.length) throw new Error('Missing diff --git header');
  for (const f of files) {
    f.kind = classify(f.path);
    const first = f.hunks[0];
    if (mode === 'archive' && first?.oldStart === 0 && !first.oldCount && first.newStart === 1)
      f.status = 'added';
  }
  return files;
}
