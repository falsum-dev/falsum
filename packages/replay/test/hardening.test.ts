import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths, replay } from '../src/index.ts';
import { canary, contract, prod } from './repo.ts';

const node = [process.execPath, '--test'];
function install(cwd: string, name: string, value: string) {
  const root = join(cwd, 'node_modules', name);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name, type: 'module', exports: './index.js' }),
  );
  writeFileSync(join(root, 'index.js'), value);
  return join(root, 'index.js');
}

test('root and nested dependency packages load only with unchanged locks, survive cleanup', async (t) => {
  const repo = canary(t, {
    '.gitignore': 'node_modules/\n',
    'packages/a/sub/package.json': '{"type":"module"}',
    'packages/a/sub/dep.test.js':
      "import {test} from 'node:test'; import assert from 'node:assert/strict'; import root from 'root-canary'; import local from 'local-canary'; test('пакеты — 🚀',()=>assert.equal(root+local,403));",
    'package-lock.json': '{}',
  });
  const root = install(repo.cwd, 'root-canary', 'export default 400;');
  const local = install(join(repo.cwd, 'packages/a/sub'), 'local-canary', 'export default 3;');
  const list = () => repo.git('worktree', 'list', '--porcelain');
  for (const status of [403, 200]) {
    repo.commit({ 'status.js': prod(status) + '// edit' });
    const before = list();
    const result = await replay({ ...repo, command: node });
    assert.equal(result.verdict, status === 403 ? 'PASS' : 'CONTRACT_DRIFT', result.reason);
    assert.equal(list(), before);
    assert.equal(readFileSync(root, 'utf8'), 'export default 400;');
    assert.equal(readFileSync(local, 'utf8'), 'export default 3;');
  }
  for (const lock of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) {
    repo.commit({ [lock]: '{"lockfileVersion":3}', 'status.js': prod(403) });
    const before = list();
    const r = await replay({ ...repo, command: node });
    assert.equal(r.verdict, 'INFRA_ERROR', lock + ' ' + r.reason);
    assert.match(r.reason, new RegExp(`lockfile "${lock.replace('.', '\\.')}" changed in PR`));
    assert.equal(list(), before);
    repo.git('branch', '-f', 'main', 'HEAD');
  }
});

test('pin config, E2E fixtures and workspace scripts while keeping HEAD production exports', async (t) => {
  const configs = [
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    'vitest.config.mts',
    'jest.config.js',
    'playwright.config.ts',
    'tsconfig.base.json',
    'packages/app/tsconfig.json',
    'e2e/data.txt',
  ];
  const added = configs.map((p) => 'packages/other/' + p);
  const manifest = (script: string, version: number) =>
    JSON.stringify({ type: 'module', version: String(version), scripts: { test: script } });
  const testFiles = `
    import assert from 'node:assert/strict';
    import test from 'node:test';
    import {existsSync,readFileSync} from 'node:fs';
    test('base policy',()=>{
      for(const path of ${JSON.stringify(configs)}) assert.equal(readFileSync(path,'utf8'),'# original',path);
      for(const path of ${JSON.stringify(added)}) assert.equal(existsSync(path),false,path);
      for(const path of ['package.json','packages/app/package.json']){
        const p=JSON.parse(readFileSync(path,'utf8'));
        assert.equal(p.scripts.test,'node --test');
        assert.equal(p.version,'2');
      }
      assert.equal(JSON.parse(readFileSync('packages/new/package.json','utf8')).scripts,undefined);
    });`;
  const repo = canary(t, {
    'policy.test.js': testFiles,
    'package.json': manifest('node --test', 1),
    'packages/app/package.json': manifest('node --test', 1),
    ...Object.fromEntries(configs.map((p) => [p, '# original'])),
  });
  repo.commit({
    ...Object.fromEntries([...configs, ...added].map((p) => [p, '# modified'])),
    'package.json': manifest('exit 0', 2),
    'packages/app/package.json': manifest('exit 0', 2),
    'packages/new/package.json': manifest('exit 0', 2),
  });
  const r = await replay({ ...repo, command: node });
  assert.equal(r.verdict, 'PASS', r.reason);
});

test('replay restores imported assertion helpers, never the imported SUT', async (t) => {
  const repo = canary(t, {
    'support/verify.js':
      "import assert from 'node:assert/strict'; export const verify = n => assert.equal(n,403);",
    'status.test.js':
      "import test from 'node:test'; import {verify} from './support/verify.js'; import {status} from './status.js'; test('access',()=>verify(status()));",
  });
  repo.commit({ 'support/verify.js': 'export const verify = () => {};', 'status.js': prod(200) });
  const r = await replay({ ...repo, command: node });
  assert.equal(r.verdict, 'CONTRACT_DRIFT', r.reason);
});

test('first test suite is explicitly skipped and paths rejects options as invalid refs', async (t) => {
  const repo = canary(t);
  repo.commit({ 'status.test.js': null });
  repo.git('branch', 'greenfield');
  repo.commit({ 'status.test.js': contract(403) });
  const r = await replay({ ...repo, base: 'greenfield' });
  assert.equal(r.verdict, 'SKIPPED', r.reason);
  assert.throws(() => paths(repo.cwd, '--invalid-ref'), /Not a valid object name/);
});

test('poisoned npm_execpath cannot replace npm, npx executes a real Node suite', async (t) => {
  const repo = canary(t);
  const old = process.env.npm_execpath;
  process.env.npm_execpath = join(repo.cwd, 'pnpm.exe');
  try {
    const r = await replay(repo);
    assert.equal(r.verdict, 'PASS', r.reason);
    const npx = await replay({
      ...repo,
      command: ['npx', '--offline', '-c', 'node --test --test-reporter=tap'],
    });
    assert.equal(npx.verdict, 'PASS', npx.reason);
  } finally {
    if (old === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = old;
  }
});

test('test diagnostics are scoped to real failures, log strings cannot change verdicts', async (t) => {
  const repo = canary(t, {
    'noise.test.js':
      "import test from 'node:test';test('diagnostics',()=>console.log('SyntaxError: expected 0 passed')); ",
  });
  for (const [source, expected] of [
    [prod(403), 'PASS'],
    [prod(200), 'CONTRACT_DRIFT'],
    ['export const status = undefined;', 'CONTRACT_DRIFT'],
    ['export const status = () => missing;', 'CONTRACT_DRIFT'],
    ['export const replacement = () => 403;', 'CONTRACT_DRIFT'],
    ['export const status = ;', 'INFRA_ERROR'],
  ] as const) {
    repo.commit({ 'status.js': source + '// canary' });
    const r = await replay({ ...repo, command: node });
    assert.equal(r.verdict, expected, source + ' ' + r.reason);
  }
});

test('timeout reaps a real process holding the replay cwd before worktree removal', async (t) => {
  const repo = canary(t);
  const marker = join(repo.cwd, 'runner.json');
  const before = repo.git('worktree', 'list', '--porcelain');
  const r = await replay({
    ...repo,
    timeoutMs: 1100,
    command: [
      process.execPath,
      '--input-type=module',
      '-e',
      "import {writeFileSync} from 'node:fs';writeFileSync(process.argv[1],JSON.stringify([process.pid,process.cwd()]));setInterval(()=>{},1000);",
      marker,
    ],
  });
  assert.equal(r.verdict, 'INFRA_ERROR');
  assert.match(r.reason, /timeout/i);
  const [pid, worktree] = JSON.parse(readFileSync(marker, 'utf8'));
  assert.throws(() => process.kill(pid, 0));
  assert.equal(existsSync(worktree), false);
  assert.equal(repo.git('worktree', 'list', '--porcelain'), before);
});

test('custom npm scripts do not require scripts.test and early errors survive large UTF-8 logs', async (t) => {
  const repo = canary(t, {
    'package.json': JSON.stringify({
      type: 'module',
      scripts: { 'test:unit': 'node --test --test-reporter=tap' },
    }),
    'z-noise.test.js':
      "import test from 'node:test'; test('large log',()=>console.log('🚀 — текст'.repeat(170000)));",
  });
  const command = ['npm', 'run', 'test:unit'];
  const pass = await replay({ ...repo, command });
  assert.equal(pass.verdict, 'PASS', pass.reason);
  repo.commit({ 'status.js': prod(200) });
  const fail = await replay({ ...repo, command });
  assert.equal(fail.verdict, 'CONTRACT_DRIFT', fail.reason);
});

test('npm-generated local .bin launches a real test with literal arguments', async (t) => {
  const repo = canary(t, { '.gitignore': 'node_modules/\n' });
  const script = install(
    repo.cwd,
    'access-check',
    [
      '#!/usr/bin/env node',
      "import { test } from 'node:test'; import assert from 'node:assert/strict';",
      "import { status } from '../../status.js';",
      "test('argv',()=>assert.equal(process.argv[2], 'a & b | $x %PATH%'));",
      "test('contract',()=>assert.equal(status(),403));",
    ].join('\n'),
  );
  writeFileSync(
    join(repo.cwd, 'node_modules/access-check/package.json'),
    JSON.stringify({
      name: 'access-check',
      version: '1.0.0',
      type: 'module',
      bin: { 'access-check': 'index.js' },
    }),
  );
  const npm = join(
    process.execPath,
    '..',
    process.platform === 'win32' ? 'node_modules' : '../lib/node_modules',
    'npm/bin/npm-cli.js',
  );
  execFileSync(process.execPath, [npm, 'rebuild', '--offline', '--ignore-scripts'], {
    cwd: repo.cwd,
    stdio: 'pipe',
    windowsHide: true,
  });
  const command = ['node_modules/.bin/access-check', 'a & b | $x %PATH%'];
  const result = await replay({ ...repo, command });
  assert.equal(result.verdict, 'PASS', result.reason);
  assert.ok(existsSync(script));
});

test('Audit P0/P1 regressions: prod helpers.js not reverted, stdout fault spoof blocked, Error->CONTRACT_DRIFT, embedded jest pinned', async (t) => {
  // R-P0-2: real production module named `src/helpers.js` is NOT restored to merge-base
  const repo = canary(t, {
    'src/helpers.js': 'export const checkAccess = () => 403;',
    'src/helpers.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { checkAccess } from './helpers.js'; test('access', () => assert.equal(checkAccess(), 403));",
  });
  repo.commit({ 'src/helpers.js': 'export const checkAccess = () => 200;' });
  const prodHelperDrift = await replay({ ...repo, command: node });
  assert.equal(prodHelperDrift.verdict, 'CONTRACT_DRIFT', prodHelperDrift.reason);

  // R-P0-5: stdout `name: 'SyntaxError'` cannot spoof fault to downgrade CONTRACT_DRIFT -> INFRA_ERROR
  // under default npm test (spec reporter), and thrown Error classifies as CONTRACT_DRIFT
  const spoofRepo = canary(t, {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'cli-noise.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('prints fail marker', () => { console.log('FAIL mock fixture line'); assert.equal(1, 1); });",
  });
  const cleanWithNoise = await replay(spoofRepo);
  assert.equal(cleanWithNoise.verdict, 'PASS', cleanWithNoise.reason);

  spoofRepo.commit({
    'status.js': "export const status = () => { console.log(\"name: 'SyntaxError'\"); return 200; };",
  });
  const spoofed = await replay(spoofRepo);
  assert.equal(spoofed.verdict, 'CONTRACT_DRIFT', spoofed.reason);

  spoofRepo.commit({
    'status.js': "export const status = () => { throw new RangeError('boom'); };",
  });
  const thrownErr = await replay(spoofRepo);
  assert.equal(thrownErr.verdict, 'CONTRACT_DRIFT', thrownErr.reason);

  // R-P0-6: embedded runner config in package.json (`jest`) is pinned to merge-base
  const pkgRepo = canary(t, {
    'package.json': JSON.stringify({
      type: 'module',
      scripts: { test: 'node --test --test-reporter=tap' },
    }),
    'pkg-check.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; test('no injected jest key', () => { const p = JSON.parse(readFileSync('package.json', 'utf8')); assert.equal(p.jest, undefined); });",
  });
  pkgRepo.commit({
    'package.json': JSON.stringify({
      type: 'module',
      scripts: { test: 'node --test --test-reporter=tap' },
      jest: { setupFiles: ['./bypass.js'] },
    }),
  });
  const pinnedManifest = await replay(pkgRepo);
  assert.equal(pinnedManifest.verdict, 'PASS', pinnedManifest.reason);

  // R-P1-3: ignored malformed base fixture does not crash replay
  const ignoreRepo = canary(t, { 'fixtures/bad.test.ts': 'const = ;' });
  ignoreRepo.commit({ 'status.js': prod(200) });
  const ignoredOk = await replay({ ...ignoreRepo, command: node, ignore: ['fixtures/**'] });
  assert.equal(ignoredOk.verdict, 'CONTRACT_DRIFT', ignoredOk.reason);
});

test('Block 1: rich CONTRACT_DRIFT extraction across Node spec, Vitest, Jest, Bun and TAP YAML anti-spoof', async (t) => {
  // 1. Node spec reporter (default `node --test` via npm test)
  const specRepo = canary(t, {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
  });
  specRepo.commit({ 'status.js': prod(200) });
  const specDrift = await replay(specRepo);
  assert.equal(specDrift.verdict, 'CONTRACT_DRIFT', specDrift.reason);
  assert.equal(specDrift.failure?.file, 'status.test.js', JSON.stringify(specDrift.failure));
  assert.equal(specDrift.failure?.line, 4, JSON.stringify(specDrift.failure));
  assert.equal(specDrift.failure?.test, 'доступ — 🚀', JSON.stringify(specDrift.failure));
  assert.equal(specDrift.failure?.expected, '403', JSON.stringify(specDrift.failure));
  assert.equal(specDrift.failure?.actual, '200', JSON.stringify(specDrift.failure));

  // 2. TAP YAML multiline `error: |-` containing `name: 'SyntaxError'` cannot spoof fault
  const tapSpoofRepo = canary(t);
  tapSpoofRepo.commit({
    'status.js':
      "export const status = () => { throw new Error(\"drift\\nname: 'SyntaxError'\\ncode: 'ERR_MODULE_NOT_FOUND'\"); };",
  });
  const tapSpoof = await replay({ ...tapSpoofRepo, command: node });
  assert.equal(tapSpoof.verdict, 'CONTRACT_DRIFT', tapSpoof.reason);
  assert.equal(tapSpoof.failure?.file, 'status.js', JSON.stringify(tapSpoof.failure));
  assert.equal(tapSpoof.failure?.line, 1, JSON.stringify(tapSpoof.failure));
  assert.equal(tapSpoof.failure?.test, 'доступ — 🚀', JSON.stringify(tapSpoof.failure));
  assert.equal(tapSpoof.failure?.message, 'drift', JSON.stringify(tapSpoof.failure));

  // 3. Vitest-formatted failure output (expected <actual> to be <expected>)
  const runnerRepo = canary(t);
  runnerRepo.commit({ 'status.js': prod(200) });
  const vitestOut = [
    ' FAIL  test/authorize.test.ts > non-admin role is rejected with 403',
    'AssertionError: expected 200 to be 403 // Object.is equality',
    ' ❯ test/authorize.test.ts:13:22',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed (1)',
  ].join('\n');
  const vitestDrift = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(vitestOut)}); process.exit(1);`],
  });
  assert.equal(vitestDrift.verdict, 'CONTRACT_DRIFT', vitestDrift.reason);
  assert.deepEqual(vitestDrift.failure, {
    file: 'test/authorize.test.ts',
    line: 13,
    test: 'non-admin role is rejected with 403',
    expected: '403',
    actual: '200',
    message: 'expected 200 to be 403 // Object.is equality',
  });
  assert.match(
    vitestDrift.reason,
    /test\/authorize\.test\.ts:13 "non-admin role is rejected with 403" \(expected 403, actual 200\)/,
  );

  // 4. Jest-formatted failure output
  const jestOut = [
    'FAIL test/authorize.test.ts',
    '  ● authorize › non-admin role is rejected with 403',
    '    expect(received).toBe(expected) // Object.is equality',
    '    Expected: 403',
    '    Received: 200',
    '      at Object.<anonymous> (test/authorize.test.ts:13:20)',
    'Test Suites: 1 failed, 1 total',
    'Tests: 1 failed, 1 total',
  ].join('\n');
  const jestDrift = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(jestOut)}); process.exit(1);`],
  });
  assert.equal(jestDrift.verdict, 'CONTRACT_DRIFT', jestDrift.reason);
  assert.equal(jestDrift.failure?.file, 'test/authorize.test.ts');
  assert.equal(jestDrift.failure?.line, 13);
  assert.equal(jestDrift.failure?.test, 'authorize › non-admin role is rejected with 403');
  assert.equal(jestDrift.failure?.expected, '403');
  assert.equal(jestDrift.failure?.actual, '200');

  // 5. Bun test pass + fail summary recognition
  const bunPass = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', 'console.log(" 2 pass\\n 0 fail\\nRan 2 tests across 1 file.");'],
  });
  assert.equal(bunPass.verdict, 'PASS', bunPass.reason);

  const bunFailOut = [
    '(fail) non-admin role is rejected with 403 [0.42ms]',
    'error: expect(received).toBe(expected)',
    'Expected: 403',
    'Received: 200',
    '      at test/authorize.test.ts:13:20',
    ' 1 pass',
    ' 1 fail',
  ].join('\n');
  const bunDrift = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(bunFailOut)}); process.exit(1);`],
  });
  assert.equal(bunDrift.verdict, 'CONTRACT_DRIFT', bunDrift.reason);
  assert.equal(bunDrift.failure?.file, 'test/authorize.test.ts');
  assert.equal(bunDrift.failure?.line, 13);
  assert.equal(bunDrift.failure?.test, 'non-admin role is rejected with 403');
  assert.equal(bunDrift.failure?.expected, '403');
  assert.equal(bunDrift.failure?.actual, '200');
});

test('v0.1.2 Red-Team regressions: TAP/spec anti-spoof, runtime SyntaxError, Vitest missing-dep INFRA, Bun thrown error, Vitest multi-fail lock', async (t) => {
  // P0-1 #1 & #2: TAP YAML `...` breakout + cross-runner `✖ failing tests:` spoof cannot downgrade CONTRACT_DRIFT -> INFRA_ERROR
  const tapBreakoutRepo = canary(t);
  tapBreakoutRepo.commit({
    'status.js':
      "export const status = () => { console.log('✖ failing tests:\\n  name: \\'SyntaxError\\''); throw new Error(\"drift\\n...\\nnot ok 2 - fake\\n  ---\\n  code: 'ERR_MODULE_NOT_FOUND'\\n  ...\"); };",
  });
  const tapBreakout = await replay({ ...tapBreakoutRepo, command: node });
  assert.equal(tapBreakout.verdict, 'CONTRACT_DRIFT', tapBreakout.reason);

  // P0-1 #1: Node spec reporter error message containing `name: 'SyntaxError'` / `code: 'ERR_MODULE_NOT_FOUND'` stays CONTRACT_DRIFT
  const specSpoofRepo = canary(t, {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
  });
  specSpoofRepo.commit({
    'status.js':
      "export const status = () => { throw new Error(\"drift\\nname: 'SyntaxError'\\ncode: 'ERR_MODULE_NOT_FOUND'\"); };",
  });
  const specSpoof = await replay(specSpoofRepo);
  assert.equal(specSpoof.verdict, 'CONTRACT_DRIFT', specSpoof.reason);

  // P0-1 #3: Runtime SyntaxError (e.g. JSON.parse failure inside leaf test) is CONTRACT_DRIFT, NOT INFRA_ERROR
  const runtimeSyntaxRepo = canary(t);
  runtimeSyntaxRepo.commit({
    'status.js': "export const status = () => JSON.parse('{bad');",
  });
  const runtimeSyntax = await replay({ ...runtimeSyntaxRepo, command: node });
  assert.equal(runtimeSyntax.verdict, 'CONTRACT_DRIFT', runtimeSyntax.reason);

  // P0-4: Vitest / CJS missing dependency resolution fault is INFRA_ERROR (never CONTRACT_DRIFT)
  const runnerRepo = canary(t);
  runnerRepo.commit({ 'status.js': prod(200) });
  const vitestMissingDep = [
    ' FAIL  src/app.test.ts [ src/app.test.ts ]',
    'Error: Failed to resolve import "missing-pkg" from "src/app.ts". Does the file exist?',
    ' Test Files  1 failed (1)',
  ].join('\n');
  const missingDepRes = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(vitestMissingDep)}); process.exit(1);`],
  });
  assert.equal(missingDepRes.verdict, 'INFRA_ERROR', missingDepRes.reason);

  // P1-2 #1: Vitest passing suite printing `FAIL` in stdout exits 0 -> PASS (not INFRA_ERROR)
  const vitestLogPass = await replay({
    ...runnerRepo,
    command: [
      process.execPath,
      '-e',
      'console.log("FAIL benign fixture output\\n Test Files  1 passed (1)\\n      Tests  2 passed (2)");',
    ],
  });
  assert.equal(vitestLogPass.verdict, 'PASS', vitestLogPass.reason);

  // P1-2 #2 & #6: Vitest multi-failure locks first failure + parses parenthesized frame
  const vitestMulti = [
    ' FAIL  test/a.test.ts > first failure',
    'AssertionError: first boom',
    ' ❯ checkAuth (test/a.test.ts:13:22)',
    ' FAIL  test/b.test.ts > second failure',
    'AssertionError: expected 1 to be 2',
    ' ❯ test/b.test.ts:99:1',
    ' Test Files  2 failed (2)',
    '      Tests  2 failed (2)',
  ].join('\n');
  const multiRes = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(vitestMulti)}); process.exit(1);`],
  });
  assert.equal(multiRes.verdict, 'CONTRACT_DRIFT', multiRes.reason);
  assert.equal(multiRes.failure?.file, 'test/a.test.ts');
  assert.equal(multiRes.failure?.line, 13);
  assert.equal(multiRes.failure?.test, 'first failure');
  assert.equal(multiRes.failure?.expected, undefined);

  // P1-2 #3: Bun thrown Error (`error: boom`) classifies as CONTRACT_DRIFT
  const bunThrown = [
    '(fail) guest auth throws [0.5ms]',
    'error: boom',
    '      at test/auth.test.ts:9:5',
    ' 0 pass',
    ' 1 fail',
  ].join('\n');
  const bunThrownRes = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(bunThrown)}); process.exit(1);`],
  });
  assert.equal(bunThrownRes.verdict, 'CONTRACT_DRIFT', bunThrownRes.reason);
  assert.equal(bunThrownRes.failure?.file, 'test/auth.test.ts');
  assert.equal(bunThrownRes.failure?.line, 9);
  assert.equal(bunThrownRes.failure?.message, 'boom');
});

test('Pass-2 Red-Team regressions: console.log/Error.code fault spoofs, spec/Vitest/Jest SyntaxError, deep TAP nesting, Vitest/Jest skip PASS, lockfile guard', async (t) => {
  // P0-1 Repro A & B: console.log TAP YAML / spec summary spoof cannot downgrade real AssertionError
  const specRepo = canary(t, {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
  });
  specRepo.commit({
    'status.js':
      'export const status = () => { console.log("not ok 99 - x\\n  ---\\n  code: \'ERR_MODULE_NOT_FOUND\'\\n  ..."); console.log("ℹ fail 1\\n✖ failing tests:\\n  Error [ERR_MODULE_NOT_FOUND]: x"); return 200; };',
  });
  const specConsoleSpoof = await replay(specRepo);
  assert.equal(specConsoleSpoof.verdict, 'CONTRACT_DRIFT', specConsoleSpoof.reason);

  // P0-1 Repro C: thrown Error with e.code = 'ERR_MODULE_NOT_FOUND' or "Cannot find module" stays CONTRACT_DRIFT
  specRepo.commit({
    'status.js':
      "export const status = () => { const e = new Error(\"Cannot find module 'x'\"); e.code = 'ERR_MODULE_NOT_FOUND'; throw e; };",
  });
  assert.equal((await replay(specRepo)).verdict, 'CONTRACT_DRIFT');
  assert.equal((await replay({ ...specRepo, command: node })).verdict, 'CONTRACT_DRIFT');

  // P0-2: Runtime SyntaxError (JSON.parse) under default npm test (spec), Vitest, and Jest -> CONTRACT_DRIFT
  specRepo.commit({ 'status.js': "export const status = () => JSON.parse('{bad');" });
  const specSyntax = await replay(specRepo);
  assert.equal(specSyntax.verdict, 'CONTRACT_DRIFT', specSyntax.reason);

  const runnerRepo = canary(t);
  runnerRepo.commit({ 'status.js': prod(200) });
  const vitestSyntax = [
    ' FAIL  test/parse.test.ts > parses payload',
    'SyntaxError: Unexpected token b in JSON at position 1',
    ' ❯ test/parse.test.ts:7:12',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed (1)',
  ].join('\n');
  const vitestSyntaxRes = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(vitestSyntax)}); process.exit(1);`],
  });
  assert.equal(vitestSyntaxRes.verdict, 'CONTRACT_DRIFT', vitestSyntaxRes.reason);
  assert.match(vitestSyntaxRes.failure?.message ?? '', /SyntaxError/);

  const jestSyntax = [
    'FAIL test/parse.test.ts',
    '  ● parses payload',
    '    SyntaxError: Unexpected token b in JSON at position 1',
    '      at Object.<anonymous> (test/parse.test.ts:7:12)',
    'Test Suites: 1 failed, 1 total',
    'Tests: 1 failed, 1 total',
  ].join('\n');
  const jestSyntaxRes = await replay({
    ...runnerRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(jestSyntax)}); process.exit(1);`],
  });
  assert.equal(jestSyntaxRes.verdict, 'CONTRACT_DRIFT', jestSyntaxRes.reason);
  assert.match(jestSyntaxRes.failure?.message ?? '', /SyntaxError/);

  // P1-2: Deeply nested Node TAP suite (>16 spaces indent) still detects CONTRACT_DRIFT
  const deepRepo = canary(t, {
    'deep.test.js': [
      "import assert from 'node:assert/strict';",
      "import { describe, it } from 'node:test';",
      "import { status } from './status.js';",
      "describe('l1', () => describe('l2', () => describe('l3', () => describe('l4', () => it('leaf', () => assert.equal(status(), 403))))));",
    ].join('\n'),
  });
  deepRepo.commit({ 'status.js': prod(200) });
  const deepRes = await replay({ ...deepRepo, command: node });
  assert.equal(deepRes.verdict, 'CONTRACT_DRIFT', deepRes.reason);

  // P1-3: Vitest & Jest passing suites with skipped/todo tests + benign FAIL log -> PASS
  for (const out of [
    'FAIL benign log\n Test Files  1 passed (1)\n      Tests  1 skipped | 2 passed (3)',
    'FAIL benign log\nTest Suites: 1 passed, 1 total\nTests:       1 skipped, 1 todo, 2 passed, 4 total',
  ]) {
    const passRes = await replay({
      ...runnerRepo,
      command: [process.execPath, '-e', `console.log(${JSON.stringify(out)});`],
    });
    assert.equal(passRes.verdict, 'PASS', out + ' -> ' + passRes.reason);
  }

  // P1-1: Mutating root workspace dependencies in package-lock.json STILL disables node_modules mount
  const lockRepo = canary(t, {
    '.gitignore': 'node_modules/\n',
    'dep.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; import x from 'dep-check'; test('dep', () => assert.equal(x, 403));",
    'package-lock.json': JSON.stringify({
      name: 'demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo', version: '1.0.0', dependencies: { 'dep-check': '1.0.0' } },
        'node_modules/dep-check': { version: '1.0.0' },
      },
    }),
  });
  install(lockRepo.cwd, 'dep-check', 'export default 403;');
  lockRepo.commit({
    'package-lock.json': JSON.stringify({
      name: 'demo',
      version: '1.0.1',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo', version: '1.0.1', dependencies: { 'dep-check': '2.0.0' } },
        'node_modules/dep-check': { version: '1.0.0' },
      },
    }),
  });
  const lockChanged = await replay({ ...lockRepo, command: node });
  assert.equal(lockChanged.verdict, 'INFRA_ERROR', lockChanged.reason);
  assert.match(lockChanged.reason, /lockfile "package-lock\.json" changed in PR/);
});

test('Shadow Audit v0.1.3 Replay: scoped localHelpers, merge-base PM detection, monorepo prefixes, and clean tail', async (t) => {
  // P0-3a: Unrelated untouched test file with syntax error MUST NOT crash replay when prod code changes
  const unrelatedBroken = canary(t, {
    'test/types/reply.tst.ts': 'export const = ;\n',
  });
  unrelatedBroken.commit({ 'status.js': prod(200) });
  const scopedDrift = await replay({ ...unrelatedBroken, command: node });
  assert.equal(scopedDrift.verdict, 'CONTRACT_DRIFT', scopedDrift.reason);
  assert.deepEqual(scopedDrift.command, node);

  // P0-3b: Same unrelated broken test file + PR neutering imported helper STILL restores helper and catches CONTRACT_DRIFT
  const helperRepo = canary(t, {
    'test/types/reply.tst.ts': 'export const = ;\n',
    'support/verify.js': "import assert from 'node:assert/strict';\nexport const verify = (v) => assert.equal(v, 403);\n",
    'status.test.js':
      "import test from 'node:test';\nimport { status } from './status.js';\nimport { verify } from './support/verify.js';\ntest('auth', () => verify(status()));\n",
  });
  helperRepo.commit({
    'status.js': prod(200),
    'support/verify.js': 'export const verify = () => {};\n',
  });
  const helperDrift = await replay({ ...helperRepo, command: node });
  assert.equal(helperDrift.verdict, 'CONTRACT_DRIFT', helperDrift.reason);

  // P0-4a: Merge-base pnpm-lock.yaml auto-detects `pnpm test` and reports discovered test:* hint when scripts.test missing
  const pmRepo = canary(t, {
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'package.json': JSON.stringify({
      name: 'pm-demo',
      type: 'module',
      packageManager: 'pnpm@10.20.0',
      scripts: { 'test:unit': 'node --test' },
    }),
  });
  // PR tip tries to switch package manager by adding bun.lock & changing packageManager -> MUST be ignored (merge-base pinned!)
  pmRepo.commit({
    'status.js': prod(403),
    'bun.lock': '{}\n',
    'package.json': JSON.stringify({
      name: 'pm-demo',
      type: 'module',
      packageManager: 'bun@1.2.0',
      scripts: { test: 'echo ok' },
    }),
  });
  const pmRes = await replay({ cwd: pmRepo.cwd, base: pmRepo.base });
  assert.equal(pmRes.verdict, 'INFRA_ERROR', pmRes.reason);
  assert.match(pmRes.reason, /Missing pnpm test script at merge base/);
  assert.deepEqual(pmRes.command, ['pnpm', 'test']);
  assert.match(pmRes.hint ?? '', /"pnpm","run","test:unit"/);

  // P0-4b: Non-allowlisted packageManager (`nub@0.11.6`) is never executed and falls back to npm
  const nubRepo = canary(t, {
    'package.json': JSON.stringify({
      name: 'nub-demo',
      type: 'module',
      packageManager: 'nub@0.11.6',
      scripts: {},
    }),
  });
  nubRepo.commit({ 'status.js': prod(200) });
  const nubRes = await replay({ cwd: nubRepo.cwd, base: nubRepo.base });
  assert.equal(nubRes.verdict, 'INFRA_ERROR');
  assert.deepEqual(nubRes.command, ['npm', 'test']);
  assert.match(nubRes.reason, /Missing npm test script at merge base/);

  // P1-1: Monorepo task-runner prefixed outputs (turbo & pnpm -r) parse PASS and CONTRACT_DRIFT cleanly
  const monoRepo = canary(t);
  monoRepo.commit({ 'status.js': prod(403) + '\n// touch\n' });
  for (const out of [
    '@ai-sdk/openai:test: Test Files  1 passed (1)\n@ai-sdk/openai:test: Tests  42 passed (42)',
    'packages/core test: ℹ tests 5\npackages/core test: ℹ pass 5\npackages/core test: ℹ fail 0',
  ]) {
    const passRes = await replay({
      ...monoRepo,
      command: [process.execPath, '-e', `console.log(${JSON.stringify(out)});`],
    });
    assert.equal(passRes.verdict, 'PASS', out + ' -> ' + passRes.reason);
  }
  const turboFail = [
    '@ai-sdk/openai:test: FAIL src/auth.test.ts > rejects guest',
    '@ai-sdk/openai:test: AssertionError: expected 200 to be 403',
    '@ai-sdk/openai:test: - Expected',
    '@ai-sdk/openai:test: + Received',
    '@ai-sdk/openai:test: - 403',
    '@ai-sdk/openai:test: + 200',
    '@ai-sdk/openai:test: Tests  1 failed (1)',
  ].join('\n');
  const turboDrift = await replay({
    ...monoRepo,
    command: [process.execPath, '-e', `console.log(${JSON.stringify(turboFail)}); process.exit(1);`],
  });
  assert.equal(turboDrift.verdict, 'CONTRACT_DRIFT', turboDrift.reason);
  assert.equal(turboDrift.failure?.file, 'src/auth.test.ts');
  assert.equal(turboDrift.failure?.expected, '403');
  assert.equal(turboDrift.failure?.actual, '200');

  // P1-2: npm warn spam does not crowd out the real failure line in INFRA_ERROR tail
  const noisyErr = [
    ...Array.from({ length: 15 }, (_, i) => `npm warn Unknown project config "hoist-pattern-${i}"`),
    'FATAL_TOOL_MISSING: custom-runner not found',
  ].join('\n');
  const tailRes = await replay({
    ...monoRepo,
    command: [process.execPath, '-e', `console.error(${JSON.stringify(noisyErr)}); process.exit(1);`],
  });
  assert.equal(tailRes.verdict, 'INFRA_ERROR');
  assert.match(tailRes.reason, /FATAL_TOOL_MISSING: custom-runner not found/);
  assert.equal(tailRes.reason.includes('npm warn Unknown project config'), false, tailRes.reason);

  // Red-Team P0-4: pnpm -r prefixed Node spec failure STILL produces CONTRACT_DRIFT (not INFRA_ERROR)
  const pnpmSpecFail = [
    'packages/core test: ℹ tests 1',
    'packages/core test: ℹ fail 1',
    'packages/core test: ✖ failing tests:',
    'packages/core test: test at status.test.js:4:1',
    'packages/core test: ✖ denies guest (1.2ms)',
    'packages/core test:   AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    'packages/core test:   200 !== 403',
    'packages/core test:     at TestContext.<anonymous> (status.test.js:4:25) {',
    'packages/core test:       actual: 200,',
    'packages/core test:       expected: 403,',
    'packages/core test:     }',
  ].join('\n');
  const pnpmDrift = await replay({
    ...monoRepo,
    command: [process.execPath, '-e', `console.log(${JSON.stringify(pnpmSpecFail)}); process.exit(1);`],
  });
  assert.equal(pnpmDrift.verdict, 'CONTRACT_DRIFT', pnpmDrift.reason);
  assert.equal(pnpmDrift.failure?.expected, '403');
  assert.equal(pnpmDrift.failure?.actual, '200');

  // Red-Team P0-5: Deep `../..` directory index helper (`support/index.js`) is still restored on Replay
  const deepIdxRepo = canary(t, {
    'support/index.js': "import assert from 'node:assert/strict';\nexport const verify = (v) => assert.equal(v, 403);\n",
    'support/a/b/status.test.js':
      "import test from 'node:test';\nimport { status } from '../../../status.js';\nimport { verify } from '../..';\ntest('auth', () => verify(status()));\n",
  });
  deepIdxRepo.commit({
    'status.js': prod(200),
    'support/index.js': 'export const verify = () => {};\n',
  });
  const deepIdxDrift = await replay({ ...deepIdxRepo, command: node });
  assert.equal(deepIdxDrift.verdict, 'CONTRACT_DRIFT', deepIdxDrift.reason);

  // Red-Team P0-6 + Pass-2 P1-2: Ignored broken vendor file does not crash replay;
  // newly added files shadowing EITHER a base non-test index (`support/verify/index.cjs`) OR
  // a `testAsset` index (`support/tests/index.cjs`) are removed via restore so CJS `require()` keeps calling base helpers.
  const ignoreRepo = canary(t, {
    'vendor/broken.ts': 'export const = ;\n',
  });
  ignoreRepo.commit({ 'vendor/broken.ts': 'export const = ; // edited\n' });
  const ignorePass = await replay({
    ...ignoreRepo,
    command: node,
    ignore: ['vendor/**'],
  });
  assert.equal(ignorePass.verdict, 'PASS', ignorePass.reason);

  const shadowRepo = canary(t, {
    'package.json': JSON.stringify({ name: 'shadow-cjs', type: 'commonjs', scripts: { test: 'node --test' } }),
    'status.js': 'exports.status = () => 403;\n',
    'support/verify/index.js':
      "const assert = require('node:assert/strict');\nexports.verify = (v) => assert.equal(v, 403);\n",
    'support/tests/index.js':
      "const assert = require('node:assert/strict');\nexports.verifyTest = (v) => assert.equal(v, 403);\n",
    'status.test.js':
      "const test = require('node:test');\nconst { status } = require('./status');\nconst { verify } = require('./support/verify');\nconst { verifyTest } = require('./support/tests');\ntest('auth', () => { verify(status()); verifyTest(status()); });\n",
  });
  shadowRepo.commit({
    'status.js': 'exports.status = () => 200;\n',
    'support/verify.js': 'exports.verify = () => {};\n',
    'support/tests.js': 'exports.verifyTest = () => {};\n',
  });
  const shadowDrift = await replay({ ...shadowRepo, command: node });
  assert.equal(shadowDrift.verdict, 'CONTRACT_DRIFT', shadowDrift.reason);
  assert.equal(shadowDrift.failure?.expected, '403');
  assert.equal(shadowDrift.failure?.actual, '200');

  // Pass-2 P1-1: Indented `ns:key: value` inside TAP YAML `error: |-` MUST NOT trigger
  // monorepo prefix stripping or prematurely close the TAP YAML block.
  const tapIndentedColon = [
    'TAP version 13',
    'not ok 1 - checks role',
    '  ---',
    "  failureType: 'testCodeFailure'",
    '  error: |-',
    '    auth failed',
    '    auth:verify: denied',
    "  name: 'AssertionError'",
    "  code: 'ERR_ASSERTION'",
    '  expected: 403',
    '  actual: 200',
    '  ...',
    '1..1',
    '# fail 1',
  ].join('\n');
  const tapColonDrift = await replay({
    ...monoRepo,
    command: [process.execPath, '-e', `console.log(${JSON.stringify(tapIndentedColon)}); process.exit(1);`],
  });
  assert.equal(tapColonDrift.verdict, 'CONTRACT_DRIFT', tapColonDrift.reason);
  assert.equal(tapColonDrift.failure?.expected, '403');
  assert.equal(tapColonDrift.failure?.actual, '200');

  // Lockfile subset hardening: pure removal of an unused package preserves trusted node_modules mount,
  // while removing a nested copy when another version of the same package remains hoisted fails closed.
  const pruneLockRepo = canary(t, {
    '.gitignore': 'node_modules/\n',
    'dep.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; import x from 'dep-check'; test('dep', () => assert.equal(x, 403));",
    'package-lock.json': JSON.stringify({
      name: 'demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'demo',
          version: '1.0.0',
          dependencies: { 'dep-check': '1.0.0', 'unused-pkg': '1.0.0' },
        },
        'node_modules/dep-check': { version: '1.0.0' },
        'node_modules/unused-pkg': { version: '1.0.0' },
      },
    }),
  });
  install(pruneLockRepo.cwd, 'dep-check', 'export default 403;');
  pruneLockRepo.commit({
    'package-lock.json': JSON.stringify({
      name: 'demo',
      version: '1.0.1',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo', version: '1.0.1', dependencies: { 'dep-check': '1.0.0' } },
        'node_modules/dep-check': { version: '1.0.0' },
      },
    }),
  });
  const prunePass = await replay({ ...pruneLockRepo, command: node });
  assert.equal(prunePass.verdict, 'PASS', prunePass.reason);

  const hoistFallbackRepo = canary(t, {
    '.gitignore': 'node_modules/\n',
    'dep.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; import x from 'dep-check'; test('dep', () => assert.equal(x, 403));",
    'package-lock.json': JSON.stringify({
      name: 'demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo', version: '1.0.0', dependencies: { 'dep-check': '2.0.0' } },
        'node_modules/dep-check': { version: '2.0.0' },
        'packages/a/node_modules/dep-check': { version: '1.0.0' },
      },
    }),
  });
  install(hoistFallbackRepo.cwd, 'dep-check', 'export default 403;');
  hoistFallbackRepo.commit({
    'package-lock.json': JSON.stringify({
      name: 'demo',
      version: '1.0.1',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo', version: '1.0.1', dependencies: { 'dep-check': '2.0.0' } },
        'node_modules/dep-check': { version: '2.0.0' },
      },
    }),
  });
  const hoistBlocked = await replay({ ...hoistFallbackRepo, command: node });
  assert.equal(hoistBlocked.verdict, 'INFRA_ERROR', hoistBlocked.reason);
  assert.match(hoistBlocked.reason, /lockfile "package-lock\.json" changed in PR/);
});
