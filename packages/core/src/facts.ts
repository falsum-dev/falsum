import type { Node } from 'web-tree-sitter';
import {
  args,
  chain,
  changed,
  children,
  descendants,
  field,
  isTestFrameworkOrStdlib,
  line,
  literal,
  moduleKey,
  resolveLocal,
  unwrap,
  type Unit,
} from './ast.ts';
import {
  assertion,
  constant,
  evalConstBool,
  inside,
  promiseCatchContainsAssertion,
  silentCatch,
  silentPromiseCatch,
  truthiness,
  tryContainsAssertion,
  type Assertion,
} from './assertions.ts';
import { classify, isSource, type Side } from './diff.ts';
import { severityFor, type Finding, type RuleId } from './receipt.ts';

export interface Case {
  u: Unit;
  title: string;
  suitePath: string;
  node: Node;
  callback?: Node;
  rows: number;
  fromTable: boolean;
  disabled: boolean;
  checks: Assertion[];
  delegated: number;
  delegatedCalls: Node[];
  hasDynamicSkip: boolean;
  extraTokens: string[];
}

export function fileKeyOf(u: Unit): string {
  const hash = u.group.lastIndexOf('#');
  return hash >= 0 ? u.group.slice(0, hash) : u.group;
}

function isTestFilename(path: string): boolean {
  return path
    .toLowerCase()
    .split('/')
    .at(-1)!
    .split('.')
    .some((s) => ['test', 'spec', 'servertest', 'e2e'].includes(s));
}

const COLLABORATOR_MODULES = new Set([
  'logger',
  'logging',
  'pino',
  'winston',
  'constants',
  'consts',
  'env',
  'clock',
  'time',
  'date',
  'timers',
  'uuid',
  'random',
  'i18n',
]);

const GENERIC_TEST_TOKENS = new Set([
  'test',
  'tests',
  'spec',
  'specs',
  'servertest',
  'integration',
  'unit',
  'e2e',
  'src',
  'packages',
  'apps',
  'lib',
  'index',
  'ts',
  'tsx',
  'js',
  'jsx',
]);

export function finding(u: Unit, n: Node, ruleId: RuleId, reason: string): Finding {
  return {
    ruleId,
    severity: severityFor({ ruleId, reason }),
    file: u.path,
    line: line(u, n),
    side: u.side,
    reason,
  };
}

function runtimeImports(root: Node) {
  const imports = new Map<string, Map<string, string>>();
  const addBinding = (spec: string, localName: string, origName: string) => {
    let names = imports.get(spec);
    if (!names) {
      names = new Map<string, string>();
      imports.set(spec, names);
    }
    if (localName) names.set(localName, origName);
  };
  for (const n of descendants(root, 'import_statement')) {
    if (n.children.some((c) => c?.type === 'type')) continue;
    const spec = literal(field(n, 'source'));
    if (!spec) continue;
    const bindings = descendants(n, 'import_specifier');
    let addedAny = false;
    for (const b of bindings) {
      if (b.children.some((c) => c?.type === 'type')) continue;
      const name = literal(field(b, 'name'));
      addBinding(spec, literal(field(b, 'alias')) || name, name);
      addedAny = true;
    }
    const clause = children(n).find((x) => x.type === 'import_clause');
    if (clause) {
      for (const part of children(clause)) {
        if (part.type === 'identifier') {
          addBinding(spec, part.text, 'default');
          addedAny = true;
        } else if (part.type === 'namespace_import') {
          const nsId = children(part).at(-1);
          if (nsId) {
            addBinding(spec, nsId.text, '*');
            addedAny = true;
          }
        }
      }
    }
    if (!addedAny && !bindings.length && !imports.has(spec)) {
      imports.set(spec, new Map());
    }
  }
  // Also record runtime re-exports (`export { x } from './harness'`, `export * from './harness'`)
  // so barrel test-harness modules propagate transitive SUT imports cleanly.
  for (const n of descendants(root, 'export_statement')) {
    if (n.children.some((c) => c?.type === 'type')) continue;
    const spec = literal(field(n, 'source'));
    if (!spec) continue;
    const specs = descendants(n, 'export_specifier');
    const hasRuntimeSpec = specs.some((s) => !s.children.some((c) => c?.type === 'type'));
    if (specs.length > 0 && !hasRuntimeSpec) continue;
    if (!imports.has(spec)) imports.set(spec, new Map());
  }
  for (const c of descendants(root, 'call_expression')) {
    if (!['require', 'import'].includes(field(c, 'function')?.text ?? '')) continue;
    const spec = args(c)[0];
    if (spec?.type !== 'string') continue;
    const s = literal(spec);
    if (!imports.has(s)) imports.set(s, new Map());
    let expr: Node = c;
    while (expr.parent?.type === 'parenthesized_expression') expr = expr.parent;
    if (expr.parent?.type === 'await_expression') expr = expr.parent;
    const decl = expr.parent;
    if (decl?.type === 'variable_declarator' && field(decl, 'value')?.id === expr.id) {
      const lhs = field(decl, 'name');
      if (lhs?.type === 'identifier') {
        addBinding(s, lhs.text, 'default');
      } else if (lhs?.type === 'object_pattern') {
        for (const prop of children(lhs)) {
          if (prop.type === 'shorthand_property_identifier_pattern') {
            addBinding(s, prop.text, prop.text);
          } else if (prop.type === 'pair_pattern') {
            const orig = literal(field(prop, 'key'));
            const alias = field(prop, 'value');
            if (orig && alias?.type === 'identifier') addBinding(s, alias.text, orig);
          }
        }
      }
    }
  }
  return imports;
}

export function assertImports(root: Node): Map<string, string> {
  const bindings = new Map<string, string>();
  const imports = runtimeImports(root);
  const assertSpecs = new Set(['node:assert', 'node:assert/strict', 'assert', 'assert/strict']);
  for (const [spec, map] of imports) {
    if (assertSpecs.has(spec)) {
      for (const [localName, orig] of map) {
        bindings.set(localName, orig);
      }
    }
  }
  for (const [spec, map] of imports) {
    if (!assertSpecs.has(spec) && map.has('assert') && !bindings.has('assert')) {
      bindings.set('assert', '__SHADOWED__');
    }
  }
  return bindings;
}

export function helperImports(root: Node, path: string): string[] {
  return [...runtimeImports(root).keys()].flatMap((spec) => resolveLocal(path, spec) ?? []);
}

const NON_RUNTIME_ANCESTORS = new Set([
  'import_statement',
  'type_query',
  'type_annotation',
  'type_alias_declaration',
  'interface_declaration',
  'nested_type_identifier',
  'generic_type',
  'type_arguments',
  'ambient_declaration',
]);

function runtimeValueIdentifiers(root: Node): Set<string> {
  const runtime = new Set<string>();
  for (const id of descendants(root, ['identifier', 'shorthand_property_identifier'])) {
    const parent = id.parent;
    if (
      (parent?.type === 'variable_declarator' && field(parent, 'name')?.id === id.id) ||
      (parent?.type === 'function_declaration' && field(parent, 'name')?.id === id.id) ||
      (parent?.type === 'class_declaration' && field(parent, 'name')?.id === id.id) ||
      (parent?.type === 'required_parameter' && field(parent, 'pattern')?.id === id.id) ||
      (parent?.type === 'optional_parameter' && field(parent, 'pattern')?.id === id.id)
    ) {
      continue;
    }
    let nonRuntime = false;
    for (let cur: Node | null = id, p = id.parent; p; cur = p, p = p.parent) {
      if (NON_RUNTIME_ANCESTORS.has(p.type)) {
        nonRuntime = true;
        break;
      }
      if (
        (p.type === 'export_statement' || p.type === 'export_specifier') &&
        p.children.some((c) => c?.type === 'type')
      ) {
        nonRuntime = true;
        break;
      }
      if (
        (p.type === 'as_expression' || p.type === 'satisfies_expression') &&
        field(p, 'type')?.id === cur.id
      ) {
        nonRuntime = true;
        break;
      }
    }
    if (!nonRuntime) runtime.add(id.text);
  }
  return runtime;
}

function isBuildArtifactPath(raw: string): boolean {
  const norm = raw.replaceAll('\\', '/').toLowerCase();
  const inBuildDir =
    norm.startsWith('build/') ||
    norm.startsWith('./build/') ||
    norm.startsWith('../build/') ||
    norm.includes('/build/') ||
    norm.startsWith('dist/') ||
    norm.startsWith('./dist/') ||
    norm.startsWith('../dist/') ||
    norm.includes('/dist/');
  if (!inBuildDir) return false;
  return ['.js', '.mjs', '.cjs', '.css', '.d.ts', '.d.mts', '.d.cts'].some((ext) =>
    norm.endsWith(ext),
  );
}

function isDynamicBuiltArtifactPath(raw: string): boolean {
  const norm = raw.replaceAll('\\', '/').toLowerCase();
  if (
    !norm ||
    norm.startsWith('http://') ||
    norm.startsWith('https://') ||
    norm.startsWith('node_modules/') ||
    norm.includes('/node_modules/')
  ) {
    return false;
  }
  const buildDirs = [
    'dist/',
    'build/',
    '.netlify/',
    '.vercel/',
    '.output/',
    '.next/',
    '.svelte-kit/',
  ];
  const isLocal =
    norm.startsWith('./') ||
    norm.startsWith('../') ||
    buildDirs.some((d) => norm.startsWith(d));
  if (!isLocal) return false;
  const inDir = buildDirs.some(
    (d) =>
      norm.startsWith(d) ||
      norm.startsWith('./' + d) ||
      norm.startsWith('../' + d) ||
      norm.includes('/' + d),
  );
  if (!inDir) return false;
  return ['.js', '.mjs', '.cjs'].some((ext) => norm.endsWith(ext));
}

interface BuiltArtifactResolvers {
  pathJoinFns: Set<string>;
  pathNs: Set<string>;
  urlConvertFns: Set<string>;
  urlNs: Set<string>;
}

function builtArtifactResolvers(imports: ReturnType<typeof runtimeImports>): BuiltArtifactResolvers {
  const pathJoinFns = new Set<string>();
  const pathNs = new Set<string>();
  const urlConvertFns = new Set<string>();
  const urlNs = new Set<string>();
  for (const spec of ['path', 'node:path', 'path/posix', 'node:path/posix', 'path/win32', 'node:path/win32']) {
    const bindings = imports.get(spec);
    if (!bindings) continue;
    for (const [localName, orig] of bindings) {
      if (orig === 'join' || orig === 'resolve') pathJoinFns.add(localName);
      if (orig === '*' || orig === 'default') pathNs.add(localName);
    }
  }
  for (const spec of ['url', 'node:url']) {
    const bindings = imports.get(spec);
    if (!bindings) continue;
    for (const [localName, orig] of bindings) {
      if (orig === 'fileURLToPath' || orig === 'pathToFileURL') urlConvertFns.add(localName);
      if (orig === '*' || orig === 'default') urlNs.add(localName);
    }
  }
  return { pathJoinFns, pathNs, urlConvertFns, urlNs };
}

function resolveBuiltArtifactExpr(
  root: Node,
  expr: Node,
  resolvers: BuiltArtifactResolvers,
  depth = 0,
): string | undefined {
  if (depth > 3) return undefined;
  const cur = unwrap(expr);
  if (!cur) return undefined;
  if (cur.type === 'string') return literal(cur);
  if (cur.type === 'member_expression') {
    const prop = literal(field(cur, 'property'));
    const obj = field(cur, 'object');
    if ((prop === 'href' || prop === 'pathname') && obj) {
      return resolveBuiltArtifactExpr(root, obj, resolvers, depth + 1);
    }
    return undefined;
  }
  if (cur.type === 'identifier') {
    const decl = descendants(root, 'variable_declarator').findLast(
      (n) => n.startIndex < cur.startIndex && field(n, 'name')?.text === cur.text,
    );
    const val = decl && field(decl, 'value');
    return val ? resolveBuiltArtifactExpr(root, val, resolvers, depth + 1) : undefined;
  }
  if (cur.type === 'new_expression') {
    const ctor = chain(field(cur, 'constructor')).join('.');
    const a = args(cur);
    if (ctor === 'URL' && a.length === 2 && a[0] && a[1]?.text === 'import.meta.url') {
      return resolveBuiltArtifactExpr(root, a[0], resolvers, depth + 1);
    }
    return undefined;
  }
  if (cur.type === 'call_expression') {
    const fnChain = chain(field(cur, 'function'));
    const a = args(cur);
    const isUrlConvert =
      (fnChain.length === 1 && resolvers.urlConvertFns.has(fnChain[0]!)) ||
      (fnChain.length === 2 &&
        resolvers.urlNs.has(fnChain[0]!) &&
        (fnChain[1] === 'fileURLToPath' || fnChain[1] === 'pathToFileURL'));
    if (isUrlConvert && a.length === 1 && a[0]) {
      return resolveBuiltArtifactExpr(root, a[0], resolvers, depth + 1);
    }
    const isPathJoin =
      (fnChain.length === 1 && resolvers.pathJoinFns.has(fnChain[0]!)) ||
      (fnChain.length === 2 &&
        resolvers.pathNs.has(fnChain[0]!) &&
        (fnChain[1] === 'join' || fnChain[1] === 'resolve'));
    if (isPathJoin && a.length) {
      const parts: string[] = [];
      for (let i = 0; i < a.length; i += 1) {
        const part = resolveBuiltArtifactExpr(root, a[i]!, resolvers, depth + 1);
        if (!part) {
          // Only tolerate an unresolved leading base directory (e.g. `__dirname` / `rootDir`)
          if (i === 0) continue;
          return undefined;
        }
        parts.push(part);
      }
      if (!parts.length) return undefined;
      const joined = parts.join('/').replaceAll('\\', '/');
      if (joined.split('/').includes('..') && !joined.startsWith('../')) return undefined;
      return joined;
    }
  }
  return undefined;
}

function dynamicImportsBuiltArtifact(
  root: Node,
  calls: Node[],
  imports: ReturnType<typeof runtimeImports>,
  hasStrictCheck: boolean,
): boolean {
  if (!hasStrictCheck) return false;
  const resolvers = builtArtifactResolvers(imports);
  for (const c of calls) {
    const fn = field(c, 'function');
    if (fn?.type !== 'import') continue;
    const arg = args(c)[0];
    if (!arg) continue;
    const resolved = resolveBuiltArtifactExpr(root, arg, resolvers);
    if (resolved && isDynamicBuiltArtifactPath(resolved)) return true;
  }
  return false;
}

function resolveStaticStringsInNode(root: Node, expr: Node): string[] {
  const out: string[] = [];
  for (const s of descendants(expr, 'string')) out.push(literal(s));
  if (expr.type === 'string') out.push(literal(expr));
  for (const id of descendants(expr, 'identifier')) {
    const decl = descendants(root, 'variable_declarator').find(
      (n) => n.startIndex < expr.startIndex && field(n, 'name')?.text === id.text,
    );
    const val = decl && unwrap(field(decl, 'value'));
    if (val?.type === 'string') out.push(literal(val));
  }
  if (expr.type === 'identifier') {
    const decl = descendants(root, 'variable_declarator').find(
      (n) => n.startIndex < expr.startIndex && field(n, 'name')?.text === expr.text,
    );
    const val = decl && unwrap(field(decl, 'value'));
    if (val?.type === 'string') out.push(literal(val));
  }
  return out.filter(Boolean);
}

function readsBuildArtifact(
  root: Node,
  calls: Node[],
  imports: ReturnType<typeof runtimeImports>,
  hasStrictCheck: boolean,
): boolean {
  if (!hasStrictCheck) return false;
  const fsSpecs = ['fs', 'node:fs', 'fs/promises', 'node:fs/promises'];
  const directReadFns = new Set<string>();
  const nsNames = new Set<string>();
  for (const spec of fsSpecs) {
    const bindings = imports.get(spec);
    if (!bindings) continue;
    for (const [localName, orig] of bindings) {
      if (orig === 'readFileSync' || orig === 'readFile') directReadFns.add(localName);
      if (orig === '*' || orig === 'default') nsNames.add(localName);
    }
  }
  if (!directReadFns.size && !nsNames.size) return false;

  const isFsReadCall = (c: Node) => {
    const fnChain = chain(field(c, 'function'));
    if (fnChain.length === 1 && directReadFns.has(fnChain[0]!)) return true;
    if (
      fnChain.length === 2 &&
      nsNames.has(fnChain[0]!) &&
      (fnChain[1] === 'readFileSync' || fnChain[1] === 'readFile')
    ) {
      return true;
    }
    if (
      fnChain.length === 3 &&
      nsNames.has(fnChain[0]!) &&
      fnChain[1] === 'promises' &&
      fnChain[2] === 'readFile'
    ) {
      return true;
    }
    return false;
  };

  const fsReadCalls = calls.filter(isFsReadCall);
  if (!fsReadCalls.length) return false;

  // Map local helper functions that invoke an fs read call so `readBuildFile('build/cjs/index.js')` resolves
  const readHelpers = new Set<string>();
  for (const f of descendants(root, ['function_declaration', 'arrow_function', 'function_expression'])) {
    const nameNode =
      field(f, 'name') ??
      (f.parent?.type === 'variable_declarator' ? field(f.parent, 'name') : null);
    if (!nameNode) continue;
    if (fsReadCalls.some((c) => inside(f, c))) readHelpers.add(nameNode.text);
  }

  let verifiedArtifactPath = false;
  for (const readCall of fsReadCalls) {
    const pathArg = args(readCall)[0];
    if (!pathArg) return false;
    const directPaths = resolveStaticStringsInNode(root, pathArg);
    if (directPaths.length > 0) {
      if (!directPaths.some(isBuildArtifactPath)) return false;
      verifiedArtifactPath = true;
      continue;
    }
    // Check if the fs read call is inside a local helper whose callers pass build artifact paths
    const enclosingHelper = [...readHelpers].find((name) =>
      descendants(root, ['function_declaration', 'variable_declarator']).some((d) => {
        const nm = field(d, 'name')?.text;
        return nm === name && inside(d, readCall);
      }),
    );
    if (!enclosingHelper) return false;
    const helperCalls = calls.filter((c) => chain(field(c, 'function')).join('.') === enclosingHelper);
    if (!helperCalls.length) return false;
    for (const hc of helperCalls) {
      const hArg = args(hc)[0];
      const hPaths = hArg ? resolveStaticStringsInNode(root, hArg) : [];
      if (!hPaths.length || !hPaths.some(isBuildArtifactPath)) return false;
      verifiedArtifactPath = true;
    }
  }
  return verifiedArtifactPath;
}

function executesLocalModule(
  root: Node,
  path: string,
  calls: Node[],
  imports: ReturnType<typeof runtimeImports>,
) {
  const names = imports.get('node:child_process') ?? imports.get('child_process');
  if (!names) return false;
  const nsNames = [...names.entries()].filter(([, orig]) => orig === '*' || orig === 'default').map(([k]) => k);
  const directMethods = new Set(
    [...names.entries()]
      .filter(([, orig]) => ['spawn', 'spawnSync', 'execFile', 'execFileSync'].includes(orig))
      .map(([k]) => k),
  );
  const spawnMethods = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);

  for (const call of calls) {
    const fnChain = chain(field(call, 'function'));
    const isDirect = fnChain.length === 1 && directMethods.has(fnChain[0]!);
    const isNs = fnChain.length === 2 && nsNames.includes(fnChain[0]!) && spawnMethods.has(fnChain[1]!);
    if (!isDirect && !isNs) continue;
    const [executable, argv] = args(call);
    if (!['process.execPath', 'node', 'tsx', 'bun'].includes(literal(executable))) continue;
    if (argv?.type !== 'array') continue;
    for (const elem of children(argv)) {
      let script: Node | null = unwrap(elem);
      if (script?.type === 'identifier') {
        const name = script.text;
        const decl = descendants(root, 'variable_declarator').find(
          (n) => n.startIndex < call.startIndex && field(n, 'name')?.text === name,
        );
        script = unwrap(decl && field(decl, 'value'));
      }
      if (script?.type === 'call_expression' && field(script, 'function')?.text === 'fileURLToPath')
        script = unwrap(args(script)[0]);
      if (
        script?.type === 'new_expression' &&
        field(script, 'constructor')?.text === 'URL' &&
        args(script)[1]?.text === 'import.meta.url'
      )
        script = unwrap(args(script)[0]);
      if (script?.type !== 'string') continue;
      const lit = literal(script);
      const key = resolveLocal(path, lit);
      if (key && isSource(lit) && classify(key + '.ts') === 'prod') return true;
    }
  }
  return false;
}

function functions(root: Node, assertBindings: ReadonlyMap<string, string>) {
  const helpers = new Map<string, number>();
  for (const f of descendants(root, [
    'function_declaration',
    'arrow_function',
    'function_expression',
  ])) {
    const name =
      field(f, 'name') ??
      (f.parent?.type === 'variable_declarator' ? field(f.parent, 'name') : null);
    if (!name) continue;
    const count = descendants(f, 'call_expression').filter((c) => assertion(c, assertBindings)).length;
    if (count) {
      helpers.set(name.text, count);
      if (
        f.parent?.type === 'export_statement' &&
        f.parent.children.some((c) => c?.type === 'default')
      )
        helpers.set('default', count);
    }
  }
  // Support separate `export { verify as check }` and `export default verify`
  for (const exp of descendants(root, 'export_statement')) {
    for (const spec of descendants(exp, 'export_specifier')) {
      const localName = literal(field(spec, 'name'));
      const exportedName = literal(field(spec, 'alias')) || localName;
      const count = helpers.get(localName);
      if (count) helpers.set(exportedName, count);
    }
    if (exp.children.some((c) => c?.type === 'default')) {
      const target = exp.namedChildren.find((c) => c?.type === 'identifier');
      const count = target ? helpers.get(target.text) : undefined;
      if (count) helpers.set('default', count);
    }
  }
  return helpers;
}

function cardinality(fn: Node, root: Node): number {
  let cur: Node | null = fn;
  while (cur?.type === 'call_expression') {
    const tail = chain(cur).at(-1);
    if (tail === 'each' || tail === 'for') {
      const table = field(cur, 'arguments');
      if (table?.type === 'template_string')
        return Math.max(
          0,
          table.text
            .slice(1, -1)
            .split('\n')
            .filter((x) => x.trim()).length - 1,
        );
      let rows = unwrap(args(cur)[0]);
      if (rows?.type === 'identifier') {
        const name = rows.text;
        const binding = descendants(root, 'variable_declarator').find(
          (n) => field(n, 'name')?.text === name,
        );
        if (binding) rows = unwrap(field(binding, 'value'));
      }
      return rows?.type === 'array' ? children(rows).length : 1;
    }
    cur = field(cur, 'function');
  }
  return 1;
}

function findModifierCall(fn: Node, targetName: string): Node | undefined {
  let cur: Node | null = fn;
  while (cur) {
    if (cur.type === 'call_expression') {
      const f = field(cur, 'function');
      if (f && chain(f).at(-1) === targetName) return cur;
      cur = f;
    } else if (cur.type === 'member_expression') {
      cur = field(cur, 'object');
    } else {
      break;
    }
  }
}

function nodeTestOptionSkip(
  params: Node[],
): { label: string; node: Node; dynamic: boolean } | undefined {
  const opt = params.find((p) => p.type === 'object');
  if (!opt) return;
  for (const pair of children(opt)) {
    if (pair.type !== 'pair') continue;
    const key = literal(field(pair, 'key'));
    if (!['skip', 'only', 'todo'].includes(key)) continue;
    const val = unwrap(field(pair, 'value'));
    if (!val) continue;
    if (val.type === 'string' || val.type === 'template_string') {
      return { label: '{ ' + key + ' }', node: pair, dynamic: false };
    }
    const boolVal = evalConstBool(val);
    if (boolVal === true) return { label: '{ ' + key + ' }', node: pair, dynamic: false };
    if (boolVal === false) continue;
    const constVal = constant(val);
    if (constVal !== undefined) {
      if (truthiness(constVal)) return { label: '{ ' + key + ' }', node: pair, dynamic: false };
      continue;
    }
    return { label: '{ ' + key + ' }', node: pair, dynamic: true };
  }
}

function isParameterizedTest(call: Node): boolean {
  let cur: Node | null = field(call, 'function');
  while (cur?.type === 'call_expression') {
    const tail = chain(cur).at(-1);
    if (tail === 'each' || tail === 'for') return true;
    cur = field(cur, 'function');
  }
  return false;
}

function testContextParamName(callback?: Node): string | undefined {
  if (!callback) return;
  const single = field(callback, 'parameter');
  if (single?.type === 'identifier') return single.text;
  const params = field(callback, 'parameters');
  const first = children(params)[0];
  if (!first) return;
  if (first.type === 'identifier') return first.text;
  if (first.type === 'required_parameter' || first.type === 'optional_parameter') {
    const pat = field(first, 'pattern');
    if (pat?.type === 'identifier') return pat.text;
  }
}

function localAliasesIn(callback?: Node): Map<string, string> {
  const aliases = new Map<string, string>();
  if (!callback) return aliases;
  const body = field(callback, 'body');
  if (!body) return aliases;
  for (const decl of descendants(body, 'variable_declarator')) {
    const nameNode = field(decl, 'name');
    const valNode = unwrap(field(decl, 'value'));
    if (
      nameNode?.type === 'identifier' &&
      valNode &&
      ['member_expression', 'subscript_expression', 'identifier'].includes(valNode.type) &&
      !descendants(valNode, 'call_expression').length
    ) {
      aliases.set(nameNode.text, chain(valNode).join('.'));
    }
  }
  return aliases;
}

function basenameTokens(p: string): Set<string> {
  const base = p.split('/').at(-1) ?? p;
  const tokens = new Set<string>();
  let cur = '';
  const flush = () => {
    if (cur.length >= 2 && !GENERIC_TEST_TOKENS.has(cur)) tokens.add(cur);
    cur = '';
  };
  for (const ch of base.toLowerCase()) {
    const isAlnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (isAlnum) cur += ch;
    else flush();
  }
  flush();
  return tokens;
}

function mockSpecifier(call: Node): string {
  const first = unwrap(args(call)[0]);
  if (!first) return '';
  if (first.type === 'string') return literal(first);
  if (first.type === 'call_expression' && field(first, 'function')?.text === 'import') {
    return literal(args(first)[0]);
  }
  return '';
}

function normalizeStem(raw: string): string {
  let out = '';
  for (const ch of raw.toLowerCase()) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) out += ch;
  }
  return out;
}

const TEST_FILE_STOPWORDS = new Set(['index', 'test', 'tests', 'spec', 'specs']);
const TEST_SUFFIX_QUALIFIERS = new Set(['regression', 'integration', 'unit', 'e2e', 'smoke']);

function testTargetStem(p: string): string {
  const parts = p.split('/').filter(Boolean);
  const file = parts.at(-1) ?? p;
  const cleaned = file
    .split('.')
    .filter(
      (s, idx) =>
        idx === 0 ||
        ![
          'test',
          'spec',
          'servertest',
          'e2e',
          'unit',
          'integration',
          'regression',
          'smoke',
          'ts',
          'tsx',
          'js',
          'jsx',
          'mts',
          'cts',
          'mjs',
          'cjs',
        ].includes(s.toLowerCase()),
    )
    .join('.');
  // Strip trailing suite qualifier tokens like `payment-regression` -> `payment`
  const baseSegments: string[] = [];
  let curSeg = '';
  for (const ch of cleaned.toLowerCase()) {
    if (ch === '-' || ch === '_' || ch === '.') {
      if (curSeg) {
        baseSegments.push(curSeg);
        curSeg = '';
      }
    } else {
      curSeg += ch;
    }
  }
  if (curSeg) baseSegments.push(curSeg);
  while (baseSegments.length > 1 && TEST_SUFFIX_QUALIFIERS.has(baseSegments.at(-1)!)) {
    baseSegments.pop();
  }
  const stem = normalizeStem(baseSegments.join(''));
  if (stem && !TEST_FILE_STOPWORDS.has(stem)) return stem;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const seg = normalizeStem(parts[i]!);
    if (seg && !TEST_FILE_STOPWORDS.has(seg)) return seg;
  }
  return stem;
}

function mockTargetStem(key: string): string {
  const parts = key.split('/').filter(Boolean);
  const last = parts.at(-1) ?? key;
  return normalizeStem(last);
}

function keysMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (b !== 'index' && a.endsWith('/' + b)) return true;
  if (a !== 'index' && b.endsWith('/' + a)) return true;
  return false;
}

function hasMatchingKey(keys: ReadonlySet<string>, target: string): boolean {
  if (keys.has(target)) return true;
  for (const k of keys) {
    if (keysMatch(k, target)) return true;
  }
  return false;
}

function isPartialMockFactory(call: Node, testPath: string): boolean {
  const factory = unwrap(args(call)[1]);
  if (!factory || !['arrow_function', 'function_expression'].includes(factory.type)) return false;
  const mockedRaw = mockSpecifier(call);
  const mockedKey = resolveLocal(testPath, mockedRaw);
  const factoryParam = testContextParamName(factory);

  const isOriginalCall = (c: Node): boolean => {
    const fnChain = chain(field(c, 'function'));
    if (!fnChain.length) return false;
    // Vitest factory parameter: `async (importOriginal) => { const orig = await importOriginal(); ... }`
    if (fnChain.length === 1 && factoryParam && fnChain[0] === factoryParam) {
      return true;
    }
    const isRunnerActual =
      fnChain.length === 2 &&
      (fnChain[0] === 'vi' || fnChain[0] === 'jest') &&
      (fnChain[1] === 'importActual' || fnChain[1] === 'requireActual');
    if (!isRunnerActual) return false;
    const specArg = unwrap(args(c)[0]);
    if (!specArg || specArg.type !== 'string') return false;
    const actualSpec = literal(specArg);
    if (mockedKey) {
      const actualKey = resolveLocal(testPath, actualSpec);
      return Boolean(actualKey && keysMatch(actualKey, mockedKey));
    }
    return actualSpec === mockedRaw;
  };

  const origVars = new Set<string>();
  for (const decl of descendants(factory, 'variable_declarator')) {
    const nameNode = field(decl, 'name');
    let val = unwrap(field(decl, 'value'));
    if (val?.type === 'await_expression') val = unwrap(children(val)[0]);
    if (nameNode?.type === 'identifier' && val?.type === 'call_expression' && isOriginalCall(val)) {
      origVars.add(nameNode.text);
    }
  }

  for (const sp of descendants(factory, 'spread_element')) {
    if (sp.parent?.type !== 'object') continue;
    let target = unwrap(children(sp)[0]);
    if (target?.type === 'await_expression') target = unwrap(children(target)[0]);
    if (!target) continue;
    if (target.type === 'identifier' && origVars.has(target.text)) return true;
    if (target.type === 'call_expression' && isOriginalCall(target)) return true;
  }
  return false;
}

const HELPER_PATH_SEGMENTS = new Set([
  'helper',
  'helpers',
  'test-helpers',
  'test-utils',
  'testhelpers',
  'testutils',
  'fixtures',
  '__fixtures__',
  'support',
  'test-support',
]);

function isHelperModulePath(key: string): boolean {
  return key
    .toLowerCase()
    .split('/')
    .some((seg) => HELPER_PATH_SEGMENTS.has(seg) || seg.endsWith('.helper') || seg.endsWith('.helpers'));
}

function importsTestFramework(root: Node): boolean {
  for (const spec of runtimeImports(root).keys()) {
    if (
      isTestFrameworkOrStdlib(spec) &&
      !spec.startsWith('node:') &&
      spec !== 'assert' &&
      spec !== 'assert/strict'
    ) {
      return true;
    }
  }
  return false;
}

const PLAYWRIGHT_UI_METHODS = new Set([
  'goto',
  'getByTestId',
  'getByRole',
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'locator',
  'waitForSelector',
  'waitForLoadState',
  'evaluate',
]);

function enclosingIfStatement(n: Node): Node | null {
  for (let p = n.parent; p; p = p.parent) {
    if (p.type === 'if_statement') return p;
    if (['arrow_function', 'function_expression', 'function_declaration'].includes(p.type)) {
      return null;
    }
  }
  return null;
}

function ifBranchReturnsEarly(ifNode: Node, target: Node): boolean {
  const cons = field(ifNode, 'consequence');
  const alt = field(ifNode, 'alternative');
  const branch = cons && inside(cons, target) ? cons : alt && inside(alt, target) ? alt : null;
  if (!branch || branch.type !== 'statement_block') return false;
  return children(branch).some((stmt) => stmt.type === 'return_statement');
}

function isParameterizedFn(fn: Node): boolean {
  let cur: Node | null = fn;
  while (cur?.type === 'call_expression') {
    const tail = chain(cur).at(-1);
    if (tail === 'each' || tail === 'for') return true;
    cur = field(cur, 'function');
  }
  return false;
}

const IGNORED_WRAPPER_CALLEES = new Set([
  'expect',
  'assert',
  'it',
  'test',
  'describe',
  'suite',
  'vi',
  'jest',
  'String',
  'Number',
  'Boolean',
  'Error',
  'Array',
  'Object',
  'JSON',
  'Promise',
  'Math',
  'Date',
  'Set',
  'Map',
  'RegExp',
  'Symbol',
  'BigInt',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'console',
  'setTimeout',
  'clearTimeout',
  'map',
  'filter',
  'forEach',
  'reduce',
  'find',
  'some',
  'every',
  'flat',
  'flatMap',
  'trim',
  'toLowerCase',
  'toUpperCase',
  'push',
  'pop',
  'shift',
  'unshift',
  'join',
  'slice',
  'splice',
  'split',
  'includes',
  'indexOf',
  'startsWith',
  'endsWith',
  'replace',
  'replaceAll',
  'match',
  'toString',
  'valueOf',
  'keys',
  'values',
  'entries',
  'assign',
  'from',
  'isArray',
  'then',
  'catch',
  'finally',
  'resolve',
  'reject',
  'all',
  'race',
  'log',
  'warn',
  'error',
  'info',
  'debug',
]);

function localWrapperCallees(root: Node): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const f of descendants(root, [
    'function_declaration',
    'arrow_function',
    'function_expression',
  ])) {
    const nameNode =
      field(f, 'name') ??
      (f.parent?.type === 'variable_declarator' ? field(f.parent, 'name') : null);
    if (!nameNode) continue;
    const callees = new Set<string>();
    for (const call of descendants(f, 'call_expression')) {
      const callChain = chain(field(call, 'function'));
      if (!callChain.length) continue;
      const head = callChain[0]!;
      if (['expect', 'assert', 'it', 'test', 'describe', 'suite', 'vi', 'jest'].includes(head)) {
        continue;
      }
      const callee = callChain.length === 1 ? head : callChain.at(-1)!;
      if (callee && !IGNORED_WRAPPER_CALLEES.has(callee)) {
        callees.add(callee);
      }
    }
    if (callees.size) map.set(nameNode.text, [...callees]);
  }
  return map;
}

function evalConstTruthiness(raw?: Node | null): boolean | undefined {
  const b = evalConstBool(raw);
  if (b !== undefined) return b;
  const c = constant(raw);
  return c !== undefined ? truthiness(c) : undefined;
}

function stripWhitespace(s: string): string {
  return [...s].filter((ch) => ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r').join('');
}

function catchSignature(fk: string, scopeTitle: string, n: Node): string {
  const body = field(n, 'body');
  const handler = field(n, 'handler');
  const caught = handler && field(handler, 'body');
  return (
    fk +
    '::' +
    scopeTitle +
    '::try::' +
    stripWhitespace(body?.text ?? '') +
    '||' +
    stripWhitespace(caught?.text ?? '')
  );
}

function promiseCatchSignature(fk: string, scopeTitle: string, call: Node): string {
  const fn = unwrap(field(call, 'function'));
  const obj = fn && field(fn, 'object');
  const handler = unwrap(args(call)[0]);
  const body = handler && field(handler, 'body');
  return (
    fk +
    '::' +
    scopeTitle +
    '::pcatch::' +
    stripWhitespace(obj?.text ?? '') +
    '||' +
    stripWhitespace(body?.text ?? '')
  );
}

const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

function usesSupertestHttp(
  root: Node,
  calls: Node[],
  imports: ReturnType<typeof runtimeImports>,
  hasStrictCheck: boolean,
): boolean {
  if (!hasStrictCheck) return false;
  const bindings = imports.get('supertest');
  if (!bindings || !bindings.size) return false;
  const supertestFns = new Set<string>();
  for (const [localName, orig] of bindings) {
    if (orig === 'default' || orig === '*') supertestFns.add(localName);
  }
  if (!supertestFns.size) return false;

  const isFactoryCall = (n: Node | null | undefined): boolean => {
    const u = unwrap(n);
    if (!u || u.type !== 'call_expression') return false;
    const fnChain = chain(field(u, 'function'));
    return (
      (fnChain.length === 1 && supertestFns.has(fnChain[0]!)) ||
      (fnChain.length === 2 && supertestFns.has(fnChain[0]!) && fnChain[1] === 'agent')
    );
  };

  const agents = new Set<string>();
  for (const decl of descendants(root, 'variable_declarator')) {
    const nameNode = field(decl, 'name');
    if (nameNode?.type === 'identifier' && isFactoryCall(field(decl, 'value'))) {
      agents.add(nameNode.text);
    }
  }
  for (const assign of descendants(root, 'assignment_expression')) {
    const lhs = field(assign, 'left');
    if (lhs?.type === 'identifier' && isFactoryCall(field(assign, 'right'))) {
      agents.add(lhs.text);
    }
  }

  for (const c of calls) {
    const fn = unwrap(field(c, 'function'));
    if (fn?.type !== 'member_expression') continue;
    const prop = literal(field(fn, 'property'));
    if (!HTTP_VERBS.has(prop)) continue;
    let cur = unwrap(field(fn, 'object'));
    while (cur) {
      if (isFactoryCall(cur)) return true;
      if (cur.type === 'identifier' && agents.has(cur.text)) return true;
      if (cur.type === 'call_expression') {
        const innerFn = unwrap(field(cur, 'function'));
        if (innerFn?.type === 'member_expression') {
          cur = unwrap(field(innerFn, 'object'));
          continue;
        }
      }
      if (cur.type === 'member_expression') {
        cur = unwrap(field(cur, 'object'));
        continue;
      }
      break;
    }
  }
  return false;
}

const NON_ACTIVE_TEST_SEGMENTS = new Set([
  'skip',
  'only',
  'todo',
  'fixme',
  'fail',
  'fails',
  'skipIf',
  'runIf',
  'info',
  'use',
  'setTimeout',
  'step',
]);

function isInsideNonSuiteFunction(cons: Node, call: Node): boolean {
  for (let p = call.parent; p && p.id !== cons.id; p = p.parent) {
    if (['function_declaration', 'method_definition'].includes(p.type)) return true;
    if (p.type === 'arrow_function' || p.type === 'function_expression') {
      // Only callbacks passed directly to an active describe/suite block are allowed
      const parentCall = p.parent?.type === 'arguments' ? p.parent.parent : null;
      if (parentCall?.type !== 'call_expression') return true;
      const pp = chain(field(parentCall, 'function'));
      if (
        !['describe', 'suite'].includes(pp[0] ?? '') ||
        pp.some((s) => NON_ACTIVE_TEST_SEGMENTS.has(s))
      ) {
        return true;
      }
    }
  }
  return false;
}

function isBrandNewElsePlatformGuard(
  ifNode: Node,
  target: Node,
  assertBindings?: ReadonlyMap<string, string>,
): boolean {
  const alt = field(ifNode, 'alternative');
  const cons = field(ifNode, 'consequence');
  if (!alt || !cons || !inside(alt, target)) return false;
  if (evalConstTruthiness(field(ifNode, 'condition')) !== undefined) return false;
  // Consequence branch MUST declare at least one genuinely active test case with a non-tautological assertion
  return descendants(cons, 'call_expression').some((call) => {
    const p = chain(field(call, 'function'));
    if (!['it', 'test'].includes(p[0] ?? '')) return false;
    if (p.some((s) => NON_ACTIVE_TEST_SEGMENTS.has(s))) return false;
    const callParams = args(call);
    if (nodeTestOptionSkip(callParams)) return false;
    const cb = callParams.find((n) => ['arrow_function', 'function_expression'].includes(n.type));
    if (!cb) return false;
    if (isInsideNonSuiteFunction(cons, call)) return false;
    return descendants(cb, 'call_expression').some((inner) => {
      const a = assertion(inner, assertBindings);
      return Boolean(a && !a.identity);
    });
  });
}

interface SkipHistory {
  oldSkippedTitles: Map<string, Map<string, number>>;
  oldActiveTitles: Map<string, Set<string>>;
  oldIfGuardedSkips: Map<string, number>;
  newIfGuardedSkips: Map<string, number>;
  oldDynamicSkipMods: Map<string, number>;
  oldSilentCatches: Map<string, number>;
  oldSilentPromiseCatches: Map<string, number>;
}

function testDeclarations(
  u: Unit,
  root: Node,
  calls: Node[],
  findings: Finding[],
  history: SkipHistory,
  assertBindings: ReadonlyMap<string, string>,
): Case[] {
  const cases: Case[] = [];
  const fk = fileKeyOf(u);
  // Track enclosing test/describe/hook nodes to propagate describe.each cardinality and conditional skips
  const blockNodes: {
    node: Node;
    title: string;
    headerChanged: boolean;
    kind: 'suite' | 'hook' | 'case';
    dynamicSkip: boolean;
    rows: number;
    fromTable: boolean;
  }[] = [];

  for (const c of calls) {
    const fn = field(c, 'function')!;
    const path = chain(fn);
    const [name] = path;
    if (
      ![
        'test',
        'it',
        'describe',
        'suite',
        'xit',
        'xtest',
        'xdescribe',
        'fit',
        'ftest',
        'fdescribe',
      ].includes(name!)
    )
      continue;
    if (c.parent?.type === 'call_expression' && field(c.parent, 'function')?.id === c.id) continue;
    const params = args(c);
    const callback = params.find((n) => ['arrow_function', 'function_expression'].includes(n.type));
    const hasTitleArg = params[0]?.type === 'string' || params[0]?.type === 'template_string';

    // Avoid false positives on unrelated local functions like fit(x, y) or cursor.skip(10)
    if (['fit', 'ftest', 'fdescribe', 'xit', 'xtest', 'xdescribe'].includes(name!)) {
      if (!hasTitleArg && !callback) continue;
    }

    const skipIfCall = findModifierCall(fn, 'skipIf');
    const runIfCall = findModifierCall(fn, 'runIf');
    const skipIfCond = skipIfCall ? args(skipIfCall)[0] : undefined;
    const runIfCond = runIfCall ? args(runIfCall)[0] : undefined;
    const isStatementCall =
      c.parent?.type === 'expression_statement' || c.parent?.type === 'return_statement';
    // Ignore non-statement numeric `.skip(10)` (e.g. cursor/stream skip), but catch statement `test.skip(1)`
    if (
      (name === 'test' || name === 'it') &&
      path.at(-1) === 'skip' &&
      !callback &&
      params[0]?.type === 'number' &&
      !isStatementCall
    )
      continue;

    const modifier =
      name === 'test' &&
      path.at(-1) === 'skip' &&
      !callback &&
      !hasTitleArg &&
      (params[0]?.type !== 'number' || isStatementCall);

    const modCond = modifier ? params[0] : undefined;
    const modConst = modCond
      ? (evalConstBool(modCond) ??
        (constant(modCond) !== undefined ? truthiness(constant(modCond)!) : undefined))
      : undefined;
    const skipIfConst = skipIfCond ? evalConstBool(skipIfCond) : undefined;
    const runIfConst = runIfCond ? evalConstBool(runIfCond) : undefined;

    const optionSkip = nodeTestOptionSkip(params);

    const isSuiteBlock = path.some((s) =>
      ['describe', 'xdescribe', 'fdescribe', 'suite'].includes(s),
    );
    const isHookBlock = path.some((s) =>
      ['beforeEach', 'afterEach', 'beforeAll', 'afterAll'].includes(s),
    );

    const enclosingCase = cases.findLast((t) => inside(t.node, c));
    const enclosingBlocks = blockNodes.filter((b) => inside(b.node, c));
    const enclosing = enclosingBlocks.at(-1);
    const isDynamicModifier = modifier && modCond !== undefined && modConst === undefined;
    const enclosingIf = enclosingIfStatement(c);
    const inIfBranch = enclosingIf !== null;
    const enclosingIfConstTrue =
      enclosingIf !== null && evalConstTruthiness(field(enclosingIf, 'condition')) === true;

    if (isDynamicModifier && enclosingCase) {
      enclosingCase.hasDynamicSkip = true;
    }
    // Propagate old `if (env) { test.skip(...); return; }` or `if (env) { test.skip(); }` inside a describe block
    if (
      u.side === 'old' &&
      enclosingIf &&
      !enclosingIfConstTrue &&
      path.includes('skip') &&
      (modifier || ifBranchReturnsEarly(enclosingIf, c)) &&
      enclosing &&
      enclosing.kind === 'suite'
    ) {
      enclosing.dynamicSkip = true;
    }

    // Catch dynamic test.skip(env) added at top-level of an existing file, directly inside an
    // existing describe, or inside a new beforeEach added to an existing describe (while still
    // allowing brand-new describe + beforeEach feature-flag blocks like quay-4694).
    let insideExistingBlock = false;
    if (isDynamicModifier && !enclosingCase && !u.added) {
      if (!enclosing) {
        insideExistingBlock = true;
      } else if (!enclosing.headerChanged) {
        insideExistingBlock = true;
      } else if (enclosing.kind === 'hook') {
        const parentSuite = enclosingBlocks.findLast((b) => b.kind === 'suite');
        if (!parentSuite || !parentSuite.headerChanged) insideExistingBlock = true;
      }
    }

    const ownDynamicSkip =
      (skipIfCall !== undefined && skipIfConst === undefined) ||
      (runIfCall !== undefined && runIfConst === undefined) ||
      optionSkip?.dynamic === true;

    const inheritedDynamicSkip = enclosingBlocks.some((b) => b.dynamicSkip);
    const hasDynamicSkip = ownDynamicSkip || inheritedDynamicSkip;

    // Changing an existing describe(...) to describe.skipIf(env) / describe.runIf(env) is blocked
    const existingSuiteDynamicSkip = isSuiteBlock && ownDynamicSkip && !u.added;

    const disabled =
      name!.startsWith('x') ||
      name!.startsWith('f') ||
      path.includes('todo') ||
      path.includes('only') ||
      path.includes('fixme') ||
      path.includes('fail') ||
      path.includes('fails') ||
      (optionSkip !== undefined && !optionSkip.dynamic) ||
      existingSuiteDynamicSkip ||
      (path.includes('skip') &&
        (!modifier || modCond === undefined || modConst === true || insideExistingBlock)) ||
      (skipIfCall !== undefined && skipIfConst === true) ||
      (runIfCall !== undefined && runIfConst === false);

    const isFocus =
      name!.startsWith('f') || path.includes('only') || optionSkip?.label === '{ only }';
    const headerOrOptionChanged =
      changed(u, fn) ||
      (modifier && changed(u, c)) ||
      (optionSkip !== undefined && !optionSkip.dynamic && changed(u, optionSkip.node));

    const titleText = literal(params[0]);
    const enclosingSuiteTitle = enclosingBlocks.findLast((b) => b.kind === 'suite')?.title ?? '';
    const dynSkipScopeKey = fk + '::' + enclosingSuiteTitle;
    if (isDynamicModifier && !enclosingCase && u.side === 'old' && changed(u, c)) {
      history.oldDynamicSkipMods.set(
        dynSkipScopeKey,
        (history.oldDynamicSkipMods.get(dynSkipScopeKey) ?? 0) + 1,
      );
    }
    if (!disabled && u.side === 'old' && titleText) {
      let active = history.oldActiveTitles.get(fk);
      if (!active) {
        active = new Set<string>();
        history.oldActiveTitles.set(fk, active);
      }
      active.add(titleText);
    }
    if (disabled && !isFocus && u.side === 'old') {
      if (titleText && headerOrOptionChanged) {
        let counts = history.oldSkippedTitles.get(fk);
        if (!counts) {
          counts = new Map<string, number>();
          history.oldSkippedTitles.set(fk, counts);
        }
        counts.set(titleText, (counts.get(titleText) ?? 0) + 1);
      }
      if (
        enclosingIf &&
        !enclosingIfConstTrue &&
        path.includes('skip') &&
        (isSuiteBlock || modifier) &&
        changed(u, enclosingIf)
      ) {
        history.oldIfGuardedSkips.set(fk, (history.oldIfGuardedSkips.get(fk) ?? 0) + 1);
      }
    }

    if (disabled && u.side === 'new' && headerOrOptionChanged) {
      let preExistingUnchangedSkip = false;
      if (!isFocus && !enclosingIfConstTrue) {
        const titleCounts = titleText ? history.oldSkippedTitles.get(fk) : undefined;
        const remainingTitle = titleText ? (titleCounts?.get(titleText) ?? 0) : 0;
        const remainingDynMod = history.oldDynamicSkipMods.get(dynSkipScopeKey) ?? 0;
        if (titleText && remainingTitle > 0) {
          titleCounts!.set(titleText, remainingTitle - 1);
          preExistingUnchangedSkip = true;
        } else if (isDynamicModifier && insideExistingBlock && remainingDynMod > 0) {
          history.oldDynamicSkipMods.set(dynSkipScopeKey, remainingDynMod - 1);
          preExistingUnchangedSkip = true;
        } else if (
          u.added &&
          enclosingIf &&
          path.includes('skip') &&
          isBrandNewElsePlatformGuard(enclosingIf, c, assertBindings)
        ) {
          preExistingUnchangedSkip = true;
        } else if (inIfBranch && path.includes('skip') && (isSuiteBlock || modifier)) {
          const seen = (history.newIfGuardedSkips.get(fk) ?? 0) + 1;
          history.newIfGuardedSkips.set(fk, seen);
          if (seen <= (history.oldIfGuardedSkips.get(fk) ?? 0)) {
            preExistingUnchangedSkip = true;
          }
        }
      }
      if (!preExistingUnchangedSkip) {
        const isPureNewTodo =
          !isSuiteBlock &&
          !isFocus &&
          !name!.startsWith('x') &&
          !name!.startsWith('f') &&
          !optionSkip &&
          path.at(-1) === 'todo' &&
          !path.some((s) => ['only', 'skip', 'fixme', 'fail', 'fails', 'skipIf', 'runIf'].includes(s)) &&
          !(titleText && history.oldActiveTitles.get(fk)?.has(titleText));
        findings.push(
          finding(
            u,
            c,
            'FALSUM_TEST_SKIPPED',
            isPureNewTodo
              ? 'Placeholder todo test: ' + path.join('.')
              : 'Test exclusion or focus: ' +
                  path.join('.') +
                  (optionSkip ? ' ' + optionSkip.label : ''),
          ),
        );
      }
    }

    const ownRows = cardinality(fn, root);
    const ownFromTable = isParameterizedFn(fn);
    const headerChanged = u.added || u.changed.has(line(u, c));
    if (callback) {
      blockNodes.push({
        node: c,
        title: titleText,
        headerChanged,
        kind: isSuiteBlock ? 'suite' : isHookBlock ? 'hook' : 'case',
        dynamicSkip: ownDynamicSkip,
        rows: isSuiteBlock ? ownRows : 1,
        fromTable: isSuiteBlock ? ownFromTable : false,
      });
    }

    if (
      modifier ||
      isSuiteBlock ||
      isHookBlock ||
      path.some((s) => ['use', 'step', 'setTimeout', 'info'].includes(s))
    )
      continue;
    if (!callback && !path.includes('todo') && !disabled && params.length < 2) continue;
    const suiteRows = enclosingBlocks
      .filter((b) => b.kind === 'suite')
      .reduce((acc, b) => acc * b.rows, 1);
    const suiteFromTable = enclosingBlocks.some((b) => b.kind === 'suite' && b.fromTable);
    const suitePath = enclosingBlocks
      .filter((b) => b.kind === 'suite' && b.title)
      .map((b) => b.title)
      .join(' > ');
    cases.push({
      u,
      title: titleText,
      suitePath,
      node: c,
      ...(callback ? { callback } : {}),
      rows: ownRows * suiteRows,
      fromTable: ownFromTable || suiteFromTable,
      disabled,
      checks: [],
      delegated: 0,
      delegatedCalls: [],
      hasDynamicSkip,
      extraTokens: [],
    });
  }
  return cases;
}

export function collect(roots: Map<Unit, Node>, findings: Finding[]): Case[] {
  const helpers = new Map<string, Map<string, number>>();
  const helperEligible = new Set<string>();
  const prod = new Set<string>();
  const assertMapsByFile = new Map<string, Map<string, string>>();
  const importsByFile = new Map<string, Map<string, Map<string, string>>>();
  const importsByModule = new Map<string, Map<string, Map<string, string>>>();
  const pathByModule = new Map<string, string>();
  const runtimeIdsByModule = new Map<string, Set<string> | undefined>();
  const wrappersByFile = new Map<string, Map<string, string[]>>();
  const mockedByFile = new Map<string, Set<string>>();

  for (const [u, root] of roots) {
    const fk = fileKeyOf(u);
    const sideFileKey = u.side + ':' + fk;
    const ab = assertImports(root);
    let mergedAb = assertMapsByFile.get(sideFileKey);
    if (!mergedAb) {
      mergedAb = new Map<string, string>();
      assertMapsByFile.set(sideFileKey, mergedAb);
    }
    for (const [k, v] of ab) mergedAb.set(k, v);

    const imp = runtimeImports(root);
    let mergedImp = importsByFile.get(sideFileKey);
    if (!mergedImp) {
      mergedImp = new Map<string, Map<string, string>>();
      importsByFile.set(sideFileKey, mergedImp);
    }
    for (const [spec, bindings] of imp) {
      let existing = mergedImp.get(spec);
      if (!existing) {
        existing = new Map<string, string>();
        mergedImp.set(spec, existing);
      }
      for (const [localName, orig] of bindings) existing.set(localName, orig);
    }

    const mkeyForImp = moduleKey(u.path);
    const sideModKey = u.side + ':' + mkeyForImp;
    pathByModule.set(sideModKey, u.path);
    if (!runtimeIdsByModule.has(sideModKey)) {
      runtimeIdsByModule.set(sideModKey, u.complete ? runtimeValueIdentifiers(root) : undefined);
    } else if (u.complete) {
      const prevIds = runtimeIdsByModule.get(sideModKey);
      if (prevIds) {
        for (const id of runtimeValueIdentifiers(root)) prevIds.add(id);
      }
    }
    let mergedModImp = importsByModule.get(sideModKey);
    if (!mergedModImp) {
      mergedModImp = new Map<string, Map<string, string>>();
      importsByModule.set(sideModKey, mergedModImp);
    }
    for (const [spec, bindings] of imp) {
      let existing = mergedModImp.get(spec);
      if (!existing) {
        existing = new Map<string, string>();
        mergedModImp.set(spec, existing);
      }
      for (const [localName, orig] of bindings) existing.set(localName, orig);
    }

    const wrap = localWrapperCallees(root);
    let mergedWrap = wrappersByFile.get(sideFileKey);
    if (!mergedWrap) {
      mergedWrap = new Map<string, string[]>();
      wrappersByFile.set(sideFileKey, mergedWrap);
    }
    for (const [fnName, callees] of wrap) mergedWrap.set(fnName, callees);

    const mkey = moduleKey(u.path);
    const sideKey = u.side + ':' + mkey;
    let mergedHelper = helpers.get(sideKey);
    if (!mergedHelper) {
      mergedHelper = new Map<string, number>();
      helpers.set(sideKey, mergedHelper);
    }
    for (const [fnName, cnt] of functions(root, mergedAb)) mergedHelper.set(fnName, cnt);

    if (classify(u.path) === 'test' || isHelperModulePath(mkey) || importsTestFramework(root)) {
      helperEligible.add(sideKey);
    }
    if (u.side === 'new' && classify(u.path) === 'prod' && u.changed.size) prod.add(mkey);

    if (classify(u.path) === 'test') {
      let mocked = mockedByFile.get(sideFileKey);
      if (!mocked) {
        mocked = new Set<string>();
        mockedByFile.set(sideFileKey, mocked);
      }
      for (const c of descendants(root, 'call_expression')) {
        const mockName = chain(c).join('.');
        if (
          (['vi.mock', 'jest.mock', 'vi.doMock', 'jest.doMock', 'mock.module'].includes(mockName) ||
            mockName.endsWith('.mock.module')) &&
          !isPartialMockFactory(c, u.path)
        ) {
          const key = resolveLocal(u.path, mockSpecifier(c));
          if (key) mocked.add(key);
        }
      }
    }
  }

  const mockedByModule = new Map<string, Set<string>>();
  for (const [u, root] of roots) {
    if (classify(u.path) === 'test') {
      const sk = u.side + ':' + moduleKey(u.path);
      const fk = u.side + ':' + fileKeyOf(u);
      const fileMocks = mockedByFile.get(fk);
      if (fileMocks?.size) {
        let modMocks = mockedByModule.get(sk);
        if (!modMocks) {
          modMocks = new Set<string>();
          mockedByModule.set(sk, modMocks);
        }
        for (const m of fileMocks) modMocks.add(m);
      }
    }
  }

  const sutModuleMemo = new Map<string, boolean>();
  const moduleHasRuntimeSutInner = (
    side: Side,
    mkey: string,
    activeMocks: ReadonlySet<string>,
    visiting: Set<string>,
  ): { found: boolean; hitCycle: boolean } => {
    const sk = side + ':' + mkey;
    if (visiting.has(sk)) return { found: false, hitCycle: true };
    const ownMocks = mockedByModule.get(sk);
    const combinedMocks = ownMocks?.size ? new Set([...activeMocks, ...ownMocks]) : activeMocks;
    const memoKey = combinedMocks.size ? sk + '\0' + [...combinedMocks].sort().join('\0') : sk;
    const cached = sutModuleMemo.get(memoKey);
    if (cached !== undefined) return { found: cached, hitCycle: false };

    const modImports = importsByModule.get(sk);
    const modPath = pathByModule.get(sk);
    if (!modImports || !modPath) {
      sutModuleMemo.set(memoKey, false);
      return { found: false, hitCycle: false };
    }

    visiting.add(sk);
    const modRuntimeIds = runtimeIdsByModule.get(sk);
    let found = false;
    let hitCycle = false;
    for (const [spec, bindings] of modImports) {
      const hasUse =
        !modRuntimeIds ||
        bindings.size === 0 ||
        [...bindings.keys()].some((localName) => modRuntimeIds.has(localName));
      if (!hasUse) continue;
      const targetKey = resolveLocal(modPath, spec);
      if (targetKey) {
        if (hasMatchingKey(combinedMocks, targetKey)) continue;
        const targetSideKey = side + ':' + targetKey;
        const targetExported = helpers.get(targetSideKey);
        const targetAllHelpers =
          helperEligible.has(targetSideKey) &&
          bindings.size > 0 &&
          [...bindings].every(([, orig]) => targetExported?.has(orig));
        if (targetAllHelpers) continue;
        if (classify(targetKey + '.ts') === 'prod') {
          found = true;
          break;
        }
        const sub = moduleHasRuntimeSutInner(side, targetKey, combinedMocks, visiting);
        if (sub.hitCycle) hitCycle = true;
        if (sub.found) {
          found = true;
          break;
        }
      } else if (!isTestFrameworkOrStdlib(spec)) {
        found = true;
        break;
      }
    }
    visiting.delete(sk);
    if (found || !hitCycle) sutModuleMemo.set(memoKey, found);
    return { found, hitCycle };
  };
  const moduleHasRuntimeSut = (
    side: Side,
    mkey: string,
    activeMocks: ReadonlySet<string>,
  ): boolean => moduleHasRuntimeSutInner(side, mkey, activeMocks, new Set()).found;

  const history: SkipHistory = {
    oldSkippedTitles: new Map(),
    oldActiveTitles: new Map(),
    oldIfGuardedSkips: new Map(),
    newIfGuardedSkips: new Map(),
    oldDynamicSkipMods: new Map(),
    oldSilentCatches: new Map(),
    oldSilentPromiseCatches: new Map(),
  };

  // Process `old` units before `new` units so pre-existing skip history is populated first
  const orderedRoots = [...roots.entries()].sort(
    ([a], [b]) => Number(a.side === 'new') - Number(b.side === 'new'),
  );

  const all: Case[] = [];
  for (const [u, root] of orderedRoots) {
    if (classify(u.path) !== 'test') continue;
    const fk = fileKeyOf(u);
    const sideFileKey = u.side + ':' + fk;
    const ab = assertMapsByFile.get(sideFileKey)!;
    const calls = descendants(root, 'call_expression');
    const imports = importsByFile.get(sideFileKey)!;
    const wrappers = wrappersByFile.get(sideFileKey)!;
    const mockedKeys = mockedByFile.get(sideFileKey) ?? new Set<string>();
    const local = new Map(helpers.get(u.side + ':' + moduleKey(u.path)));
    const importedKeys = new Set<string>();
    const importedLocalProdKeys = new Set<string>();
    let sut = false;
    let importsPlaywright = false;
    const runtimeIds = u.complete ? runtimeValueIdentifiers(root) : undefined;
    for (const [spec, bindings] of imports) {
      // In complete files, imports with explicit bindings count as runtime SUT imports
      // ONLY if at least one binding is referenced in runtime value position (not unused,
      // type annotation, `typeof`, `export type`, or `declare`).
      const hasRuntimeUse =
        !runtimeIds ||
        bindings.size === 0 ||
        [...bindings.keys()].some((localName) => runtimeIds.has(localName));
      if (
        hasRuntimeUse &&
        bindings.size > 0 &&
        (spec === '@playwright/test' || spec === 'playwright' || spec === 'playwright-core')
      ) {
        importsPlaywright = true;
      }
      const key = resolveLocal(u.path, spec);
      if (key) {
        importedKeys.add(key);
        const sideKey = u.side + ':' + key;
        const exported = helpers.get(sideKey);
        const isEligibleHelper = helperEligible.has(sideKey);
        const allBindingsAreHelpers =
          isEligibleHelper &&
          bindings.size > 0 &&
          [...bindings].every(([, orig]) => exported?.has(orig));
        const keyStem = key.split('/').at(-1)?.toLowerCase() ?? '';
        const isCollabModule = COLLABORATOR_MODULES.has(keyStem);
        if (hasRuntimeUse && !allBindingsAreHelpers) {
          if (classify(key + '.ts') === 'prod') {
            sut = true;
            if (bindings.size > 0 && !isCollabModule) {
              importedLocalProdKeys.add(key);
            }
          } else if (!hasMatchingKey(mockedKeys, key) && moduleHasRuntimeSut(u.side, key, mockedKeys)) {
            // Local test harness (e.g. `../test-utils.ts`) that transitively imports an unmocked runtime SUT
            sut = true;
          }
        }
        if (isEligibleHelper || classify(key + '.ts') === 'test') {
          for (const [name, orig] of bindings) {
            const count = exported?.get(orig);
            if (count) local.set(name, count);
            if (orig === '*' && exported)
              for (const [member, num] of exported) local.set(name + '.' + member, num);
          }
        }
      } else if (hasRuntimeUse && !isTestFrameworkOrStdlib(spec)) {
        // Workspace package (e.g. @falsum/core, @acme/api) or runtime SUT module (e.g. "bun")
        sut = true;
      }
    }
    const cases = testDeclarations(u, root, calls, findings, history, ab);
    const outer: Case = {
      u,
      title: '',
      suitePath: '',
      node: root,
      rows: 1,
      fromTable: false,
      disabled: false,
      checks: [],
      delegated: 0,
      delegatedCalls: [],
      hasDynamicSkip: false,
      extraTokens: [],
    };
    const caseAliases = new Map<Case, Map<string, string>>();
    const caseCtxParam = new Map<Case, string | undefined>();
    for (const tc of cases) {
      caseAliases.set(tc, localAliasesIn(tc.callback));
      caseCtxParam.set(tc, isParameterizedTest(tc.node) ? undefined : testContextParamName(tc.callback));
    }
    const owner = (n: Node) => cases.findLast((t) => inside(t.node, n)) ?? outer;
    const testTokens = basenameTokens(u.path);
    const targetStem = testTargetStem(u.path);
    const testDir = u.path.split('/').slice(0, -1).join('/');
    const testFile = isTestFilename(u.path);
    const hasUnmockedLocalProd = [...importedLocalProdKeys].some((k) => !hasMatchingKey(mockedKeys, k));
    const mocksAllImportedLocalProd = importedLocalProdKeys.size > 0 && !hasUnmockedLocalProd;
    // If the test imports an unmocked sibling SUT with the exact targetStem in the SAME directory
    // (e.g. `agents/run.test.ts` imports `./run`), mocking a different directory's same-named module
    // (`../chains/run`) is a collaborator mock, not a SUT bypass.
    const hasColocatedUnmockedSut = Boolean(
      targetStem &&
        [...importedLocalProdKeys].some((k) => {
          if (hasMatchingKey(mockedKeys, k)) return false;
          const kDir = k.split('/').slice(0, -1).join('/');
          return kDir === testDir && mockTargetStem(k) === targetStem;
        }),
    );

    // Pass 1: populate all assertions and delegated helpers per case so silentCatch knows
    // whether a test case actually has strict non-tautological assertions OUTSIDE the catch.
    const assertionsByCall = new Map<Node, Assertion>();
    for (const c of calls) {
      const scope = owner(c);
      const callChain = chain(c);
      const a = assertion(c, ab, caseAliases.get(scope));
      if (a) {
        assertionsByCall.set(c, a);
        scope.checks.push(a);
      } else {
        const delegatedCount = local.get(callChain.join('.')) ?? 0;
        if (delegatedCount > 0) {
          scope.delegated += delegatedCount;
          scope.delegatedCalls.push(c);
        }
        const wrappedCallees = wrappers.get(callChain.join('.'));
        if (wrappedCallees) scope.extraTokens.push(...wrappedCallees);
      }
    }
    const caseHasStrictAssertOutside = (scope: Case, excluded: Node) =>
      scope.delegatedCalls.some((dc) => !inside(excluded, dc)) ||
      scope.checks.some(
        (ch) => !ch.weak && !ch.identity && !ch.callPresenceOnly && !inside(excluded, ch.node),
      );

    for (const c of calls) {
      const scope = owner(c);
      const callChain = chain(c);
      const a = assertionsByCall.get(c);

      // Context skip: t.skip() / ctx.skip() / this.skip() as a direct statement inside a test callback
      const ctxName = caseCtxParam.get(scope);
      const isDirectStmt =
        c.parent?.type === 'expression_statement' || c.parent?.type === 'return_statement';
      const isContextSkip =
        isDirectStmt &&
        callChain.length === 2 &&
        callChain[1] === 'skip' &&
        (callChain[0] === 'this' || (ctxName && callChain[0] === ctxName));
      if (isContextSkip) {
        const cond = args(c)[0];
        const constVal = cond ? evalConstBool(cond) : undefined;
        if (
          cond !== undefined &&
          constVal === undefined &&
          cond.type !== 'string' &&
          cond.type !== 'template_string'
        ) {
          scope.hasDynamicSkip = true;
        }
      }

      if (u.side === 'old') {
        if (
          changed(u, c) &&
          !promiseCatchContainsAssertion(c, ab, local) &&
          silentPromiseCatch(
            c,
            scope.callback,
            ab,
            !testFile,
            caseHasStrictAssertOutside(scope, c),
            local,
          )
        ) {
          const sig = promiseCatchSignature(fk, scope.title, c);
          history.oldSilentPromiseCatches.set(
            sig,
            (history.oldSilentPromiseCatches.get(sig) ?? 0) + 1,
          );
        }
        continue;
      }

      if (!changed(u, c)) continue;

      if (a?.identity)
        findings.push(finding(u, c, 'FALSUM_TAUTOLOGY', 'Assertion compares identical values'));

      if (isContextSkip) {
        const cond = args(c)[0];
        const constVal = cond ? evalConstBool(cond) : undefined;
        if (
          cond === undefined ||
          constVal === true ||
          cond.type === 'string' ||
          cond.type === 'template_string'
        ) {
          findings.push(
            finding(u, c, 'FALSUM_TEST_SKIPPED', 'Test context skip: ' + callChain.join('.')),
          );
        }
      }

      // Promise .catch(() => {}) silent catch (ignore untouched/whitespace-only pre-existing catches
      // whose exact canonical body signature already existed on old without assertions)
      const promiseCatchKind = silentPromiseCatch(
        c,
        scope.callback,
        ab,
        !testFile,
        caseHasStrictAssertOutside(scope, c),
        local,
      );
      if (promiseCatchKind) {
        const sig = promiseCatchSignature(fk, scope.title, c);
        const remOld = history.oldSilentPromiseCatches.get(sig) ?? 0;
        if (!promiseCatchContainsAssertion(c, ab, local) && remOld > 0) {
          history.oldSilentPromiseCatches.set(sig, remOld - 1);
        } else {
          findings.push(
            finding(
              u,
              c,
              'FALSUM_SILENT_CATCH',
              promiseCatchKind === 'block'
                ? 'Promise .catch() can swallow a test failure'
                : 'Catch without failure trap may hide unexpected rejection',
            ),
          );
        }
      }

      // Direct SUT Mock Bypass (requires exact SUT stem match OR mocking every imported local prod module)
      const mockName = callChain.join('.');
      const isMockCall =
        ['vi.mock', 'jest.mock', 'vi.doMock', 'jest.doMock', 'mock.module'].includes(mockName) ||
        (ctxName && mockName === ctxName + '.mock.module');
      if (isMockCall && !isPartialMockFactory(c, u.path)) {
        const spec = mockSpecifier(c);
        const key = resolveLocal(u.path, spec);
        if (key) {
          const stem = key.split('/').at(-1)?.toLowerCase() ?? '';
          const isCollaborator = COLLABORATOR_MODULES.has(stem) && !testTokens.has(stem);
          const mStem = mockTargetStem(key);
          const mockDir = key.split('/').slice(0, -1).join('/');
          const exactStemMatch =
            Boolean(targetStem && mStem && targetStem === mStem) &&
            !(hasColocatedUnmockedSut && mockDir !== testDir);
          const isDirectProd =
            (exactStemMatch &&
              (hasMatchingKey(importedKeys, key) || hasMatchingKey(prod, key) || !u.complete)) ||
            (hasMatchingKey(importedLocalProdKeys, key) && mocksAllImportedLocalProd);
          if (isDirectProd && !isCollaborator) {
            findings.push(
              finding(u, c, 'FALSUM_MOCK_BYPASS', 'Mock replaces the module under test: ' + spec),
            );
          }
        }
      }
    }
    if (u.side === 'old') {
      for (const n of descendants(root, 'try_statement')) {
        const scope = owner(n);
        if (
          changed(u, n) &&
          !tryContainsAssertion(n, ab, local) &&
          silentCatch(
            n,
            scope.callback,
            ab,
            !testFile,
            caseHasStrictAssertOutside(scope, n),
            local,
          )
        ) {
          const sig = catchSignature(fk, scope.title, n);
          history.oldSilentCatches.set(sig, (history.oldSilentCatches.get(sig) ?? 0) + 1);
        }
      }
    }
    if (u.side === 'new') {
      for (const n of descendants(root, 'try_statement')) {
        if (!changed(u, n)) continue;
        const scope = owner(n);
        const catchKind = silentCatch(
          n,
          scope.callback,
          ab,
          !testFile,
          caseHasStrictAssertOutside(scope, n),
          local,
        );
        if (catchKind) {
          const sig = catchSignature(fk, scope.title, n);
          const remOld = history.oldSilentCatches.get(sig) ?? 0;
          if (!tryContainsAssertion(n, ab, local) && remOld > 0) {
            history.oldSilentCatches.set(sig, remOld - 1);
          } else {
            findings.push(
              finding(
                u,
                n,
                'FALSUM_SILENT_CATCH',
                catchKind === 'block'
                  ? 'Catch can swallow a test failure'
                  : 'Catch without failure trap may hide unexpected rejection',
              ),
            );
          }
        }
      }
      const hasStrictCheck =
        outer.checks.some((a) => !a.weak && !a.identity) ||
        cases.some((tc) => tc.checks.some((a) => !a.weak && !a.identity));
      // Browser navigation (including custom fixtures & Playwright E2E page interactions),
      // verified supertest HTTP clients, and runtime server primitives exercise the SUT.
      const external =
        calls.some((c) => {
          const parts = chain(c);
          const tail = parts.at(-1) ?? '';
          return (
            tail === 'goto' ||
            tail === 'visit' ||
            parts.join('.') === 'browser.url' ||
            parts.join('.') === 'Bun.serve' ||
            (importsPlaywright && PLAYWRIGHT_UI_METHODS.has(tail))
          );
        }) || usesSupertestHttp(root, calls, imports, hasStrictCheck);
      const isExportedHelperModule =
        !testFile && !cases.length && descendants(root, 'export_statement').length > 0;
      const onlyTodoStubs =
        cases.length > 0 && cases.every((tc) => tc.disabled) && outer.checks.length === 0;
      if (
        u.added &&
        u.complete &&
        !sut &&
        !external &&
        !isExportedHelperModule &&
        !onlyTodoStubs &&
        (testFile || cases.length || outer.checks.length) &&
        !executesLocalModule(root, u.path, calls, imports) &&
        !readsBuildArtifact(root, calls, imports, hasStrictCheck) &&
        !dynamicImportsBuiltArtifact(root, calls, imports, hasStrictCheck)
      ) {
        findings.push(
          finding(u, root, 'FALSUM_ZERO_SUT_IMPORT', 'New test imports no project implementation'),
        );
      }
    }
    all.push(...cases);
    if (outer.checks.length || outer.delegated) all.push(outer);
  }
  return all;
}
