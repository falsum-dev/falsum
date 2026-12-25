import { Parser, type Language, type Node } from 'web-tree-sitter';
import { classify, isSource, type FileDiff, type Side } from './diff.ts';

export interface Languages {
  ts: Language;
  tsx: Language;
}
export type Sources = Record<Side, ReadonlyMap<string, string>>;

export interface Unit {
  path: string;
  side: Side;
  source: string;
  start: number;
  changed: Set<number>;
  complete: boolean;
  added: boolean;
  group: string;
}

const NODE_BUILTINS = new Set([
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'readline/promises',
  'stream',
  'stream/promises',
  'string_decoder',
  'test',
  'timers',
  'timers/promises',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
]);

const TEST_FRAMEWORKS = new Set([
  'bun:test',
  'vitest',
  'jest',
  'mocha',
  'chai',
  'sinon',
  'ava',
  'tap',
  'uvu',
  'playwright',
  'playwright-core',
  'cypress',
  'supertest',
  'nock',
  'msw',
  'happy-dom',
  'jsdom',
  'expect',
  'react',
  'react-dom',
  'react-test-renderer',
  'preact',
  'vue',
  'svelte',
  'solid-js',
]);

const TEST_FRAMEWORK_PREFIXES = [
  '@vitest/',
  '@jest/',
  '@playwright/',
  '@testing-library/',
  '@cypress/',
  '@types/',
  'msw/',
  'vitest/',
  'jest/',
  'react-dom/',
  'react/',
  'preact/',
];

export function children(n?: Node | null): Node[] {
  return (n?.namedChildren ?? []).filter((c): c is Node => !!c && c.type !== 'comment');
}
export function descendants(n: Node, type: string | string[]): Node[] {
  return n.descendantsOfType(type).filter((c): c is Node => !!c);
}
export function field(n: Node, key: string): Node | null {
  return n.childForFieldName(key);
}
export function args(n: Node): Node[] {
  return children(field(n, 'arguments'));
}
export function unwrap(n?: Node | null): Node | null {
  let cur = n ?? null;
  while (cur) {
    if (
      ['as_expression', 'non_null_expression', 'parenthesized_expression', 'satisfies_expression'].includes(
        cur.type,
      )
    ) {
      cur = children(cur)[0] ?? null;
    } else if (cur.type === 'type_assertion') {
      cur = children(cur).at(-1) ?? null;
    } else {
      break;
    }
  }
  return cur;
}
export function literal(n?: Node | null): string {
  if (!n) return '';
  if (n.type === 'string' || n.type === 'template_string') {
    const raw = n.text.slice(1, -1);
    return raw.replaceAll('\\"', '"').replaceAll("\\'", "'");
  }
  return n.text;
}
export function chain(n?: Node | null): string[] {
  if (!n) return [];
  switch (n.type) {
    case 'call_expression':
      return chain(field(n, 'function'));
    case 'member_expression':
      return [...chain(field(n, 'object')), literal(field(n, 'property'))];
    case 'subscript_expression':
      return [...chain(field(n, 'object')), literal(unwrap(field(n, 'index')))];
    case 'as_expression':
    case 'non_null_expression':
    case 'parenthesized_expression':
    case 'satisfies_expression':
      return chain(children(n)[0]);
    case 'type_assertion':
      return chain(children(n).at(-1));
    default:
      return [n.text];
  }
}

export function line(u: Unit, n: Node): number {
  return u.start + n.startPosition.row;
}
export function changed(u: Unit, n: Node): boolean {
  const end = u.start + n.endPosition.row;
  for (let i = line(u, n); i <= end; i++) if (u.changed.has(i)) return true;
  return false;
}

export function moduleKey(path: string): string {
  const key = isSource(path) ? path.slice(0, path.lastIndexOf('.')) : path;
  return key.endsWith('/index') ? key.slice(0, -6) : key;
}

export function isLocalAlias(spec: string): boolean {
  return (
    spec.startsWith('@/') ||
    spec.startsWith('~/') ||
    spec.startsWith('$lib/') ||
    spec.startsWith('$app/') ||
    spec.startsWith('#') ||
    spec.startsWith('src/')
  );
}

export function isTestFrameworkOrStdlib(spec: string): boolean {
  if (!spec) return true;
  if (spec.startsWith('node:') || NODE_BUILTINS.has(spec) || TEST_FRAMEWORKS.has(spec)) return true;
  return TEST_FRAMEWORK_PREFIXES.some((prefix) => spec.startsWith(prefix));
}

export function resolveLocal(path: string, spec: string): string | undefined {
  if (!spec) return;
  const relative = spec.startsWith('.');
  if (!relative && !isLocalAlias(spec)) return;
  const segments = relative ? path.split('/').slice(0, -1) : [];
  for (const part of spec.split('/')) {
    if (part === '..') segments.pop();
    else if (
      part &&
      part !== '.' &&
      part !== '@' &&
      part !== '~' &&
      part !== '$lib' &&
      part !== '$app'
    )
      segments.push(part.startsWith('#') ? part.slice(1) : part);
  }
  return moduleKey(segments.join('/'));
}

export function unitsFor(files: FileDiff[], sources: Sources): Unit[] {
  const units: Unit[] = [];
  for (const side of ['old', 'new'] as const) {
    const seen = new Set<string>();
    for (const file of files) {
      const before = side === 'old';
      if (file.status === (before ? 'added' : 'removed')) continue;
      const path = before ? file.oldPath : file.path;
      if (!isSource(path) && classify(path) !== 'ci') continue;
      const source = sources[side].get(path);
      if (file.binary || source === undefined)
        throw new Error('Missing text blob: ' + side + ' ' + path);
      const rows = source.split('\n');
      const moved = file.status === 'renamed' && classify(file.oldPath) !== classify(file.path);
      const changed = new Set<number>();
      if (moved || file.status === 'added' || file.status === 'removed') {
        rows.forEach((_, i) => changed.add(i + 1));
      }
      for (const h of file.hunks)
        for (const l of h.lines) {
          const i = l[side];
          if (i === null) continue;
          const row = rows[i - 1];
          if ((row?.endsWith('\r') ? row.slice(0, -1) : row) !== l.text)
            throw new Error('Blob/diff mismatch at ' + path + ':' + i);
          if (l[before ? 'new' : 'old'] === null) changed.add(i);
        }
      seen.add(path);
      units.push({
        path,
        side,
        source,
        start: 1,
        changed,
        complete: true,
        added: file.status === 'added' || moved,
        group: file.path,
      });
    }
    // Unchanged local assertion helpers supplied by the adapter.
    for (const [path, source] of sources[side])
      if (!seen.has(path) && isSource(path)) {
        units.push({
          path,
          side,
          source,
          start: 1,
          changed: new Set(),
          complete: true,
          added: false,
          group: path,
        });
      }
  }
  return units;
}

export function withTrees<T>(
  languages: Languages,
  units: Unit[],
  run: (roots: Map<Unit, Node>) => T,
): T {
  const parser = new Parser();
  const roots = new Map<Unit, Node>();
  try {
    for (const u of units) {
      if (!isSource(u.path)) continue;
      const lower = u.path.toLowerCase();
      parser.setLanguage(
        lower.endsWith('x') || lower.endsWith('.js') ? languages.tsx : languages.ts,
      );
      const tree = parser.parse(u.source);
      if (!tree) throw new Error('Parser stopped in ' + u.path);
      roots.set(u, tree.rootNode);
      if (tree.rootNode.hasError) {
        let error = tree.rootNode;
        while (error.hasError) {
          const inner = error.children.find((child) => child?.hasError);
          if (!inner) break;
          error = inner;
        }
        const col = error.startPosition.column + 1;
        const rawSlice = u.source.slice(error.startIndex, Math.min(error.endIndex, error.startIndex + 256));
        let snippet = '';
        let prevSpace = true;
        for (const ch of rawSlice) {
          const code = ch.charCodeAt(0);
          if (ch === '\r' || ch === '\n' || ch === '\t' || ch === ' ') {
            if (!prevSpace && snippet.length < 60) {
              snippet += ' ';
              prevSpace = true;
            }
          } else if (code >= 0x20 && (code < 0x7f || code >= 0xa0)) {
            snippet += ch;
            prevSpace = false;
          }
          if (snippet.length >= 60) break;
        }
        snippet = snippet.trim();
        const near = snippet ? ' near ' + JSON.stringify(snippet) : '';
        throw new Error(
          'Syntax error in ' + u.side + ' ' + u.path + ':' + line(u, error) + ':' + col + near,
        );
      }
    }
    return run(roots);
  } finally {
    for (const root of roots.values()) root.tree.delete();
    parser.delete();
  }
}
