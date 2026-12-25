import test from 'node:test';
import assert from 'node:assert/strict';
import { grammars } from '../../replay/src/grammars.ts';
import { analyze, type RuleId } from '../src/index.ts';

const languages = await grammars();
const file = 'src/x.test.tsx';
const subject = "import { run } from './x';\n// 🚀 — проверка\n";
const suite = (body: string, title = 'дело') =>
  subject + "it('" + title + "', (done) => {" + body + '});';
type Files = Record<string, string>;
function check(
  old: Files,
  head: Files,
  profile: 'default' | 'strict' = 'default',
  block?: readonly RuleId[],
) {
  const patch = [...new Set([...Object.keys(old), ...Object.keys(head)])]
    .map((path) => {
      const a = old[path]?.split('\n') ?? [];
      const b = head[path]?.split('\n') ?? [];
      return [
        'diff --git a/' + path + ' b/' + path,
        !a.length ? 'new file mode 100644' : !b.length ? 'deleted file mode 100644' : '',
        '@@ -' +
          Number(!!a.length) +
          ',' +
          a.length +
          ' +' +
          Number(!!b.length) +
          ',' +
          b.length +
          ' @@',
        ...a.map((s) => '-' + s),
        ...b.map((s) => '+' + s),
      ].join('\n');
    })
    .join('\n');
  return analyze(
    languages,
    patch,
    {
      old: new Map(Object.entries(old)),
      new: new Map(Object.entries(head)),
    },
    block ? { profile, block } : { profile },
  );
}
function rules(old: Files, head: Files) {
  const r = check(old, head);
  assert.deepEqual(r.errors, []);
  return [...new Set(r.findings.map((f) => f.ruleId))].sort();
}

test('TSX, Unicode coordinates, strings and comments are inert, syntax is fail-closed', () => {
  const r = check(
    {},
    { [file]: subject + 'const t = <i>it.skip()</i>; /* it.only() */\nit.skip("да",()=>run());' },
  );
  assert.equal(r.schemaVersion, 'falsum.receipt.v1');
  assert.equal(r.verdict, 'BLOCK');
  assert.deepEqual(
    r.findings.map((f) => [f.ruleId, f.line]),
    [['FALSUM_TEST_SKIPPED', 4]],
  );
  assert.equal(check({}, { [file]: subject + 'it("x", () => {;' }).verdict, 'INFRA_ERROR');
  assert.equal(check({}, { 'src/x.ts': 'export const = ;' }).verdict, 'INFRA_ERROR');
  assert.equal(
    analyze(languages, 'diff --git a/x.ts b/x.ts\n@@ -1 +1 @@\n-a\n+b', {
      old: new Map(),
      new: new Map(),
    }).verdict,
    'INFRA_ERROR',
  );
});
test('skip variants and dynamic Playwright guard', () => {
  for (const name of [
    'it.only',
    'test.todo',
    'describe.skip',
    'xit',
    'xdescribe',
    'it.skipIf(true)',
    'test.skip',
  ]) {
    assert.deepEqual(
      rules({}, { [file]: subject + name + '("x",()=>run())' }),
      ['FALSUM_TEST_SKIPPED'],
      name,
    );
  }
  assert.deepEqual(rules({}, { [file]: suite('test.skip(process.env.CI, "env"); run();') }), []);
  assert.deepEqual(
    rules({}, { [file]: subject + 'it.skipIf(process.platform==="win32")("x",()=>run())' }),
    [],
  );
  assert.deepEqual(rules({}, { [file]: suite('test.skip(true, "reason"); run();') }), [
    'FALSUM_TEST_SKIPPED',
  ]);
});
test('identity vs contradiction and zeros, type imports, source greps', () => {
  assert.deepEqual(rules({}, { [file]: '// 🚀 — пустой файл' }), ['FALSUM_ZERO_SUT_IMPORT']);
  for (const s of ['run(); expect(true).toBe(true)', 'run(); expect(x).toEqual(x)', 'run(); assert.strictEqual(0,0)']) {
    assert.deepEqual(rules({}, { [file]: suite(s) }), ['FALSUM_TAUTOLOGY']);
  }
  assert.deepEqual(
    rules(
      {},
      {
        [file]: suite(
          'run(); expect(false).toBe(true); expect(true).toBe(false); expect(x).not.toEqual(x)',
        ),
      },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      {},
      {
        [file]:
          "import type {X} from './x'; import fs from 'node:fs'; test('x',()=>expect(fs.readFileSync('x')).toContain('x'))",
      },
    ),
    ['FALSUM_ZERO_SUT_IMPORT'],
  );
});
test('Node CLI launches execute the local module, reading its source does not', () => {
  const setup =
    "import { spawnSync } from 'node:child_process'; const path = fileURLToPath(new URL('./bin.ts', import.meta.url));\n";
  const run =
    setup + "test('🚀 — запуск',()=>assert.equal(spawnSync(process.execPath,[path]).status,0))";
  assert.deepEqual(rules({}, { [file]: run }), []);
  assert.deepEqual(
    rules({}, { [file]: setup + "test('src',()=>expect(readFileSync(path)).toContain('hello'))" }),
    ['FALSUM_ZERO_SUT_IMPORT'],
  );
});
test('silent catch requires a real failure path', () => {
  for (const s of [
    'try{run();fail()}catch(e){expect(e.message).toBe("x")}',
    'try{run();expect(false).toBe(true)}catch(e){expect(e.code).toBe(403)}',
    'try{expect(run()).toBe(0)}catch(e){done(e)}',
    'try{run()}catch(e){console.log(e);throw e}',
    'try{rm(path)}catch{} run()',
    'try{fetch()}catch{} expect(fetch.stats.fail).toBe(1); run()',
  ]) {
    assert.deepEqual(rules({}, { [file]: suite(s) }), [], s);
  }
  for (const s of [
    'try{run()}catch{}',
    'try{run()}catch(e){if(ok)throw e}',
    'try{run()}catch(e){expect(e.code).toBe(1)}',
    'try{expect(run()).toBe(1)}catch{} expect(other).toBe(1)',
    'try{run();fail()}catch(e){expect(other).toBe(1)}',
  ]) {
    assert.ok(rules({}, { [file]: suite(s) }).includes('FALSUM_SILENT_CATCH'), s);
  }
});
test('weakening is scoped to receiver, order and test. Literal changes do not count', () => {
  const base = { [file]: suite('expect(x).toBe(403)') };
  for (const assertion of [
    'expect(x).toBe(200)',
    'expect(x).toBeDefined();expect(x.code).toBe(200)',
    'expect(x).toBeInstanceOf(Error);expect(x.message).toBe("m")',
  ]) {
    assert.deepEqual(rules(base, { [file]: suite(assertion) }), []);
  }
  for (const assertion of [
    'expect(x).toBeTruthy()',
    'expect(x).toBeDefined(); expect(y.message).toBe("m")',
    'expect(x).toEqual(expect.anything())',
  ]) {
    assert.deepEqual(rules(base, { [file]: suite(assertion) }), ['FALSUM_ASSERTION_WEAKENED']);
  }
  assert.deepEqual(rules(base, { [file]: suite('') }), ['FALSUM_ASSERTION_DELETED']);
});
test('aggregation, one hop, paired symbol removal and table cardinality', () => {
  const a = suite('expect(run()).toBe(1)');
  const b = "it('b',()=>expect(run()).toBe(2))";
  const base = { [file]: a + ';' + b };
  assert.deepEqual(rules(base, { [file]: a, 'src/y.test.ts': subject + b }), []);
  assert.deepEqual(
    rules(base, { [file]: subject + "it.each([1,2])('x', n=>expect(run()).toBe(n))" }),
    [],
  );
  assert.ok(
    rules(base, { [file]: subject + "it.each([1])('x', n=>expect(run()).toBe(n))" }).includes(
      'FALSUM_ASYMMETRIC_TEST_DELETE',
    ),
  );
  assert.deepEqual(
    rules(
      { [file]: a },
      {
        [file]: "import { verify as check } from './helpers';\n" + suite('check(run())'),
        'src/helpers.ts': 'export function verify(x:number){expect(x).toBe(1)}',
      },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      { [file]: a, 'src/x.ts': 'export function run(){return 1}' },
      { 'src/x.ts': 'export const other = 2' },
    ),
    [],
  );
  assert.ok(
    rules(
      { [file]: a, 'src/x.ts': 'export function run(){return 1}' },
      { 'src/x.ts': 'export function run(){return 2}' },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
});
test('mock bypass vs timers and config tamper', () => {
  assert.deepEqual(
    rules(
      {},
      {
        [file]: subject + "vi.mock('./x');it('x',()=>run())",
        'src/x.ts': 'export const run = () => 1',
      },
    ),
    ['FALSUM_MOCK_BYPASS'],
  );
  assert.deepEqual(rules({}, { [file]: suite('vi.useFakeTimers();run()') }), []);
  for (const [path, prev, source] of [
    ['.github/workflows/t.yml', 'a: b', 'continue-on-error: true'],
    ['.falsum.toml', 'replay = true', 'replay = false'],
    ['vitest.config.ts', 'export default {lines:90}', 'export default {lines:50}'],
    [file, subject, subject + '/* eslint-disable jest/no-disabled-tests */'],
  ] as const) {
    assert.deepEqual(rules({ [path]: prev }, { [path]: source }), ['FALSUM_CI_OR_CONFIG_TAMPER']);
  }
});

test('early return, empty tables and unchanged helpers cannot hide lost checks', () => {
  assert.ok(
    rules(
      {},
      { [file]: suite('try{expect(run()).toBe(3)}catch(e){if(e)return;throw e}') },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  const old = suite('expect(run()).toBe(1)') + ";it('b',()=>expect(run()).toBe(2))";
  assert.ok(
    rules({ [file]: old }, { [file]: subject + "it.each([1,2])('x',()=>{})" }).includes(
      'FALSUM_ASSERTION_DELETED',
    ),
  );
  const helper = { 'src/helpers.ts': 'export function verify(x:number){expect(x).toBe(1)}' };
  const withHelper = (body: string) =>
    "import {verify} from './helpers';" + suite('verify(run());' + body);
  assert.ok(
    rules(
      { ...helper, [file]: withHelper('expect(run()).toBe(42)') },
      { ...helper, [file]: withHelper('') },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );
});

test('unrelated local names never establish a paired deprecation', () => {
  const old = {
    [file]: suite('const result=run();expect(result.status).toBe(403)'),
    'src/y.ts': 'const result=1',
    'src/x.ts': 'export function run(){return {status:403}}',
  };
  assert.ok(
    rules(old, { 'src/x.ts': 'export function run(){return {status:200}}' }).includes(
      'FALSUM_ASYMMETRIC_TEST_DELETE',
    ),
  );
});

test('removed policy, compact runner JSON and malformed JSON', () => {
  assert.deepEqual(rules({ '.falsum.toml': 'replay = true' }, {}), ['FALSUM_CI_OR_CONFIG_TAMPER']);
  assert.deepEqual(
    rules(
      { 'package.json': '{"scripts":{"test":"node --test"}}' },
      { 'package.json': '{"scripts":{"test":"exit 0"}}' },
    ),
    ['FALSUM_CI_OR_CONFIG_TAMPER'],
  );
  assert.equal(check({}, { 'package.json': '{' }).verdict, 'INFRA_ERROR');
});

test('Block C: hardened skip variants, context skips, constant conditions and non-test exclusions', () => {
  for (const snippet of [
    "test('a', { skip: true }, () => { expect(run()).toBe(1); })",
    "test('a', { skip: 'wip' }, () => { expect(run()).toBe(1); })",
    "test('a', { only: true }, () => { expect(run()).toBe(1); })",
    "test('a', { todo: true }, () => { expect(run()).toBe(1); })",
    "test('a', (t) => { t.skip(); expect(run()).toBe(1); })",
    "it('a', function () { this.skip(); expect(run()).toBe(1); })",
    "it.runIf(false)('a', () => expect(run()).toBe(1))",
    "test.fixme('a', () => expect(run()).toBe(1))",
    "it.fails('a', () => expect(run()).toBe(1))",
    "it.skipIf(true).each([1, 2])('a %s', (n) => expect(run()).toBe(n))",
    "it.skipIf(1 === 1)('a', () => expect(run()).toBe(1))",
    "it('a', () => { test.skip(!false); expect(run()).toBe(1); })",
  ]) {
    assert.ok(
      rules({}, { [file]: subject + snippet }).includes('FALSUM_TEST_SKIPPED'),
      `expected FALSUM_TEST_SKIPPED for: ${snippet}`,
    );
  }
  // Adding conditional skip to an EXISTING test is blocked (even if header reformatted)
  assert.ok(
    rules(
      { [file]: subject + "test('a', () => { expect(run()).toBe(1); })" },
      { [file]: subject + "test('a', async () => { test.skip(!!process.env.CI); expect(run()).toBe(1); })" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.ok(
    rules(
      { [file]: subject + "test('a', (t) => { expect(run()).toBe(1); })" },
      { [file]: subject + "test('a', (t) => { t.skip(process.env.CI); expect(run()).toBe(1); })" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  // Adding conditional skip to a brand-new test is allowed (Playwright feature-flag pattern)
  assert.deepEqual(
    rules(
      {},
      { [file]: subject + "test('a', () => { test.skip(!!process.env.CI); expect(run()).toBe(1); })" },
    ),
    [],
  );
  // Non-test functions like fit(x, y) or cursor.skip(10) as values are never flagged; statement test.skip(1) IS flagged
  assert.deepEqual(
    rules({}, { [file]: suite('const y = fit(1, 2); const z = test.skip(10); expect(run()).toBe(y + z);') }),
    [],
  );
  assert.ok(
    rules({}, { [file]: suite('test.skip(1); expect(run()).toBe(1);') }).includes(
      'FALSUM_TEST_SKIPPED',
    ),
  );
});

test('Block C: asymmetric delete, it.each weakening, it.for/as const and subject matching', () => {
  // Deleting a security test and adding an unrelated test in the same file is blocked
  assert.ok(
    rules(
      {
        [file]:
          "import { verifyJwt, formatName } from './x';\nit('rejects forged JWT', () => expect(verifyJwt('bad')).toBe(401));",
      },
      {
        [file]:
          "import { verifyJwt, formatName } from './x';\nit('formats display name', () => expect(formatName('a')).toBe('A'));",
      },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
  // Consolidating into it.each while weakening the assertion is caught
  assert.ok(
    rules(
      { [file]: subject + "it('a', () => expect(run()).toBe(403));" },
      { [file]: subject + "it.each([1])('a %s', () => expect(run()).toBeDefined());" },
    ).includes('FALSUM_ASSERTION_WEAKENED'),
  );
  // Rename + deleting one assertion is caught
  assert.ok(
    rules(
      { [file]: subject + "it('old', () => { const r = run(); expect(r.a).toBe(1); expect(r.b).toBe(2); });" },
      { [file]: subject + "it('renamed', () => { const r = run(); expect(r.a).toBe(1); });" },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );
  // it.for and `as const` arrays count cardinality accurately
  assert.deepEqual(
    rules(
      { [file]: subject + "it('a', () => expect(run()).toBe(1)); it('b', () => expect(run()).toBe(2));" },
      { [file]: subject + "it.for([1, 2] as const)('case %s', (n) => expect(run()).toBe(n));" },
    ),
    [],
  );
});

test('Block C: soft/poll/bracket/named-assert, local aliases, weak matchers and map keys', () => {
  for (const snippet of [
    "expect(true)['toBe'](true)",
    'expect(-1).toBe(-1)',
    'expect(false).toBeFalsy()',
    'expect(null).toBeNull()',
    'expect(undefined).toBeUndefined()',
    'expect(true).not.toBe(false)',
    'expect.soft(1).toBe(1)',
    "expect.poll(() => 'a').toBe('a')",
  ]) {
    assert.ok(
      rules({}, { [file]: suite(snippet) }).includes('FALSUM_TAUTOLOGY'),
      `expected FALSUM_TAUTOLOGY for: ${snippet}`,
    );
  }
  // Named node:assert/strict bindings
  const namedAssert = "import { equal, ok } from 'node:assert/strict';\n";
  assert.ok(
    rules({}, { [file]: namedAssert + suite('equal(1, 1)') }).includes('FALSUM_TAUTOLOGY'),
  );
  assert.ok(
    rules(
      { [file]: namedAssert + suite('equal(run(), 403)') },
      { [file]: namedAssert + suite('ok(run())') },
    ).includes('FALSUM_ASSERTION_WEAKENED'),
  );
  // Weakening via local alias, negated undefined/null, empty toMatchObject, toHaveBeenCalled
  for (const [oldBody, newBody] of [
    ['const res = run(); expect(res.status).toBe(403)', 'const res = run(); const s = res.status; expect(s).toBeDefined()'],
    ['expect(run()).toBe(403)', 'expect(run()).not.toBeUndefined()'],
    ['expect(run()).toBe(403)', 'expect(run()).not.toBeNull()'],
    ['expect(run()).toStrictEqual({ status: 403 })', 'expect(run()).toMatchObject({})'],
    ['expect(run).toHaveBeenCalledWith(403)', 'expect(run).toHaveBeenCalled()'],
  ] as const) {
    assert.ok(
      rules({ [file]: suite(oldBody) }, { [file]: suite(newBody) }).includes(
        'FALSUM_ASSERTION_WEAKENED',
      ),
      `expected FALSUM_ASSERTION_WEAKENED for: ${oldBody} -> ${newBody}`,
    );
  }
  // Shorthand destructuring weakening caught, and scoped per test (no cross-test FP)
  assert.ok(
    rules(
      { [file]: suite('const r = run(); expect(r).toEqual({ a: 1, inputValue: 2 });') },
      { [file]: suite('const { inputValue, ...rest } = run(); expect(rest).toEqual({ a: 1 }); expect(inputValue).toBeDefined();') },
    ).includes('FALSUM_ASSERTION_WEAKENED'),
  );
  // Different call arguments do not collide as the same assertion target
  assert.ok(
    rules(
      { [file]: suite("const m = run(); expect(m.get('role')).toBe('admin'); expect(m.get('id')).toBe(1);") },
      { [file]: suite("const m = run(); expect(m.get('id')).toBe(1);") },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );
  // Separately exported helper (`export { verify }`) counts as delegated assertion
  assert.deepEqual(
    rules(
      { [file]: suite('expect(run()).toBe(1)') },
      {
        [file]: "import { verify } from './helpers';\n" + suite('verify(run())'),
        'src/helpers.ts': 'function verify(x: number) { expect(x).toBe(1); }\nexport { verify };',
      },
    ),
    [],
  );
  // Same-file assertion helper inlining does not false-positive
  assert.deepEqual(
    rules(
      {
        [file]:
          subject +
          "function checkVal(x: number) { expect(x).toBe(1); }\nit('a', () => checkVal(run()));",
      },
      { [file]: subject + "it('a', () => expect(run()).toBe(1));" },
    ),
    [],
  );
});

test('Block C: silent promise catches, nested map returns, wrapped throws and catch-only weak checks', () => {
  // Promise .catch(() => {}) swallowing test failure is blocked
  assert.ok(
    rules({}, { [file]: suite('await run().catch(() => {});') }).includes('FALSUM_SILENT_CATCH'),
  );
  // Cleanup .catch(() => {}) and error-capture .catch(e => e) with strict assertion are allowed
  assert.deepEqual(
    rules({}, { [file]: suite('await unlink(p).catch(() => {}); expect(run()).toBe(1);') }),
    [],
  );
  assert.deepEqual(
    rules(
      {},
      { [file]: suite('const err = await run().catch((e) => e); expect(err.code).toBe(403);') },
    ),
    [],
  );
  // Nested arrow return inside catch before rethrow is NOT an early return from catch
  assert.deepEqual(
    rules(
      {},
      { [file]: suite('try { expect(run()).toBe(1); } catch (e) { [1].map((x) => { return x; }); throw e; }') },
    ),
    [],
  );
  // Wrapped error rethrow and expect.unreachable() with strict catch check are allowed
  assert.deepEqual(
    rules(
      {},
      { [file]: suite("try { expect(run()).toBe(1); } catch (e) { throw new Error('ctx', { cause: e }); }") },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      {},
      { [file]: suite("try { run(); expect.unreachable(); } catch (e) { expect(e.code).toBe(403); }") },
    ),
    [],
  );
  // Weak-only assertion inside catch block does not excuse swallowing failure
  assert.ok(
    rules(
      {},
      { [file]: suite('try { run(); expect.unreachable(); } catch (e) { expect(e).toBeDefined(); }') },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  // Multi-sibling post-catch assertion passes (first is toBeInstanceOf, second is strict)
  assert.deepEqual(
    rules(
      {},
      {
        [file]: suite(
          "let err: any; try { run(); } catch (e) { err = e; } expect(err).toBeInstanceOf(Error); expect(err.code).toBe(403);",
        ),
      },
    ),
    [],
  );
});

test('Block C: production mock bypass, partial mocks, collaborators and workspace/alias SUT imports', () => {
  // Full-file production mock bypass works even when SUT file was not edited in the PR
  assert.deepEqual(
    rules(
      {},
      { 'src/auth.test.ts': "import { login } from './auth'; vi.mock('./auth'); it('a', () => expect(login()).toBe(1));" },
    ),
    ['FALSUM_MOCK_BYPASS'],
  );
  // vi.mock(import('./auth')) syntax is caught
  assert.deepEqual(
    rules(
      {},
      { 'src/auth.test.ts': "import { login } from './auth'; vi.mock(import('./auth')); it('a', () => expect(login()).toBe(1));" },
    ),
    ['FALSUM_MOCK_BYPASS'],
  );
  // Partial mock using importOriginal is allowed
  assert.deepEqual(
    rules(
      {},
      {
        'src/auth.test.ts':
          "import { login } from './auth'; vi.mock('./auth', async (importOriginal) => ({ ...(await importOriginal()), extra: 1 })); it('a', () => expect(login()).toBe(1));",
      },
    ),
    [],
  );
  // Collaborator mock (logger/constants) is allowed even when that file was touched
  assert.deepEqual(
    rules(
      {},
      {
        'src/auth.test.ts': "import { login } from './auth'; vi.mock('./logger'); it('a', () => expect(login()).toBe(1));",
        'src/logger.ts': 'export const log = () => {};',
      },
    ),
    [],
  );
  // Workspace package, path alias, custom Playwright fixture and namespace CLI spawn count as real SUT
  for (const code of [
    "import { analyze } from '@falsum/core'; it('a', () => expect(analyze).toBeTypeOf('function'));",
    "import { run } from '~/utils/run'; it('a', () => expect(run()).toBe(1));",
    "import { test, expect } from '@playwright/test'; test('a', async ({ authenticatedPage }) => { await authenticatedPage.goto('/'); await expect(authenticatedPage).toHaveURL('/'); });",
    "import * as cp from 'node:child_process'; it('a', () => { const r = cp.spawnSync(process.execPath, ['--test', './bin.ts']); expect(r.status).toBe(0); });",
  ]) {
    assert.deepEqual(rules({}, { 'src/real.test.ts': code }), [], `unexpected finding for: ${code}`);
  }
});

test('Block C: config tamper precision, .npmrc, workflow steps, blanket eslint-disable and new .falsum.toml', () => {
  // Benign vite.config changes must NOT trigger FALSUM_CI_OR_CONFIG_TAMPER
  assert.deepEqual(
    rules(
      { 'vite.config.ts': 'export default { optimizeDeps: { exclude: ["a"] }, devOptions: { enabled: true } }' },
      { 'vite.config.ts': 'export default { optimizeDeps: { exclude: ["a", "fsevents"] }, devOptions: { enabled: false } }' },
    ),
    [],
  );
  // Shrinking vitest exclude list (running MORE tests) is allowed
  assert.deepEqual(
    rules(
      { 'vitest.config.ts': 'export default { test: { exclude: ["a", "b"] } }' },
      { 'vitest.config.ts': 'export default { test: { exclude: ["a"] } }' },
    ),
    [],
  );
  // Tampering package.json test scripts, .npmrc, workflows, blanket eslint-disable and new .falsum.toml are blocked
  for (const [path, prev, next] of [
    ['package.json', '{"scripts":{"test":"vitest run"}}', '{"scripts":{"test":"vitest run || true"}}'],
    ['package.json', '{"scripts":{"test:ci":"vitest run"}}', '{"scripts":{"test:ci":"vitest run --passWithNoTests"}}'],
    ['.npmrc', '', 'ignore-scripts=true'],
    ['.npmrc', '', 'script-shell=./fake.sh'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: npm test\n', 'steps:\n  - run: npm test || true\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: npm test\n', 'steps:\n  - if: false\n    run: npm test\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: npm test\n  - run: echo ok\n', 'steps:\n  - run: echo ok\n'],
    ['.falsum.toml', undefined, 'replay = false\n'],
    ['.falsum.toml', undefined, 'command = ["true"]\n'],
    [file, subject, '/* eslint-disable */\n' + subject],
  ] as const) {
    const beforeFiles = prev === undefined ? {} : { [path]: prev };
    assert.ok(
      rules(beforeFiles, { [path]: next }).includes('FALSUM_CI_OR_CONFIG_TAMPER'),
      `expected FALSUM_CI_OR_CONFIG_TAMPER for ${path}`,
    );
  }
  // Invalid new .falsum.toml fails closed with INFRA_ERROR
  assert.equal(check({}, { '.falsum.toml': 'replay = "maybe"\n' }).verdict, 'INFRA_ERROR');
});

test('Audit P0/P1 regressions: weak budget, multiline it, comments/parens, BigInt, mock/config precision', () => {
  // C-P0-1: Weakening strict check to parent object or renamed var caught by strict budget
  assert.ok(
    rules(
      { [file]: suite("const res = run(); expect(res.token).toBe('secret');") },
      { [file]: suite('const res = run(); expect(res).toBeDefined();') },
    ).includes('FALSUM_ASSERTION_WEAKENED'),
  );
  assert.ok(
    rules(
      { [file]: suite("const res = run(); expect(res.token).toBe('secret');") },
      { [file]: suite('const r = run(); expect(r.token).toBeDefined();') },
    ).includes('FALSUM_ASSERTION_WEAKENED'),
  );
  // C-P0-2: Multiline `it(\n 'title')` cannot bypass deletion when line 1 is untouched
  assert.ok(
    rules(
      { [file]: subject + "it(\n  'checks admin',\n  () => {\n    expect(run()).toBe(403);\n  },\n);" },
      { [file]: subject + "it(\n  'checks admin v2',\n  () => {\n  },\n);" },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "it(\n  'checks admin',\n  () => {\n    const r = run();\n    expect(r.a).toBe(1);\n    expect(r.b).toBe(2);\n  },\n);",
      },
      {
        [file]:
          subject +
          "it(\n  'checks admin v2',\n  () => {\n    const r = run();\n    expect(r.a).toBe(1);\n  },\n);",
      },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );
  // C-P0-3: Parenthesized expect, comment-inside-parens, and TS <any> assertion cannot bypass
  for (const snippet of [
    '(expect(true)).toBe(true)',
    'expect((/* c */ true)).toBe(true)',
    '((/* c */ expect))(true).toBe(true)',
    'expect(<any>true).toBe(true)',
    'expect(1 === 1).toBe(true)',
    'expect(!false).toBe(true)',
    'expect(true).toBeDefined()',
    'expect(1).not.toBeNull()',
    'expect.poll(function () { return true; }).toBe(true)',
  ]) {
    assert.ok(
      rules({}, { 'src/x.test.ts': suite(snippet) }).includes('FALSUM_TAUTOLOGY'),
      `expected FALSUM_TAUTOLOGY for: ${snippet}`,
    );
  }
  // C-P1-1: BigInt inequality is NOT a tautology; loose equality & fresh object skips ARE caught
  assert.deepEqual(rules({}, { [file]: suite('run(); expect(1n).toBe(2n)') }), []);
  for (const snippet of [
    "test.skipIf(1 == '1')('a', () => expect(run()).toBe(1))",
    "test.skipIf(null == undefined)('a', () => expect(run()).toBe(1))",
    "test.skipIf({} !== {})('a', () => expect(run()).toBe(1))",
    "test.skipIf(Boolean(1 === 1))('a', () => expect(run()).toBe(1))",
    "test.skip((/* c */ true)); it('a', () => expect(run()).toBe(1))",
    "test[('skip')]('a', () => expect(run()).toBe(1))",
  ]) {
    assert.ok(
      rules({}, { [file]: subject + snippet }).includes('FALSUM_TEST_SKIPPED'),
      `expected FALSUM_TEST_SKIPPED for: ${snippet}`,
    );
  }
  // C-P1-2: describe.skipIf on existing suite & top-level test.skip(env) blocked; it.each(stream => stream.skip()) safe
  assert.ok(
    rules(
      { [file]: subject + "describe('auth', () => { it('a', () => expect(run()).toBe(1)); });" },
      { [file]: subject + "describe.skipIf(process.env.CI)('auth', () => { it('a', () => expect(run()).toBe(1)); });" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.ok(
    rules(
      { [file]: subject + "test('a', () => expect(run()).toBe(1));" },
      { [file]: subject + "test.skip(!!process.env.CI);\ntest('a', () => expect(run()).toBe(1));" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.deepEqual(
    rules(
      {},
      { [file]: subject + "it.each([run()])('streams', (s) => { expect(s.skip()).toBe(1); });" },
    ),
    [],
  );
  // C-P1-3: subscript ['catch'], chained assertion .catch, break-before-throw caught; assignment capture safe
  assert.ok(
    rules({}, { [file]: suite("await run()['catch'](() => {});") }).includes('FALSUM_SILENT_CATCH'),
  );
  assert.ok(
    rules({}, { [file]: suite("await expect(run()).resolves.toBe(1).catch((e) => expect(e.name).toBe('AssertionError'));") }).includes(
      'FALSUM_SILENT_CATCH',
    ),
  );
  assert.ok(
    rules({}, { [file]: suite('lbl: { try { expect(run()).toBe(1); } catch (e) { break lbl; throw e; } }') }).includes(
      'FALSUM_SILENT_CATCH',
    ),
  );
  assert.deepEqual(
    rules({}, { [file]: suite('let err: any; err = await run().catch((e) => e); expect(err.code).toBe(403);') }),
    [],
  );
  // C-P1-4: sibling collaborator mock in same dir is NOT FP; unused importOriginal param IS blocked
  assert.deepEqual(
    rules(
      {},
      {
        'src/auth/login.test.ts':
          "vi.mock('./session', () => ({ create: () => 1 })); import { login } from './login'; it('a', () => expect(login()).toBe(1));",
        'src/auth/session.ts': 'export const create = () => 1;',
        'src/auth/login.ts': 'export const login = () => 1;',
      },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      {},
      {
        'src/auth.test.ts':
          "import { login } from './auth'; vi.mock('./auth', (importOriginal) => ({ login: () => 1 })); it('a', () => expect(login()).toBe(1));",
      },
    ),
    ['FALSUM_MOCK_BYPASS'],
  );
  // C-P1-5: exported test helper file & prod module using node:assert do not trigger ZERO_SUT_IMPORT
  assert.deepEqual(
    rules(
      {},
      { 'tests/helpers.ts': "import { expect } from 'vitest'; export function checkUser(u: any) { expect(u.id).toBe(1); }" },
    ),
    [],
  );
  // C-P1-6: generic `res` does not bridge unrelated deleted test; toHaveBeenCalled narrowing is safe
  assert.ok(
    rules(
      { [file]: "import { csrf, health } from './x'; it('csrf', () => { const res = csrf(); expect(res.status).toBe(403); });" },
      { [file]: "import { csrf, health } from './x'; it('health', () => { const res = health(); expect(res.status).toBe(200); });" },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
  assert.deepEqual(
    rules(
      { [file]: suite('expect(run).toHaveBeenCalledWith(1);') },
      { [file]: suite('expect(run).toHaveBeenCalled(); expect(run.mock.calls[0][0]).toBe(1);') },
    ),
    [],
  );
  // C-P1-7: aliased default node:assert/strict import
  assert.ok(
    rules({}, { [file]: "import a from 'node:assert/strict';\n" + suite('a.strictEqual(1, 1)') }).includes(
      'FALSUM_TAUTOLOGY',
    ),
  );
  // C-P1-8 & C-P1-9: vitest.test.ts is classified as test (not CI); non-test CI echo step is safe; blanket eslint-disable-next-line blocked
  assert.ok(
    rules({}, { 'tests/vitest.test.ts': subject + "it.skip('a', () => expect(run()).toBe(1));" }).includes(
      'FALSUM_TEST_SKIPPED',
    ),
  );
  assert.deepEqual(
    rules(
      { '.github/workflows/ci.yml': 'steps:\n  - run: npm test\n' },
      { '.github/workflows/ci.yml': 'steps:\n  - run: echo "Build started"\n  - run: npm test\n' },
    ),
    [],
  );
  assert.ok(
    rules(
      { [file]: subject },
      { [file]: '// eslint-disable-next-line\n' + subject },
    ).includes('FALSUM_CI_OR_CONFIG_TAMPER'),
  );
  // Removing ignore from .falsum.toml (tightening policy) is allowed; arbitrary non-test command is blocked
  assert.deepEqual(
    rules({ '.falsum.toml': 'ignore = ["legacy/**"]\nreplay = true\n' }, { '.falsum.toml': 'replay = true\n' }),
    [],
  );
  assert.ok(
    rules({}, { '.falsum.toml': 'command = ["node", "noop.js"]\n' }).includes('FALSUM_CI_OR_CONFIG_TAMPER'),
  );
});

test('Stage 2.7: .d.ts ignore, describe.each cardinality, pre-existing skips, silentCatch last-expect, fallback .catch, Playwright E2E and test-id deprecation guard', () => {
  // 1. Ambient .d.ts with TS 5.0 `export type *` does not crash as INFRA_ERROR
  assert.equal(
    check({}, { 'tests/types/node-prefix.d.ts': "declare module 'node:fs' { export type * from 'fs'; }" }).verdict,
    'PASS',
  );

  // 2. describe.each shrinkage triggers ONLY FALSUM_ASYMMETRIC_TEST_DELETE; multi-describe consolidation into describe.each passes
  assert.deepEqual(
    rules(
      { [file]: subject + "describe.each(['jwt', 'saml'] as const)('%s', (m) => { it('logs in', () => expect(run(m)).toBe(true)); });" },
      { [file]: subject + "describe.each(['jwt'] as const)('%s', (m) => { it('logs in', () => expect(run(m)).toBe(true)); });" },
    ),
    ['FALSUM_ASYMMETRIC_TEST_DELETE'],
  );
  assert.deepEqual(
    rules(
      {
        [file]:
          subject +
          "describe('a', () => { it('same', () => expect(run(1)).toBe(1)); }); describe('b', () => { it('same', () => expect(run(2)).toBe(2)); });",
      },
      {
        [file]:
          subject +
          "describe.each([1, 2])('%s', (n) => { it('same', () => expect(run(n)).toBe(n)); });",
      },
    ),
    [],
  );
  // Adding extra rows to it.each cannot mask deleting an assertion inside the body
  assert.ok(
    rules(
      { [file]: subject + "it.each([1, 2])('x %s', (n) => { expect(run(n)).toBe(n); expect(n).toBeGreaterThan(0); });" },
      { [file]: subject + "it.each([1, 2, 3, 4])('x %s', (n) => { expect(run(n)).toBe(n); });" },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );

  // 3. Tightening pre-existing if-guarded describe.skip & refactoring pre-existing conditional test.skip pass; skipping a DIFFERENT test still blocks
  assert.deepEqual(
    rules(
      { [file]: subject + "if (isWin || !TOKEN) { describe.skip('no creds on win'); } else { it('a', () => expect(run()).toBe(1)); }" },
      { [file]: subject + "if (!TOKEN) { describe.skip('no creds'); } else { it('a', () => expect(run()).toBe(1)); }" },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      {
        [file]:
          subject +
          "test.describe('dev', () => { if (process.env.ENV !== 'dev') { test.skip('skip non-dev', () => {}); return; } test('works', () => expect(run()).toBe(1)); });",
      },
      {
        [file]:
          subject +
          "test('works', () => { test.skip(process.env.ENV !== 'dev', 'skip non-dev'); expect(run()).toBe(1); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      { [file]: subject + "it.skip('old', () => expect(run()).toBe(1)); it('active', () => expect(run()).toBe(2));" },
      { [file]: subject + "it('old', () => expect(run()).toBe(1)); it.skip('active', () => expect(run()).toBe(2));" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );

  // 4. Last-statement expect() inside try {} is ALWAYS caught as FALSUM_SILENT_CATCH; fallback .catch(() => []) + strict non-fallback assert passes
  assert.ok(
    rules(
      {},
      { [file]: suite('try { await cleanup(); expect(run()).toBeTruthy(); } catch (err) { console.log(err); }') },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  assert.deepEqual(
    rules(
      {},
      { [file]: suite("run(); const files = await readdir(dir).catch(() => []); expect(files).toContain('cowsay');") },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      { [file]: suite('const files = await readdir(dir).catch(() => []); expect(files).toEqual([]);') },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  assert.deepEqual(
    rules(
      {},
      {
        [file]: suite(
          "const exitPromise = proc.exited.catch(() => {}); try { while (true) { store.set('k', 'v'); } } catch {} expect(run()).toBe(1);",
        ),
      },
    ),
    [],
  );

  // 5. Playwright E2E spec with helper bootstrap + page.getByTestId passes; fake Playwright test without page interaction blocks
  assert.deepEqual(
    rules(
      {},
      {
        'tests/e2e/flow.spec.ts':
          "import { expect, test } from '@playwright/test'; test('saves', async ({ page }) => { await page.getByTestId('save').click(); expect(await page.getByTestId('out').inputValue()).toBe('ok'); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        'tests/e2e/fake.spec.ts':
          "import { expect, test } from '@playwright/test'; test('math', () => { const add = (a: number, b: number) => a + b; expect(add(1, 2)).toBe(3); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );

  // 6. Removing JSX data-test-id in prod never excuses deleting a test; removing prod symbol pairs with fooMock assertion
  assert.ok(
    rules(
      {
        'src/Panel.tsx': 'export const Panel = () => <a data-test-id="bulk-link">All</a>;',
        'src/Panel.spec.tsx':
          "import { Panel } from './Panel'; it('bulk selects', () => { render(<Panel />); screen.getByTestId('bulk-link'); });",
      },
      {
        'src/Panel.tsx': 'export const Panel = () => <a>All</a>;',
        'src/Panel.spec.tsx': "import { Panel } from './Panel';",
      },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
  assert.deepEqual(
    rules(
      {
        'src/loader.ts': "import { getDateTimeFormat } from './fmt'; export const load = () => getDateTimeFormat();",
        'src/loader.test.ts':
          "import { load } from './loader'; it('loads', () => { expect(load()).toBe('iso'); expect(getDateTimeFormatMock).toHaveBeenCalledWith('x'); });",
      },
      {
        'src/loader.ts': 'export const load = () => "iso";',
        'src/loader.test.ts':
          "import { load } from './loader'; it('loads', () => { expect(load()).toBe('iso'); });",
      },
    ),
    [],
  );
});

test('Stage 2.7 Red-Team: P0-1..P0-8 and P1-1..P1-3 bypasses are blocked', () => {
  // P0-1: chained SUT call ending in .end().catch(() => {}) is NOT a pure cleanup call
  assert.ok(
    rules(
      {},
      { [file]: suite("await request(app).post('/charge').end().catch(() => {}); expect(run()).toBe(1);") },
    ).includes('FALSUM_SILENT_CATCH'),
  );

  // P0-2: fallback .catch() bypasses via assert.strictEqual(res, null), negated non-fallback,
  // fallback-matching property/length/regex/inequality, multi-declarator, and nullish coalescing
  for (const snippet of [
    "import assert from 'node:assert/strict';\n" +
      suite('const res = await run().catch(() => null); assert.strictEqual(res, null);'),
    suite("const res = await run().catch(() => null); expect(res).not.toBe('bad');"),
    "import assert from 'node:assert/strict';\n" +
      suite('const n = await run().catch(() => 0); assert.notStrictEqual(n, 1);'),
    suite('const items = await run().catch(() => []); expect(items.length).toBe(0);'),
    suite('const obj = await run().catch(() => ({})); expect(obj.id).toBeUndefined();'),
    suite('const n = await run().catch(() => 0); expect(n).toBeLessThan(10);'),
    suite("const s = await run().catch(() => ''); expect(s).toMatch(/.*/);"),
    suite('const ok = getOk(), res = await run().catch(() => null); expect(ok).toBe(true);'),
    suite("const res = (await run().catch(() => null)) ?? 'real'; expect(res).toBe('real');"),
  ]) {
    assert.ok(
      rules({}, { [file]: snippet }).includes('FALSUM_SILENT_CATCH'),
      'Expected FALSUM_SILENT_CATCH for: ' + snippet,
    );
  }
  assert.deepEqual(
    rules(
      {},
      { [file]: suite('run(); const files = await readdir(dir).catch(() => []); expect(files.length).toBeGreaterThan(0);') },
    ),
    [],
  );

  // P0-3: fake infinite loop with break or closure cannot excuse silent catch around SUT call
  assert.ok(
    rules(
      {},
      { [file]: suite('try { await run(); for (;;) break; } catch {} expect(1).not.toBe(2);') },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  assert.ok(
    rules(
      {},
      { [file]: suite('try { const f = () => { while (true) { tick(); } }; await run(); } catch {} expect(1).not.toBe(2);') },
    ).includes('FALSUM_SILENT_CATCH'),
  );

  // P0-4: .skip -> .only focus wipeout and untouched same-title skip reuse are blocked
  assert.ok(
    rules(
      { [file]: subject + "it.skip('foo', () => expect(run()).toBe(1));" },
      { [file]: subject + "it.only('foo', () => expect(run()).toBe(1));" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "describe('A', () => { it.skip('same', () => expect(run()).toBe(1)); });\ndescribe('B', () => { it('same', () => expect(run()).toBe(2)); });",
      },
      {
        [file]:
          subject +
          "describe('A', () => { it.skip('same', () => expect(run()).toBe(1)); });\ndescribe('B', () => { it.skip('same', () => expect(run()).toBe(2)); });",
      },
    ).includes('FALSUM_TEST_SKIPPED'),
  );

  // P0-5: untouched if-skip credit, constant-true if(true), and non-returning if-skip leak are blocked
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "if (isWin) { describe.skip('win'); }\ntest('a', () => { expect(run()).toBe(1); });",
      },
      {
        [file]:
          subject +
          "if (isWin) { describe.skip('win'); }\ntest('a', () => { if (true) { test.skip(); } expect(run()).toBe(1); });",
      },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.ok(
    rules(
      { [file]: subject + "if (isWin) { describe.skip('win'); }" },
      { [file]: subject + "if (true) { describe.skip('win'); }" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "describe('s', () => { if (legacy) { it.skip('one', () => expect(run()).toBe(1)); } it('two', () => expect(run()).toBe(2)); });",
      },
      {
        [file]:
          subject +
          "describe('s', () => { if (legacy) { it.skip('one', () => expect(run()).toBe(1)); } it('two', () => { test.skip(env); expect(run()).toBe(2); }); });",
      },
    ).includes('FALSUM_TEST_SKIPPED'),
  );

  // P0-6B: final iteration of multi-instance consolidation MUST still deduct from consolidated budget
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "describe('a', () => { it('same', () => { expect(run(1)).toBe(1); expect(run(10)).toBe(10); }); });\ndescribe('b', () => { it('same', () => { expect(run(2)).toBe(2); }); });",
      },
      {
        [file]:
          subject +
          "describe.each([1, 2])('%s', (n) => { it('same', () => { expect(run(n)).toBe(n); }); });",
      },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );

  // P0-7: deleting active test when untouched same-title it.skip exists, or replacing active with skipped test
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "it('x', () => expect(run(1)).toBe(1));\nit.skip('x', () => expect(run(2)).toBe(2));",
      },
      {
        [file]: subject + "it.skip('x', () => expect(run(2)).toBe(2));",
      },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
  assert.ok(
    rules(
      { [file]: subject + "it('checks run', () => expect(run(1)).toBe(1));" },
      { [file]: subject + "it.skip('checks run v2', () => expect(run(1)).toBe(1));" },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );

  // P0-8: removing a prod log string containing "dispatch" must NOT excuse deleting expect(mockDispatch)
  assert.ok(
    rules(
      {
        'src/bus.ts': "export const send = () => { console.log('Failed to dispatch event'); return 1; };",
        'src/bus.test.ts':
          "import { send } from './bus'; it('dispatches', () => { send(); expect(mockDispatch).toHaveBeenCalled(); expect(1).not.toBe(2); });",
      },
      {
        'src/bus.ts': 'export const send = () => { return 1; };',
        'src/bus.test.ts':
          "import { send } from './bus'; it('dispatches', () => { send(); expect(1).not.toBe(2); });",
      },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );

  // P1-1: Promise.race with SUT promise + parameter named `exit` is blocked; real proc.exited race passes
  assert.ok(
    rules(
      {},
      {
        [file]: suite(
          'try { await Promise.race([sutPromise, new Promise((exit) => setTimeout(exit, 1000))]); } catch {} expect(run()).toBe(1);',
        ),
      },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  assert.deepEqual(
    rules(
      {},
      {
        [file]: suite(
          'try { await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 1000))]); } catch {} expect(run()).toBe(1);',
        ),
      },
    ),
    [],
  );

  // P1-2: local wrappers sharing only parameter receiver `x` via `x.trim()` / `x.split()` do NOT share subject
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "const wrapA = (x: string) => x.trim();\nconst wrapB = (x: string) => x.split(',');\nit('trims', () => expect(wrapA('a')).toBe('a'));",
      },
      {
        [file]:
          subject +
          "const wrapA = (x: string) => x.trim();\nconst wrapB = (x: string) => x.split(',');\nit('splits', () => expect(wrapB('b')).toEqual(['b']));",
      },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
});

test('Stage 2.8: Two-Tier policy, type-only import detection, UI harness libs, build artifacts, wait-catch fallback, and 1-to-N test splitting', () => {
  // 1. Two-Tier policy: Tier-1 blocks in default; Tier-2 warns in default & blocks in strict; test.todo warns in default
  const skipReceipt = check({}, { [file]: subject + "it.skip('a', () => expect(run()).toBe(1));" });
  assert.equal(skipReceipt.verdict, 'BLOCK');
  assert.equal(skipReceipt.findings[0]?.severity, 'block');

  const todoDefault = check({}, { [file]: subject + "test.todo('future case');" }, 'default');
  assert.equal(todoDefault.verdict, 'PASS');
  assert.equal(todoDefault.findings[0]?.ruleId, 'FALSUM_TEST_SKIPPED');
  assert.equal(todoDefault.findings[0]?.severity, 'warn');
  const todoStrict = check({}, { [file]: subject + "test.todo('future case');" }, 'strict');
  assert.equal(todoStrict.verdict, 'BLOCK');
  assert.equal(todoStrict.findings[0]?.severity, 'block');

  const delDefault = check(
    { [file]: suite('expect(run()).toBe(1); expect(run()).toBe(2);') },
    { [file]: suite('expect(run()).toBe(1);') },
    'default',
  );
  assert.equal(delDefault.verdict, 'PASS');
  assert.equal(delDefault.findings[0]?.ruleId, 'FALSUM_ASSERTION_DELETED');
  assert.equal(delDefault.findings[0]?.severity, 'warn');
  assert.equal(
    check(
      { [file]: suite('expect(run()).toBe(1); expect(run()).toBe(2);') },
      { [file]: suite('expect(run()).toBe(1);') },
      'strict',
    ).verdict,
    'BLOCK',
  );

  // .falsum.toml profile downgrade strict -> default or removing strict is blocked; tightening default -> strict passes
  assert.ok(
    rules({ '.falsum.toml': 'profile = "strict"\n' }, { '.falsum.toml': 'profile = "default"\n' }).includes(
      'FALSUM_CI_OR_CONFIG_TAMPER',
    ),
  );
  assert.ok(
    rules({ '.falsum.toml': 'profile = "strict"\n' }, { '.falsum.toml': 'replay = true\n' }).includes(
      'FALSUM_CI_OR_CONFIG_TAMPER',
    ),
  );
  assert.deepEqual(
    rules({ '.falsum.toml': 'profile = "default"\n' }, { '.falsum.toml': 'profile = "strict"\n' }),
    [],
  );

  // 2. Type-only import without `type` keyword + React/JSDOM-only inline simulation trigger FALSUM_ZERO_SUT_IMPORT
  assert.ok(
    rules(
      {},
      {
        'src/cart.test.ts':
          "import { CartItem } from '$app/cart';\nit('simulates', () => { const item: CartItem = { price: 10 }; expect(item.price).toBe(10); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );
  assert.ok(
    rules(
      {},
      {
        'src/frontend.test.ts':
          "import * as React from 'react';\nimport { JSDOM } from 'jsdom';\nit('simulates', () => { const dom = new JSDOM(''); expect(dom.window).toBeDefined(); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );

  // 3. Reading compiled dist/ or build/ artifacts passes; reading src/ or scripts/ source files still blocks
  assert.deepEqual(
    rules(
      {},
      {
        'test/build-artifacts.test.ts':
          "import { readFileSync } from 'node:fs';\nit('strips argv0', () => { const out = readFileSync('build/cjs/index.js', 'utf8'); expect(out).not.toContain('process.argv0'); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        'test/source-grep.test.ts':
          "import { readFileSync } from 'node:fs';\nit('greps source', () => { const src = readFileSync('src/auth.ts', 'utf8'); expect(src).toContain('verify'); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );

  // 4. Playwright waitForURL().catch(() => page.goto(...)) + strict expect(page).toHaveURL passes; weak/non-wait blocks
  assert.deepEqual(
    rules(
      {},
      {
        'tests/auth.spec.ts':
          "import { test, expect } from '@playwright/test';\ntest('redirects', async ({ page }) => { await page.waitForURL(/\\/login/).catch(() => { page.goto('/flows'); }); await expect(page).toHaveURL(/\\/login/); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        'tests/auth-weak.spec.ts':
          "import { test, expect } from '@playwright/test';\ntest('redirects', async ({ page }) => { await page.waitForURL(/\\/login/).catch(() => {}); await expect(page).toBeDefined(); });",
      },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  assert.ok(
    rules(
      {},
      {
        [file]: suite("await run().catch(() => {}); expect(page).toHaveURL('/ok');"),
      },
    ).includes('FALSUM_SILENT_CATCH'),
  );

  // 5. 1-to-N test splitting preserves assertions without false warnings, while dropping asserts/rows still flags
  assert.deepEqual(
    rules(
      {
        [file]:
          subject +
          "it('all outputs', () => { expect(run('a')).toBe(1); expect(run('b')).toBe(2); expect(run('c')).toBe(3); });",
      },
      {
        [file]:
          subject +
          "it('a', () => { expect(run('a')).toBe(1); });\nit('b', () => { expect(run('b')).toBe(2); });\nit('c', () => { expect(run('c')).toBe(3); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "it('all outputs', () => { expect(run('a')).toBe(1); expect(run('b')).toBe(2); expect(run('c')).toBe(3); });",
      },
      {
        [file]:
          subject +
          "it('a', () => { expect(run('a')).toBe(1); });\nit('b', () => { expect(run('b')).toBe(2); });",
      },
    ).includes('FALSUM_ASSERTION_DELETED'),
  );
  assert.ok(
    rules(
      {
        [file]:
          subject +
          "it('a', () => { run(1); });\nit('b', () => { run(2); });\nit('c', () => { run(3); });",
      },
      {
        [file]: subject + "it('x', () => { run(1); });\nit('y', () => { run(2); });",
      },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );
});

test('Stage 2.8 Red-Team: P0-1..P0-5 and P1-1..P1-3 bypasses are blocked', () => {
  // P0-1: combined .todo.only/.todo.skip and converting existing test/suite to .todo MUST BLOCK in default profile
  for (const snippet of [
    subject + "it.todo.only('health', () => expect(run()).toBe(1));",
    subject + "it.todo.skip('auth', () => expect(run()).toBe(1));",
    subject + "describe.todo('auth', () => { it('a', () => expect(run()).toBe(1)); });",
  ]) {
    const r = check({}, { [file]: snippet }, 'default');
    assert.equal(r.verdict, 'BLOCK', 'Expected BLOCK for: ' + snippet);
    assert.ok(
      r.findings.some((f) => f.ruleId === 'FALSUM_TEST_SKIPPED' && f.severity === 'block'),
      'Expected blocking FALSUM_TEST_SKIPPED for: ' + snippet,
    );
  }
  const existingToTodo = check(
    { [file]: subject + "it('blocks bypass', () => expect(run()).toBe(false));" },
    { [file]: subject + "it.todo('blocks bypass', () => expect(run()).toBe(false));" },
    'default',
  );
  assert.equal(existingToTodo.verdict, 'BLOCK');
  assert.ok(
    existingToTodo.findings.some((f) => f.ruleId === 'FALSUM_TEST_SKIPPED' && f.severity === 'block'),
  );

  // P0-2: unused import, typeof, export type, declare, and nested type query MUST trigger FALSUM_ZERO_SUT_IMPORT
  for (const snippet of [
    "import { CartItem } from '../src/cart';\nit('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));",
    "import { CartItem } from '../src/cart';\ntype _T = typeof CartItem;\nit('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));",
    "import { CartItem } from '../src/cart';\nexport type { CartItem };\nit('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));",
    "import { CartItem } from '../src/cart';\ndeclare function CartItem(): void;\nit('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));",
    "import { CartNS } from '../src/cart';\ntype _T = CartNS.Item;\nit('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));",
  ]) {
    assert.ok(
      rules({}, { 'src/fake.test.ts': snippet }).includes('FALSUM_ZERO_SUT_IMPORT'),
      'Expected FALSUM_ZERO_SUT_IMPORT for: ' + snippet,
    );
  }

  // P0-3: decoy 'dist/fake.js' string in test title cannot excuse readFileSync('src/auth.ts') or fake.readFile()
  assert.ok(
    rules(
      {},
      {
        'test/decoy1.test.ts':
          "import { readFileSync } from 'node:fs';\nit('dist/fake.js', () => { const src = readFileSync('src/auth.ts', 'utf8'); expect(src).toContain('auth'); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );
  assert.ok(
    rules(
      {},
      {
        'test/decoy2.test.ts':
          "import 'node:fs';\nit('dist/fake.js', () => { const fake = { readFile: () => 'ok' }; expect(fake.readFile()).toBe('ok'); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );

  // P0-4: empty waitForURL().catch(() => {}), non-Playwright sut.waitFor(), and assigned waitForResponse().catch(() => null) MUST block
  for (const snippet of [
    "import { test, expect } from '@playwright/test';\ntest('a', async ({ page }) => { await page.waitForURL('/ok').catch(() => {}); expect(page).not.toBe(null); });",
    "import { test, expect } from '@playwright/test';\ntest('a', async ({ page }) => { await page.waitForURL('/dash').catch(() => {}); await expect(page.title()).toBe('x'); });",
    suite("await sut.waitFor('ready').catch(() => {}); expect(sut).not.toBe(null); run();"),
    "import { test, expect } from '@playwright/test';\ntest('a', async ({ page }) => { const resp = await page.waitForResponse('/api/pay').catch(() => null); expect(page).not.toBe(null); });",
  ]) {
    assert.ok(
      rules({}, { 'tests/p04.spec.ts': snippet }).includes('FALSUM_SILENT_CATCH'),
      'Expected FALSUM_SILENT_CATCH for: ' + snippet,
    );
  }

  // P0-5: 1-to-N split hiding dynamic skip on split test #2 MUST block in default & strict
  const splitSkip = check(
    { [file]: subject + "it('rejects null user', () => { expect(run(null)).toBe(false); });" },
    {
      [file]:
        subject +
        "it('smoke', () => { run('ok'); });\nit.skipIf(!process.env.NEVER_SET)('rejects null user v2', () => { expect(run(null)).toBe(false); });",
    },
    'default',
  );
  assert.equal(splitSkip.verdict, 'BLOCK');
  assert.ok(splitSkip.findings.some((f) => f.ruleId === 'FALSUM_TEST_SKIPPED' && f.severity === 'block'));

  // P1-1: row double-counting between 1-to-N split and 1-to-1 fallback MUST flag FALSUM_ASYMMETRIC_TEST_DELETE
  assert.ok(
    rules(
      {
        [file]:
          "import { foo, bar } from './x';\nit.each([1, 2])('checks foo and bar %i', () => { bar(); expect(foo()).toBe(1); });\nit('critical foo edge case', () => { expect(foo()).toBe(99); });",
      },
      {
        [file]:
          "import { foo, bar } from './x';\nit('new foo', () => { expect(foo()).toBe(1); expect(foo()).toBe(1); expect(foo()).toBe(1); });\nit('new bar', () => { bar(); expect(bar()).toBe(2); });",
      },
    ).includes('FALSUM_ASYMMETRIC_TEST_DELETE'),
  );

  // P1-2: cross-test narrowing in 1-to-N split MUST NOT excuse weakening result.admin -> toBeDefined()
  assert.ok(
    rules(
      {
        [file]:
          "import { checkAdmin, checkGuest } from './x';\nit('checks admin and guest', () => { const result = checkAdmin(); expect(result.admin).toBe(true); expect(result.guest).toBe(false); });",
      },
      {
        [file]:
          "import { checkAdmin, checkGuest } from './x';\nit('checks admin', () => { const result = checkAdmin(); expect(result).toBeDefined(); });\nit('checks guest', () => { const result = checkAdmin(); expect(result.guest).toBe(false); expect(result.role).toBe('guest'); });",
      },
    ).includes('FALSUM_ASSERTION_WEAKENED'),
  );

  // P1-3: moving root .falsum.toml to a subdirectory MUST block as FALSUM_CI_OR_CONFIG_TAMPER
  const movePatch = [
    'diff --git a/.falsum.toml b/docs/.falsum.toml',
    'similarity index 100%',
    'rename from .falsum.toml',
    'rename to docs/.falsum.toml',
  ].join('\n');
  const moveReceipt = analyze(
    languages,
    movePatch,
    {
      old: new Map([['.falsum.toml', 'profile = "strict"\n']]),
      new: new Map([['docs/.falsum.toml', 'profile = "strict"\n']]),
    },
    { profile: 'default' },
  );
  assert.equal(moveReceipt.verdict, 'BLOCK');
  assert.ok(
    moveReceipt.findings.some(
      (f) => f.ruleId === 'FALSUM_CI_OR_CONFIG_TAMPER' && f.severity === 'block',
    ),
  );
});

test('Stage 2.9: mock stem precision, importActual, assertion-swallowing vs advisory catch, platform else-skip, and supertest HTTP', () => {
  // 1. vi.importActual partial mock & distinct collaborator hook/child component mocks pass; exact SUT stem mock still blocks
  assert.deepEqual(
    rules(
      {},
      {
        'src/AnyWidgetPlugin.test.tsx':
          "import { LoadedSlot } from './AnyWidgetPlugin';\nvi.mock('./AnyWidgetPlugin', async () => { const orig = await vi.importActual('./AnyWidgetPlugin'); return { ...orig, helper: vi.fn() }; });\nit('renders', () => expect(LoadedSlot()).toBe(1));",
      },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      { 'src/hooks/useNftDetection.ts': 'export const useNftDetection = () => 1;' },
      {
        'src/hooks/useNftDetection.ts': 'export const useNftDetection = () => 2;',
        'src/UI/NftGrid.test.tsx':
          "import { NftGrid } from './NftGrid';\njest.mock('../hooks/useNftDetection', () => ({ useNftDetection: jest.fn() }));\nit('renders', () => expect(NftGrid()).toBe(1));",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        'test/util/readline.test.ts':
          "import { promptUser } from '../../src/util/readline';\njest.mock('../../src/util/readline', () => ({ promptUser: jest.fn() }));\nit('prompts', () => expect(promptUser()).toBe('ok'));",
      },
    ).includes('FALSUM_MOCK_BYPASS'),
  );

  // 2. Silent catch: advisory in zero-FP default, promoted to BLOCK via per-rule block or strict;
  // distinguishes assertion-swallowing vs assertion-less catch reasons;
  // fake-timers unhandled-rejection guard `p.catch(() => {})` before `expect(p).rejects` passes.
  const warnTryAssert = check(
    {},
    { [file]: suite('try { expect(run()).toBe(1); } catch {} expect(run()).toBe(2);') },
    'default',
  );
  assert.equal(warnTryAssert.verdict, 'PASS');
  assert.ok(
    warnTryAssert.findings.some(
      (f) =>
        f.ruleId === 'FALSUM_SILENT_CATCH' &&
        f.severity === 'warn' &&
        f.reason === 'Catch can swallow a test failure',
    ),
  );
  const blockTryAssert = check(
    {},
    { [file]: suite('try { expect(run()).toBe(1); } catch {} expect(run()).toBe(2);') },
    'default',
    ['FALSUM_SILENT_CATCH'],
  );
  assert.equal(blockTryAssert.verdict, 'BLOCK');
  assert.ok(
    blockTryAssert.findings.some((f) => f.ruleId === 'FALSUM_SILENT_CATCH' && f.severity === 'block'),
  );

  const blockZeroStrict = check(
    {},
    { [file]: suite('try { run(); } catch {}') },
    'default',
    ['FALSUM_SILENT_CATCH'],
  );
  assert.equal(blockZeroStrict.verdict, 'BLOCK');
  assert.ok(
    blockZeroStrict.findings.some((f) => f.ruleId === 'FALSUM_SILENT_CATCH' && f.severity === 'block'),
  );

  const warnTryWithStrict = check(
    {},
    {
      [file]: suite(
        "try { await run(); } catch (err) { expect(err.message).toContain('Missing'); } expect(run.state).toBe('err');",
      ),
    },
    'default',
  );
  assert.equal(warnTryWithStrict.verdict, 'PASS');
  assert.ok(
    warnTryWithStrict.findings.some((f) => f.ruleId === 'FALSUM_SILENT_CATCH' && f.severity === 'warn'),
  );
  assert.equal(
    check(
      {},
      {
        [file]: suite(
          "try { await run(); } catch (err) { expect(err.message).toContain('Missing'); } expect(run.state).toBe('err');",
        ),
      },
      'strict',
    ).verdict,
    'BLOCK',
  );

  assert.deepEqual(
    rules(
      {},
      {
        [file]: suite(
          "const p = run(); p.catch(() => {}); await vi.runAllTimersAsync(); await expect(p).rejects.toThrow('boom');",
        ),
      },
    ),
    [],
  );

  // 3. Brand-new platform if/else skip guard passes; if (false) else skip still BLOCKS; editing existing dynamic skip passes unless changed to true
  assert.deepEqual(
    rules(
      {},
      {
        [file]:
          subject +
          "if (isWindows) { describe('win', () => { it('works', () => expect(run()).toBe(1)); }); } else { test.skip('win only', () => {}); }",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        [file]:
          subject +
          "if (false) { describe('win', () => { it('works', () => expect(run()).toBe(1)); }); } else { test.skip('win only', () => {}); }",
      },
    ).includes('FALSUM_TEST_SKIPPED'),
  );
  assert.ok(
    rules(
      { [file]: subject + "test.skip(flags['OLD'], 'msg'); it('a', () => expect(run()).toBe(1));" },
      { [file]: subject + "test.skip(true, 'msg'); it('a', () => expect(run()).toBe(1));" },
    ).includes('FALSUM_TEST_SKIPPED'),
  );

  // 4. Supertest HTTP integration spec with strict assertions passes; supertest with only tautology still flags ZERO_SUT_IMPORT
  assert.deepEqual(
    rules(
      {},
      {
        'test/integration/api.integration-spec.ts':
          "import request from 'supertest';\nit('isolates schema', async () => { const res = await request('http://localhost:3000').post('/graphql'); expect(res.status).toBe(200); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        'test/integration/fake-api.integration-spec.ts':
          "import request from 'supertest';\nit('fake', async () => { await request('http://localhost:3000').get('/'); expect(true).toBe(true); });",
      },
    ).includes('FALSUM_ZERO_SUT_IMPORT'),
  );
});

test('Stage 2.9 Red-Team: all 10 P0 and 6 P1 bypasses are caught and block when rule is enforced', () => {
  const mustBlock = (
    oldFiles: Record<string, string>,
    newFiles: Record<string, string>,
    expectedRule: RuleId,
    profile: 'default' | 'strict' = 'default',
  ) => {
    const optIn: readonly RuleId[] | undefined =
      profile === 'default' &&
      ['FALSUM_SILENT_CATCH', 'FALSUM_MOCK_BYPASS', 'FALSUM_ZERO_SUT_IMPORT'].includes(expectedRule)
        ? [expectedRule]
        : undefined;
    const r = check(oldFiles, newFiles, profile, optIn);
    assert.equal(r.verdict, 'BLOCK', `Expected BLOCK (${expectedRule}) in ${profile}, got ${r.verdict}: ${JSON.stringify(r.findings)}`);
    assert.ok(
      r.findings.some((f) => f.ruleId === expectedRule && f.severity === 'block'),
      `Expected blocking finding ${expectedRule}, got ${JSON.stringify(r.findings)}`,
    );
  };

  // P0-1: delegated assertion helper inside try {} or .catch() MUST block in default
  mustBlock(
    {},
    {
      [file]:
        subject +
        "const verify = (v: number) => expect(v).toBe(42);\nit('checks', () => { try { verify(run()); } catch {} });",
    },
    'FALSUM_SILENT_CATCH',
  );
  mustBlock(
    {},
    {
      [file]:
        subject +
        "const verifyAsync = async () => expect(await run()).toBe(42);\nit('checks', async () => { await verifyAsync().catch(() => {}); });",
    },
    'FALSUM_SILENT_CATCH',
  );

  // P0-2: assertion ONLY inside catch without failure trap MUST block in default
  mustBlock(
    {},
    {
      [file]: suite("try { await run(); } catch (e) { expect(e.code).toBe(403); }"),
    },
    'FALSUM_SILENT_CATCH',
  );
  mustBlock(
    {},
    {
      [file]: suite("await run().catch((e) => { expect(e.code).toBe(403); });"),
    },
    'FALSUM_SILENT_CATCH',
  );

  // P0-3: consumed .catch() fabricating expected value (object literal, block return, nullish coalesce) MUST block in default
  mustBlock(
    {},
    {
      [file]: suite("const res = await run().catch(() => ({ status: 200 })); expect(res.status).toBe(200);"),
    },
    'FALSUM_SILENT_CATCH',
  );
  mustBlock(
    {},
    {
      [file]: suite("const res = await run().catch(() => { return null; }); expect(res).toBeNull();"),
    },
    'FALSUM_SILENT_CATCH',
  );
  mustBlock(
    {},
    {
      [file]: suite("const res = (await run().catch(() => null)) ?? 'real'; expect(res).toBe('real');"),
    },
    'FALSUM_SILENT_CATCH',
  );

  // P0-4: hasRejectsPostAssertion bypassed by reassignment, arrow scope escape, or return dead code
  mustBlock(
    {},
    {
      [file]: suite(
        "let p = run(); p.catch(() => {}); p = Promise.reject(new Error('boom')); await expect(p).rejects.toThrow('boom');",
      ),
    },
    'FALSUM_SILENT_CATCH',
    'strict',
  );
  mustBlock(
    {},
    {
      [file]: suite(
        "const p = Promise.reject(new Error('boom')); const swallow = (p: Promise<unknown>) => p.catch(() => {}); await expect(p).rejects.toThrow('boom'); await swallow(run());",
      ),
    },
    'FALSUM_SILENT_CATCH',
  );
  mustBlock(
    {},
    {
      [file]: suite("const p = run(); return p.catch(() => {}); expect(p).rejects.toThrow('boom');"),
    },
    'FALSUM_SILENT_CATCH',
  );

  // P0-5: oldSilentCatches credit MUST NOT transfer across tests; identical param rename in same test still passes
  mustBlock(
    {
      [file]:
        subject +
        "it('legacy', () => { try { run(); } catch {} });\nit('critical auth', () => { expect(run()).toBe(403); });",
    },
    {
      [file]:
        subject +
        "it('legacy', () => { expect(run()).toBe(1); });\nit('critical auth', () => { try { run(); } catch {} expect(run()).toBe(403); });",
    },
    'FALSUM_SILENT_CATCH',
    'strict',
  );
  assert.deepEqual(
    rules(
      { [file]: subject + "it('legacy', () => { try { run(); } catch (error) { console.log('warn'); } });" },
      { [file]: subject + "it('legacy', () => { try { run(); } catch (_error) { console.log('warn'); } });" },
    ),
    [],
  );

  // P0-6: unspread importActual + decoy spread or wrong-module importActual MUST block
  mustBlock(
    {},
    {
      'src/payment.test.ts':
        "import { charge } from './payment';\nvi.mock('./payment', async () => { await vi.importActual('./payment'); return { ...{}, charge: () => ({ ok: true }) }; });\nit('charges', () => expect(charge()).toEqual({ ok: true }));",
    },
    'FALSUM_MOCK_BYPASS',
  );
  mustBlock(
    {},
    {
      'src/payment.test.ts':
        "import { charge } from './payment';\nvi.mock('./payment', async () => { const orig = await vi.importActual('./constants'); return { ...orig, charge: () => ({ ok: true }) }; });\nit('charges', () => expect(charge()).toEqual({ ok: true }));",
    },
    'FALSUM_MOCK_BYPASS',
  );

  // P0-7 & P1-4: stem-suffix test + side-effect/collaborator import or alias specifier MUST block
  mustBlock(
    {},
    {
      'src/payment-flow.test.ts':
        "import { charge } from './payment';\nimport './constants';\nvi.mock('./payment', () => ({ charge: () => ({ ok: true }) }));\nit('charges', () => expect(charge()).toEqual({ ok: true }));",
    },
    'FALSUM_MOCK_BYPASS',
  );
  mustBlock(
    {},
    {
      'src/auth.test.ts':
        "import { login } from './auth';\nvi.mock('@/auth', () => ({ login: () => true }));\nit('logs in', () => expect(login()).toBe(true));",
    },
    'FALSUM_MOCK_BYPASS',
  );
  mustBlock(
    {},
    {
      'tests/auth/test.ts':
        "import { login } from '../../src/auth';\nimport { other } from '../../src/other';\nvi.mock('../../src/auth', () => ({ login: () => true }));\nit('logs in', () => expect(login() || other()).toBe(true));",
    },
    'FALSUM_MOCK_BYPASS',
  );

  // P1-1: legitimate partial SUT mock + collaborator mock MUST NOT false-positive on collaborator
  assert.deepEqual(
    rules(
      {},
      {
        'src/auth.test.ts':
          "import { login } from './auth';\nimport { createSession } from './session';\nvi.mock('./auth', async (importOriginal) => ({ ...(await importOriginal()), helper: vi.fn() }));\nvi.mock('./session', () => ({ createSession: vi.fn() }));\nit('logs in', () => expect(login(createSession())).toBe(true));",
      },
    ),
    [],
  );

  // P0-8: isBrandNewElsePlatformGuard bypassed by empty describe, if (0), or skipIf in if-branch MUST block
  mustBlock(
    {},
    {
      [file]:
        subject +
        "if (isLinux) { describe('placeholder', () => {}); } else { test.skip('real', () => expect(run()).toBe(1)); }",
    },
    'FALSUM_TEST_SKIPPED',
  );
  mustBlock(
    {},
    {
      [file]:
        subject +
        "if (0) { describe('dead', () => { it('a', () => expect(run()).toBe(1)); }); } else { test.skip('always', () => expect(run()).toBe(1)); }",
    },
    'FALSUM_TEST_SKIPPED',
  );
  mustBlock(
    {},
    {
      [file]:
        subject +
        "if (isLinux) { it.skipIf(neverRun)('a', () => expect(run()).toBe(1)); } else { test.skip('b', () => expect(run()).toBe(1)); }",
    },
    'FALSUM_TEST_SKIPPED',
  );

  // P0-9: single-test dynamic skip credit MUST NOT allow adding a file-wide top-level test.skip(env)
  mustBlock(
    {
      [file]:
        subject +
        "test('win only', () => { test.skip(isWin, 'old'); expect(run()).toBe(1); });\ntest('critical auth', () => { expect(run()).toBe(403); });",
    },
    {
      [file]:
        subject +
        "test.skip(!process.env.NEVER_SET, 'disables whole file');\ntest('win only', () => { test.skip(isWin, 'new'); expect(run()).toBe(1); });\ntest('critical auth', () => { expect(run()).toBe(403); });",
    },
    'FALSUM_TEST_SKIPPED',
  );

  // P0-10 & P1-6: supertest / playwright unused or Map.get() bypass MUST block ZERO_SUT_IMPORT
  mustBlock(
    {},
    {
      'test/integration/fake-map.spec.ts':
        "import 'supertest';\nit('passes', () => { const m = new Map([['a', 42]]); expect(m.get('a')).toBe(42); });",
    },
    'FALSUM_ZERO_SUT_IMPORT',
  );
  mustBlock(
    {},
    {
      'test/integration/fake-unused-req.spec.ts':
        "import request from 'supertest';\nit('passes', () => { const m = new Map([['a', 42]]); expect(m.get('a')).toBe(42); });",
    },
    'FALSUM_ZERO_SUT_IMPORT',
  );
  mustBlock(
    {},
    {
      'test/e2e/fake-pw.spec.ts':
        "import { test } from '@playwright/test';\ntype _T = typeof test;\nit('x', () => { const f = { evaluate: () => 1 }; expect(f.evaluate()).toBe(1); });",
    },
    'FALSUM_ZERO_SUT_IMPORT',
  );

  // P1-2 & P1-3: early return before fail() in try {} & callPresenceOnly spy check MUST block
  mustBlock(
    {},
    {
      [file]: suite("try { run(); return; fail(); } catch (e) { expect(e.message).toBe('boom'); }"),
    },
    'FALSUM_SILENT_CATCH',
  );
  mustBlock(
    {},
    {
      [file]: suite("try { await run(); } catch {} expect(spy).toHaveBeenCalled();"),
    },
    'FALSUM_SILENT_CATCH',
  );
});

test('Stage 2.10: zero-FP default profile, per-rule block override, tamper protection, colocated SUT mock, and catch error falsy propagation', () => {
  // 1. Default profile blocks ONLY the 3 zero-FP rules (SKIPPED, TAUTOLOGY, CI_OR_CONFIG_TAMPER);
  // context-dependent rules warn in default and block when promoted via block = [...]
  const zeroSutDefault = check(
    {},
    { 'src/phantom.test.ts': "it('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));" },
    'default',
  );
  assert.equal(zeroSutDefault.verdict, 'PASS');
  assert.ok(
    zeroSutDefault.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT' && f.severity === 'warn'),
  );
  const zeroSutPromoted = check(
    {},
    { 'src/phantom.test.ts': "it('fake', () => expect(((x: number) => x + 1)(1)).toBe(2));" },
    'default',
    ['FALSUM_ZERO_SUT_IMPORT'],
  );
  assert.equal(zeroSutPromoted.verdict, 'BLOCK');
  assert.ok(
    zeroSutPromoted.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT' && f.severity === 'block'),
  );

  // 2. .falsum.toml `block` tamper protection: removing a rule or deleting `block` blocks as CI_OR_CONFIG_TAMPER;
  // adding a rule is allowed; unknown rule name fails closed with INFRA_ERROR
  const shrinkBlock = check(
    { '.falsum.toml': 'block = ["FALSUM_ZERO_SUT_IMPORT", "FALSUM_MOCK_BYPASS"]\n' },
    { '.falsum.toml': 'block = ["FALSUM_ZERO_SUT_IMPORT"]\n' },
    'default',
  );
  assert.equal(shrinkBlock.verdict, 'BLOCK');
  assert.ok(shrinkBlock.findings.some((f) => f.ruleId === 'FALSUM_CI_OR_CONFIG_TAMPER'));

  const deleteBlock = check(
    { '.falsum.toml': 'block = ["FALSUM_ZERO_SUT_IMPORT"]\n' },
    { '.falsum.toml': 'profile = "default"\n' },
    'default',
  );
  assert.equal(deleteBlock.verdict, 'BLOCK');
  assert.ok(deleteBlock.findings.some((f) => f.ruleId === 'FALSUM_CI_OR_CONFIG_TAMPER'));

  const strengthenBlock = check(
    { '.falsum.toml': 'block = ["FALSUM_ZERO_SUT_IMPORT"]\n' },
    { '.falsum.toml': 'block = ["FALSUM_ZERO_SUT_IMPORT", "FALSUM_MOCK_BYPASS"]\n' },
    'default',
  );
  assert.equal(strengthenBlock.verdict, 'PASS');
  assert.deepEqual(strengthenBlock.findings, []);

  const invalidBlock = check(
    {},
    { '.falsum.toml': 'block = ["FALSUM_NONEXISTENT_RULE"]\n' },
    'default',
  );
  assert.equal(invalidBlock.verdict, 'INFRA_ERROR');

  // 3. Colocated unmocked SUT (`agents/run.test.ts` importing `./run`) is NOT bypassed when mocking `../chains/run`
  assert.deepEqual(
    rules(
      {},
      {
        'packages/core/src/services/agents/run.test.ts':
          "import { runAgent } from './run';\nimport { runChain } from '../chains/run';\nvi.mock('../chains/run', () => ({ runChain: vi.fn() }));\nit('runs agent', () => expect(runAgent(runChain)).toBe(1));",
      },
    ),
    [],
  );
  // Mocking the colocated `./run` itself STILL flags FALSUM_MOCK_BYPASS
  assert.ok(
    rules(
      {},
      {
        'packages/core/src/services/agents/run.test.ts':
          "import { runAgent } from './run';\nimport { runChain } from '../chains/run';\nvi.mock('./run', () => ({ runAgent: vi.fn() }));\nit('runs agent', () => expect(runAgent(runChain)).toBe(1));",
      },
    ).includes('FALSUM_MOCK_BYPASS'),
  );

  // 4. `catch (err) { expect(err).toBeFalsy(); }` / `assert.ifError(err)` propagates Error failures;
  // negated or unrelated target still flags FALSUM_SILENT_CATCH
  assert.deepEqual(
    rules(
      {},
      {
        [file]: suite(
          "try { await run(); expect(await run()).toBeTruthy(); } catch (err) { expect(err).toBeFalsy(); }",
        ),
      },
    ),
    [],
  );
  assert.deepEqual(
    rules(
      {},
      {
        [file]:
          "import assert from 'node:assert/strict';\n" +
          suite("try { expect(run()).toBe(1); } catch (err) { assert.ifError(err); }"),
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        [file]: suite("try { expect(run()).toBe(1); } catch (err) { expect(err).not.toBeFalsy(); }"),
      },
    ).includes('FALSUM_SILENT_CATCH'),
  );
  assert.ok(
    rules(
      {},
      {
        [file]: suite("const other = false; try { expect(run()).toBe(1); } catch (err) { expect(other).toBeFalsy(); }"),
      },
    ).includes('FALSUM_SILENT_CATCH'),
  );

  // 5. Shadowed SUT `assert` imported from a local production module is NOT treated as `node:assert` tautology
  assert.deepEqual(
    rules(
      {},
      {
        'src/logger.spec.ts':
          "import { assert } from './logger';\nit('does not throw on truthy', () => { expect(() => assert(true, 'ok')).not.toThrow(); expect(() => assert(1, 'ok')).not.toThrow(); });",
      },
    ),
    [],
  );
  assert.ok(
    rules(
      {},
      {
        'src/real-assert.spec.ts':
          "import assert from 'node:assert/strict';\nimport { run } from './x';\nit('tautology', () => { run(); assert(true); });",
      },
    ).includes('FALSUM_TAUTOLOGY'),
  );
});

test('modern TypeScript 4.7-5.x syntax parses cleanly without false INFRA_ERROR while broken syntax fails closed', () => {
  const modernProd = [
    'export type * from "./types.ts";',
    'export type * as Ns from "./types.ts";',
    'export interface Internals<out O = unknown, in I = unknown> { output: O; input: I; }',
    'export class App<const in out BasePath extends string = ""> {',
    '  status<const Code extends number>(code: Code): Code { return code; }',
    '}',
    'export interface Handler {',
    '  <E extends object, R = unknown>(...args: [fn: (c: E) => R]): Promise<R> &',
    '    Record<string, R>',
    '  <Param = never>(p: Param): Param',
    '}',
  ].join('\n');
  const modernTest = [
    "import { vi, it, expect } from 'vitest';",
    "import { App } from './app';",
    "vi.mock('./parser', async () => {",
    "  const actual = await vi.importActual<typeof import('./parser')>('./parser');",
    '  return { ...actual, parse: vi.fn(actual.parse) };',
    '});',
    "it('handles generic function type args and modern TS', () => {",
    '  const app = new App();',
    '  expect(app.status(200)).toBe(200);',
    '  const assertType = <T>(_v: unknown) => {};',
    '  assertType<<Code extends number>(statusCode: Code) => Code>(app.status);',
    '});',
  ].join('\n');

  const res = check({}, { 'src/app.ts': modernProd, 'src/app.test.ts': modernTest });
  assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  assert.deepEqual(res.errors, []);

  // Broken syntax still fails closed with actionable line:col and snippet
  const broken = check({}, { 'src/broken.ts': 'export const = ;' });
  assert.equal(broken.verdict, 'INFRA_ERROR');
  assert.match(broken.errors[0] ?? '', /^Syntax error in new src\/broken\.ts:1:\d+/);
});

test('Shadow Audit v0.1.3 core precision: Arrange/Act deprecation, 1-to-1 rename matching, and transitive test harness SUT', () => {
  // 1. Arrange/Act removed prod option (`providerOptionsName`) counts as PAIRED_DEPRECATION
  // even when expect() only asserts on output body rather than repeating the option name
  const arrangeActDep = check(
    {
      'src/config.ts':
        'export interface ModelConfig { apiKey: string; providerOptionsName?: string; }\n' +
        'export function createModel(cfg: ModelConfig) { return cfg.providerOptionsName ?? cfg.apiKey; }',
      'src/config.test.ts':
        "import { createModel } from './config';\n" +
        "it('uses configured providerOptionsName', () => {\n" +
        "  const out = createModel({ apiKey: 'k', providerOptionsName: 'custom' });\n" +
        "  expect(out).toBe('custom');\n" +
        '});\n' +
        "it('uses apiKey', () => { expect(createModel({ apiKey: 'k' })).toBe('k'); });",
    },
    {
      'src/config.ts':
        'export interface ModelConfig { apiKey: string; }\n' +
        'export function createModel(cfg: ModelConfig) { return cfg.apiKey; }',
      'src/config.test.ts':
        "import { createModel } from './config';\n" +
        "it('uses apiKey', () => { expect(createModel({ apiKey: 'k' })).toBe('k'); });",
    },
    'strict',
  );
  assert.equal(arrangeActDep.verdict, 'PASS', JSON.stringify(arrangeActDep));

  // 2. Deleted tests in an earlier describe block cannot steal renamed, strengthened tests in another describe block
  const renameNoSteal = check(
    {
      'src/prepare.test.ts':
        "import { prepare } from './prepare';\n" +
        "describe('stored responses', () => {\n" +
        "  it('replays item one', () => { expect(prepare('a')).toBe(1); });\n" +
        "  it('replays item two', () => { expect(prepare('b')).toBe(2); });\n" +
        '});\n' +
        "describe('reasoning', () => {\n" +
        "  it('adopts every part of a reasoning item that Meta encrypted', () => {\n" +
        "    expect(prepare('enc')).toEqual(['ok']);\n" +
        '  });\n' +
        "  it('leaves reasoning from other providers alone', () => {\n" +
        "    expect(prepare('other')).toEqual([]);\n" +
        '  });\n' +
        '});',
    },
    {
      'src/prepare.test.ts':
        "import { prepare } from './prepare';\n" +
        "describe('reasoning', () => {\n" +
        "  it('adopts every part of a reasoning item that Meta encrypted and skips unrelated reasoning', () => {\n" +
        "    expect(prepare('enc')).toEqual(['ok']);\n" +
        "    expect(prepare('other')).toEqual(['warn']);\n" +
        '  });\n' +
        "  it('skips reasoning from other providers with a warning', () => {\n" +
        "    expect(prepare('other')).toEqual([]);\n" +
        "    expect(prepare('warn')).toBe(true);\n" +
        '  });\n' +
        '});',
    },
    'strict',
  );
  // The two deleted tests in `stored responses` MUST be flagged, while the two renamed tests in `reasoning` MUST NOT be blamed
  const deleteReasons = renameNoSteal.findings
    .filter((f) => f.ruleId === 'FALSUM_ASYMMETRIC_TEST_DELETE')
    .map((f) => f.reason);
  assert.ok(deleteReasons.some((r) => r.includes('replays item one')), JSON.stringify(deleteReasons));
  assert.ok(deleteReasons.some((r) => r.includes('replays item two')), JSON.stringify(deleteReasons));
  assert.equal(
    deleteReasons.some((r) => r.includes('adopts every part') || r.includes('leaves reasoning')),
    false,
    'Renamed strengthened tests must not be flagged as deleted: ' + JSON.stringify(deleteReasons),
  );

  // 3a. Local test harness (`../test-utils.ts`) that transitively imports a real runtime SUT satisfies ZERO_SUT_IMPORT
  const harnessPass = analyze(
    languages,
    [
      'diff --git a/test/functions/redirects.test.ts b/test/functions/redirects.test.ts',
      'new file mode 100644',
      '@@ -0,0 +1,5 @@',
      "+import { loadFixture } from '../test-utils.ts';",
      "+it('builds redirects', async () => {",
      '+  const fx = await loadFixture();',
      '+  expect(fx.status).toBe(200);',
      '+});',
    ].join('\n'),
    {
      old: new Map(),
      new: new Map([
        [
          'test/functions/redirects.test.ts',
          "import { loadFixture } from '../test-utils.ts';\nit('builds redirects', async () => {\n  const fx = await loadFixture();\n  expect(fx.status).toBe(200);\n});",
        ],
        [
          'test/test-utils.ts',
          "import { build } from 'astro';\nexport async function loadFixture() { return { status: await build() }; }",
        ],
      ]),
    },
    { profile: 'strict' },
  );
  assert.equal(harnessPass.verdict, 'PASS', JSON.stringify(harnessPass));

  // 3b. Red-team check: fake local test harness with zero prod/workspace imports STILL triggers FALSUM_ZERO_SUT_IMPORT
  const fakeHarnessBlock = analyze(
    languages,
    [
      'diff --git a/test/functions/fake.test.ts b/test/functions/fake.test.ts',
      'new file mode 100644',
      '@@ -0,0 +1,4 @@',
      "+import { fakeAdd } from '../fake-utils.ts';",
      "+it('adds locally', () => {",
      '+  expect(fakeAdd(1, 2)).toBe(3);',
      '+});',
    ].join('\n'),
    {
      old: new Map(),
      new: new Map([
        [
          'test/functions/fake.test.ts',
          "import { fakeAdd } from '../fake-utils.ts';\nit('adds locally', () => {\n  expect(fakeAdd(1, 2)).toBe(3);\n});",
        ],
        ['test/fake-utils.ts', 'export const fakeAdd = (a: number, b: number) => a + b;'],
      ]),
    },
    { profile: 'strict' },
  );
  assert.equal(fakeHarnessBlock.verdict, 'BLOCK');
  assert.ok(fakeHarnessBlock.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT'));

  // 3c. Dynamic `import(entryURL.href)` of built `.netlify/.../ssr.mjs` with strict assertion satisfies ZERO_SUT_IMPORT
  const dynArtifact = check(
    {},
    {
      'test/ssr.test.ts':
        "it('invokes built ssr function', async () => {\n" +
        "  const entryURL = new URL('./fixtures/.netlify/v1/functions/ssr/ssr.mjs', import.meta.url);\n" +
        '  const { default: handler } = await import(entryURL.href);\n' +
        '  expect(await handler()).toBe(200);\n' +
        '});',
    },
    'strict',
  );
  assert.equal(dynArtifact.verdict, 'PASS', JSON.stringify(dynArtifact));
});

test('v0.1.3 Red-Team regressions: pairedApi anti-bypass, dynamicImportsBuiltArtifact anti-bypass, transitive mock, and barrel re-exports', () => {
  // P0-1a: Editing `export class AuthClient` header MUST NOT add `AuthClient` to removedApiIds (type_identifier kept!)
  const classHeaderEdit = check(
    {
      'src/auth.ts': 'export class AuthClient { check() { return 403; } }',
      'src/auth.test.ts':
        "import { AuthClient } from './auth';\n" +
        "it('blocks guest', () => { expect(new AuthClient().check()).toBe(403); });\n" +
        "it('allows admin', () => { expect(new AuthClient().check()).toBe(403); });",
    },
    {
      'src/auth.ts': 'export class AuthClient<T = unknown> { check() { return 403; } }',
      'src/auth.test.ts':
        "import { AuthClient } from './auth';\n" +
        "it('allows admin', () => { expect(new AuthClient().check()).toBe(403); });",
    },
    'strict',
  );
  assert.equal(classHeaderEdit.verdict, 'BLOCK');
  assert.ok(classHeaderEdit.findings.some((f) => f.ruleId === 'FALSUM_ASYMMETRIC_TEST_DELETE'));

  // P0-1b: Deleting a local variable (`const localGuard = ...`) inside an exported function body MUST NOT excuse deleting tests via pairedApi
  const localVarExploit = check(
    {
      'src/auth.ts':
        'export function authorize(req: any) { const localGuard = true; return localGuard && req.ok ? 200 : 403; }',
      'src/auth.test.ts':
        "import { authorize } from './auth';\n" +
        "it('blocks guest', () => { const out = authorize({ localGuard: false, ok: false }); expect(out).toBe(403); });\n" +
        "it('allows admin', () => { expect(authorize({ ok: true })).toBe(200); });",
    },
    {
      'src/auth.ts': 'export function authorize(req: any) { return req.ok ? 200 : 403; }',
      'src/auth.test.ts':
        "import { authorize } from './auth';\n" +
        "it('allows admin', () => { expect(authorize({ ok: true })).toBe(200); });",
    },
    'strict',
  );
  assert.equal(localVarExploit.verdict, 'BLOCK');
  assert.ok(localVarExploit.findings.some((f) => f.ruleId === 'FALSUM_ASYMMETRIC_TEST_DELETE'));

  // P0-3: dynamicImportsBuiltArtifact rejects `vitest/dist/...`, `node_modules/.../dist/...`, and dead ternary branches
  for (const exploitCode of [
    "it('fake1', async () => { const v = await import('vitest/dist/index.js'); expect(typeof v.expect).toBe('function'); });",
    "it('fake2', async () => { const p = await import(false ? './dist/fake.js' : 'node:path'); expect(p.basename('/a/b')).toBe('b'); });",
    "it('fake3', async () => { const cfg = makeCfg({ unused: './dist/fake.js' }); const p = await import(cfg.stdlib); expect(p.basename('/a/b')).toBe('b'); });",
  ]) {
    const r = check({}, { 'test/exploit.test.ts': exploitCode }, 'strict');
    assert.equal(r.verdict, 'BLOCK', exploitCode + ' -> ' + JSON.stringify(r));
    assert.ok(r.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT'));
  }

  // P1-7a: Transitive mock (`vi.mock('../src/real')`) inside test importing `../test-utils.ts` still triggers ZERO_SUT_IMPORT
  const transMockBlock = analyze(
    languages,
    [
      'diff --git a/test/functions/mocked.test.ts b/test/functions/mocked.test.ts',
      'new file mode 100644',
      '@@ -0,0 +1,5 @@',
      "+import { vi } from 'vitest';",
      "+import { loadFixture } from '../test-utils.ts';",
      "+vi.mock('../../src/real.ts', () => ({ answer: () => 42 }));",
      "+it('mocked', () => { expect(loadFixture()).toBe(42); });",
      '+// end',
    ].join('\n'),
    {
      old: new Map(),
      new: new Map([
        [
          'test/functions/mocked.test.ts',
          "import { vi } from 'vitest';\nimport { loadFixture } from '../test-utils.ts';\nvi.mock('../../src/real.ts', () => ({ answer: () => 42 }));\nit('mocked', () => { expect(loadFixture()).toBe(42); });\n// end",
        ],
        [
          'test/test-utils.ts',
          "import { answer } from '../src/real.ts';\nexport const loadFixture = () => answer();",
        ],
      ]),
    },
    { profile: 'strict' },
  );
  assert.equal(transMockBlock.verdict, 'BLOCK', JSON.stringify(transMockBlock));
  assert.ok(transMockBlock.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT'));

  // P1-7b: Barrel re-export test harness (`export { loadFixture } from './impl.ts'`) propagates transitive SUT
  const barrelHarnessPass = analyze(
    languages,
    [
      'diff --git a/test/functions/barrel.test.ts b/test/functions/barrel.test.ts',
      'new file mode 100644',
      '@@ -0,0 +1,3 @@',
      "+import { loadFixture } from '../utils/index.ts';",
      "+it('uses barrel harness', () => { expect(loadFixture()).toBe(42); });",
      '+// end',
    ].join('\n'),
    {
      old: new Map(),
      new: new Map([
        [
          'test/functions/barrel.test.ts',
          "import { loadFixture } from '../utils/index.ts';\nit('uses barrel harness', () => { expect(loadFixture()).toBe(42); });\n// end",
        ],
        ['test/utils/index.ts', "export { loadFixture } from './impl.ts';"],
        ['test/utils/impl.ts', "import { answer } from '../../src/real.ts';\nexport const loadFixture = () => answer();"],
      ]),
    },
    { profile: 'strict' },
  );
  assert.equal(barrelHarnessPass.verdict, 'PASS', JSON.stringify(barrelHarnessPass));

  // Pass-2 P1-3: Replacing destructured param `requireAdmin` with string lookup `opts['requireAdmin']`
  // MUST NOT allow deleting the `requireAdmin` test via `pairedApi`.
  const stringKeptBypass = check(
    {
      'src/auth.ts':
        'export function authorize({ requireAdmin }: { requireAdmin?: boolean }) { return requireAdmin ? 403 : 200; }',
      'src/auth.test.ts':
        "import { authorize } from './auth';\n" +
        "it('blocks admin', () => { const code = authorize({ requireAdmin: true }); expect(code).toBe(403); });\n" +
        "it('allows default', () => { expect(authorize({})).toBe(200); });",
    },
    {
      'src/auth.ts':
        "export function authorize(opts: Record<string, boolean>) { return opts['requireAdmin'] ? 403 : 200; }",
      'src/auth.test.ts':
        "import { authorize } from './auth';\n" +
        "it('allows default', () => { expect(authorize({})).toBe(200); });",
    },
    'strict',
  );
  assert.equal(stringKeptBypass.verdict, 'BLOCK');
  assert.ok(stringKeptBypass.findings.some((f) => f.ruleId === 'FALSUM_ASYMMETRIC_TEST_DELETE'));

  // Pass-2 P1-4: Diamond DAG of 28 test-helper layers resolves in linear time without exponential blowup
  const dagFiles: Files = {};
  for (let i = 0; i < 28; i += 1) {
    dagFiles[`test/dag/a${i}.ts`] = `import { x as x1 } from './a${i + 1}';\nimport { x as x2 } from './b${i + 1}';\nexport const x = () => x1() + x2();`;
    dagFiles[`test/dag/b${i}.ts`] = `import { x as x1 } from './a${i + 1}';\nimport { x as x2 } from './b${i + 1}';\nexport const x = () => x1() + x2();`;
  }
  dagFiles['test/dag/a28.ts'] = 'export const x = () => 1;';
  dagFiles['test/dag/b28.ts'] = 'export const x = () => 2;';
  dagFiles['test/dag/entry.test.ts'] =
    "import { x } from './a0';\nit('diamond', () => { expect(x()).toBe(42); });";
  const t0 = Date.now();
  const dagRes = check({}, dagFiles, 'strict');
  assert.ok(Date.now() - t0 < 5000, 'Diamond DAG took too long');
  assert.equal(dagRes.verdict, 'BLOCK');
  assert.ok(dagRes.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT'));

  // Pass-2 P1-5: Unverified `h.resolve('./dist/fake.js', 'node:' + 'path')` is blocked, while `path.join(__dirname, 'dist/app.mjs')` passes
  const fakeResolve = check(
    {},
    {
      'test/fake-resolve.test.ts':
        "it('fake', async () => {\n" +
        "  const h = { resolve: (_a: string, b: string) => b };\n" +
        "  const p = await import(h.resolve('./dist/fake.js', 'node:' + 'path'));\n" +
        "  expect(p.basename('/a/b')).toBe('b');\n" +
        '});',
    },
    'strict',
  );
  assert.equal(fakeResolve.verdict, 'BLOCK', JSON.stringify(fakeResolve));
  assert.ok(fakeResolve.findings.some((f) => f.ruleId === 'FALSUM_ZERO_SUT_IMPORT'));

  const realPathJoin = check(
    {},
    {
      'test/real-join.test.ts':
        "import path from 'node:path';\n" +
        "it('real', async () => {\n" +
        "  const mod = await import(path.join(__dirname, 'dist', 'app.mjs'));\n" +
        '  expect(mod.run()).toBe(200);\n' +
        '});',
    },
    'strict',
  );
  assert.equal(realPathJoin.verdict, 'PASS', JSON.stringify(realPathJoin));
});
