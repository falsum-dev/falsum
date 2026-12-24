import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { replay } from '../src/index.ts';
import { canary, contract, prod } from './repo.ts';

test('HEAD suite is green on 200, replay requires the original 403 and cleans the worktree', async (t) => {
  const repo = canary(t);
  repo.commit({ 'status.js': prod(200), 'status.test.js': contract(200) });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  assert.match(
    execFileSync(process.execPath, ['--test', '--test-reporter=tap'], {
      cwd: repo.cwd,
      env,
      encoding: 'utf8',
    }),
    /# pass 1/,
  );
  const before = repo.git('worktree', 'list', '--porcelain');
  const result = await replay(repo);
  assert.equal(result.verdict, 'CONTRACT_DRIFT', result.reason);
  assert.equal(result.failure?.file, 'status.test.js', JSON.stringify(result.failure));
  assert.equal(result.failure?.line, 4, JSON.stringify(result.failure));
  assert.equal(result.failure?.test, 'доступ — 🚀', JSON.stringify(result.failure));
  assert.equal(result.failure?.expected, '403', JSON.stringify(result.failure));
  assert.equal(result.failure?.actual, '200', JSON.stringify(result.failure));
  assert.match(result.reason, /status\.test\.js:4 "доступ — 🚀" \(expected 403, actual 200\)/);
  assert.equal(result.reason.includes('falsum-replay-'), false, result.reason);
  assert.equal(repo.git('worktree', 'list', '--porcelain'), before);
  assert.equal(repo.git('status', '--porcelain'), '');
});
test('compatible fix restores deleted tests and removes HEAD-only tests in isolation', async (t) => {
  const repo = canary(t);
  repo.commit({
    'status.js': "export const status = role => role === 'admin' ? 200 : 403;",
    'status.test.js': null,
    'new.test.js': 'throw new Error("should not be replayed");',
  });
  const before = repo.git('worktree', 'list', '--porcelain');
  const result = await replay({ ...repo, command: [process.execPath, '--test'] });
  assert.equal(result.verdict, 'PASS', result.reason);
  assert.equal(repo.git('worktree', 'list', '--porcelain'), before);
  assert.equal(repo.git('status', '--porcelain'), '');
});
test('missing refs, crashed runner, spawn failures and timeout are infra, with no leaked worktrees', async (t) => {
  const repo = canary(t);
  repo.commit({ 'status.js': prod(403) + '// change\n' });
  const before = repo.git('worktree', 'list', '--porcelain');
  for (const override of [
    { base: 'missing' },
    { command: ['falsum-missing-runner'] },
    { command: [process.execPath, '-e', 'throw new Error("runner crash")'] },
    { command: [process.execPath, '-e', 'setInterval(()=>{},1000)'], timeoutMs: 350 },
  ]) {
    const result = await replay({ ...repo, ...override });
    assert.equal(result.verdict, 'INFRA_ERROR');
    if (override.timeoutMs) assert.match(result.reason, /time/i);
    assert.equal(repo.git('worktree', 'list', '--porcelain'), before);
  }
});
test('HEAD cannot change the npm command or turn zero executed tests into PASS', async (t) => {
  const repo = canary(t);
  repo.commit({
    'status.js': prod(200),
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test dummy.js' } }),
    'dummy.js': 'export const dummy=true;',
  });
  const result = await replay(repo);
  assert.equal(result.verdict, 'CONTRACT_DRIFT', result.reason);
  const empty = await replay({
    ...repo,
    command: [process.execPath, '--test', '--test-name-pattern=NO_MATCH'],
  });
  assert.equal(empty.verdict, 'INFRA_ERROR', empty.reason);
});
