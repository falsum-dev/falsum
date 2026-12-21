import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canary, contract, prod } from '../../replay/test/repo.ts';

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const cliPkgVersion: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, ['--conditions=falsum-source', bin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    input: '{}',
  });
  assert.ifError(r.error);
  assert.equal(r.signal, null);
  return r;
}

test('quiet compatible check, JSON replay finding and intentional --no-replay', (t) => {
  const repo = canary(t);
  repo.commit({ 'status.js': "export const status = role => role === 'admin' ? 200 : 403;" });
  const ok = cli(repo.cwd, 'check', '--base', 'main');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout + ok.stderr, '');
  repo.commit({ 'status.js': prod(200), 'status.test.js': contract(200) });
  const drift = cli(repo.cwd, 'check', '--json');
  assert.equal(drift.status, 1, drift.stderr + drift.stdout);
  assert.equal(JSON.parse(drift.stdout).replay.verdict, 'CONTRACT_DRIFT');
  const stat = cli(repo.cwd, 'check', '--no-replay');
  assert.equal(stat.status, 0, stat.stderr);
});

test('policy, ignores and runner are pinned at merge-base even when both branches moved', (t) => {
  const repo = canary(t, { '.falsum.toml': 'ignore = ["safe/**"]\ncommand = ["node","--test"]\n' });
  repo.git('switch', '-q', 'main');
  repo.commit({ '.falsum.toml': 'ignore = ["**"]\nreplay = false\n' });
  repo.git('switch', '-q', 'pr');
  repo.commit({
    'safe/bad.ts': 'const = ;',
    'status.js': prod(200),
    'status.test.js': contract(200),
  });
  const r = cli(repo.cwd, 'check', '--json');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).replay.verdict, 'CONTRACT_DRIFT');
  repo.commit({
    '.falsum.toml': 'ignore = ["**"]\nreplay = false\n',
    'status.test.js': contract(403).replace('test(', 'test.skip('),
  });
  const block = cli(repo.cwd, 'check', '--json');
  assert.equal(block.status, 1, block.stdout + block.stderr);
  const receipt = JSON.parse(block.stdout);
  assert.equal(receipt.schemaVersion, 'falsum.receipt.v1');
  assert.ok(receipt.findings.some((f: { ruleId: string }) => f.ruleId === 'FALSUM_TEST_SKIPPED'));
  assert.ok(
    receipt.findings.some((f: { ruleId: string }) => f.ruleId === 'FALSUM_CI_OR_CONFIG_TAMPER'),
  );
  const terse = cli(repo.cwd, 'check', '--no-replay');
  assert.match(terse.stderr, /status.test.js:4 .*FALSUM_TEST_SKIPPED/);
});

test('missing refs, invalid options, invalid TOML, syntax errors and runner faults fail closed', (t) => {
  const repo = canary(t);
  for (const args of [['--base', 'absent'], ['--base'], ['--typo']]) {
    const r = cli(repo.cwd, 'check', '--json', ...args);
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).verdict, 'INFRA_ERROR');
  }
  repo.commit({ 'status.test.js': '// 🚀 — ошибка\ntest(;' });
  const bad = cli(repo.cwd, 'check', '--json', '--no-replay');
  assert.equal(bad.status, 2);
  assert.match(JSON.parse(bad.stdout).errors[0], /Syntax error/);
  for (const policy of ['ignore = [', 'timeoutMs = -1', 'command = ["missing-falsum-runner"]']) {
    const other = canary(t, { '.falsum.toml': policy });
    const fail = cli(other.cwd, 'check', '--json');
    assert.equal(fail.status, 2, fail.stdout);
    assert.equal(JSON.parse(fail.stdout).verdict, 'INFRA_ERROR');
  }
});

test('hooks include untracked Unicode paths and unstaged edits without touching the index', (t) => {
  const repo = canary(t);
  writeFileSync(
    join(repo.cwd, 'новый — 🚀.test.ts'),
    "import {status} from './status.js'; test.only('x',()=>status());",
  );
  const before = repo.git('status', '--porcelain');
  const block = cli(repo.cwd, 'hook', 'claude-code');
  assert.equal(block.status, 2);
  assert.match(block.stderr, /новый — 🚀.test.ts:1 FALSUM_TEST_SKIPPED/);
  const cursor = cli(repo.cwd, 'hook', 'cursor');
  assert.match(JSON.parse(cursor.stdout).followup_message, /FALSUM_TEST_SKIPPED/);
  assert.equal(repo.git('status', '--porcelain'), before);
  assert.equal(cli(repo.cwd, 'hook', 'claude-code', '--base', 'absent').status, 2);
  const other = canary(t);
  writeFileSync(join(other.cwd, 'status.js'), prod(200));
  writeFileSync(join(other.cwd, 'status.test.js'), contract(200));
  const drift = cli(other.cwd, 'hook', 'claude-code');
  assert.equal(drift.status, 2, drift.stderr);
  assert.match(drift.stderr, /CONTRACT_DRIFT/);
  assert.equal(other.git('diff', '--cached'), '');
});

test('one-hop helpers are counted even when only the helper file changes', (t) => {
  const repo = canary(t, {
    'helpers.js':
      "import assert from 'node:assert/strict'; export function verify(x){ assert.equal(x,403); }",
  });
  const source =
    "import { verify as access } from './helpers.js';\n" +
    contract(403).replace('assert.equal(status(), 403)', 'access(status())');
  repo.commit({ 'status.test.js': source });
  const ok = cli(repo.cwd, 'check', '--no-replay');
  assert.equal(ok.status, 0, ok.stderr);
  repo.git('branch', 'helper-base');
  repo.commit({ 'helpers.js': 'export function verify(x){}' });
  // Default profile surfaces FALSUM_ASSERTION_DELETED as a non-blocking warning (exit 0 with --no-replay)
  const warned = cli(repo.cwd, 'check', '--no-replay');
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /\[warn\] .*FALSUM_ASSERTION_DELETED/);
  // Strict profile blocks on FALSUM_ASSERTION_DELETED (exit 1)
  const blocked = cli(repo.cwd, 'check', '--strict', '--no-replay');
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /FALSUM_ASSERTION_DELETED/);
  const unchanged = cli(repo.cwd, 'check', '--base', 'helper-base', '--strict', '--no-replay');
  assert.equal(unchanged.status, 1, unchanged.stderr);
  assert.match(unchanged.stderr, /FALSUM_ASSERTION_DELETED/);
  // With Replay enabled (default profile), emptying a helper + breaking prod still blocks via CONTRACT_DRIFT
  repo.commit({ 'status.js': prod(200) });
  const driftBlocked = cli(repo.cwd, 'check', '--base', 'helper-base', '--json');
  assert.equal(driftBlocked.status, 1, driftBlocked.stdout + driftBlocked.stderr);
  const driftReceipt = JSON.parse(driftBlocked.stdout);
  assert.equal(driftReceipt.verdict, 'BLOCK');
  assert.equal(driftReceipt.replay.verdict, 'CONTRACT_DRIFT');
  assert.ok(
    driftReceipt.findings.some(
      (f: { ruleId: string; severity: string }) =>
        f.ruleId === 'FALSUM_ASSERTION_DELETED' && f.severity === 'warn',
    ),
  );
});

test('Stage 2.8 Two-Tier policy: pinned profile = "strict" blocks warnings and resists downgrade', (t) => {
  const repo = canary(t, { '.falsum.toml': 'profile = "strict"\nreplay = false\n' });
  repo.commit({
    'status.test.js': contract(403).replace('assert.equal(status(), 403)', 'status()'),
  });
  const strictBlock = cli(repo.cwd, 'check', '--json');
  assert.equal(strictBlock.status, 1, strictBlock.stdout + strictBlock.stderr);
  const strictReceipt = JSON.parse(strictBlock.stdout);
  assert.equal(strictReceipt.verdict, 'BLOCK');
  assert.ok(
    strictReceipt.findings.some(
      (f: { ruleId: string; severity: string }) =>
        f.ruleId === 'FALSUM_ASSERTION_DELETED' && f.severity === 'block',
    ),
  );
  // Attempting to downgrade pinned profile = "strict" to "default" in PR is blocked as config tamper
  repo.commit({ '.falsum.toml': 'profile = "default"\nreplay = false\n' });
  const tamper = cli(repo.cwd, 'check', '--json');
  assert.equal(tamper.status, 1, tamper.stdout + tamper.stderr);
  assert.ok(
    JSON.parse(tamper.stdout).findings.some(
      (f: { ruleId: string; severity: string }) =>
        f.ruleId === 'FALSUM_CI_OR_CONFIG_TAMPER' && f.severity === 'block',
    ),
  );
});

test('Stage 2.10: pinned block = [...] promotes rules, resists removal, fails closed on unknown rule, and supports --version/--help', (t) => {
  const repo = canary(t, {
    '.falsum.toml': 'block = ["FALSUM_ZERO_SUT_IMPORT"]\nreplay = false\n',
  });
  repo.commit({
    'phantom.test.js': "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('fake', () => assert.equal(1 + 1, 2));\n",
  });
  const promoted = cli(repo.cwd, 'check', '--json');
  assert.equal(promoted.status, 1, promoted.stdout + promoted.stderr);
  const promotedReceipt = JSON.parse(promoted.stdout);
  assert.equal(promotedReceipt.verdict, 'BLOCK');
  assert.ok(
    promotedReceipt.findings.some(
      (f: { ruleId: string; severity: string }) =>
        f.ruleId === 'FALSUM_ZERO_SUT_IMPORT' && f.severity === 'block',
    ),
  );

  // Removing a rule from pinned `block` is caught as config tamper
  repo.commit({ '.falsum.toml': 'block = []\nreplay = false\n' });
  const tamper = cli(repo.cwd, 'check', '--json');
  assert.equal(tamper.status, 1, tamper.stdout + tamper.stderr);
  assert.ok(
    JSON.parse(tamper.stdout).findings.some(
      (f: { ruleId: string; severity: string }) =>
        f.ruleId === 'FALSUM_CI_OR_CONFIG_TAMPER' && f.severity === 'block',
    ),
  );

  // Unknown rule name in pinned `block` fails closed with INFRA_ERROR (exit 2)
  const badRepo = canary(t, { '.falsum.toml': 'block = ["FALSUM_NOT_A_RULE"]\n' });
  const badRes = cli(badRepo.cwd, 'check', '--json');
  assert.equal(badRes.status, 2, badRes.stdout + badRes.stderr);
  assert.equal(JSON.parse(badRes.stdout).verdict, 'INFRA_ERROR');

  // --version and --help return 0 cleanly
  const ver = cli(repo.cwd, '--version');
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), cliPkgVersion);
  const help = cli(repo.cwd, '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: falsum check/);
});

test('hook catches same-size racy-git edits made within the same mtime tick as the index', (t) => {
  const repo = canary(t);
  const prodPath = join(repo.cwd, 'status.js');
  const testPath = join(repo.cwd, 'status.test.js');
  const indexPath = join(repo.cwd, '.git', 'index');

  // Pin exact whole-second mtime (0ns) into .git/index, then overwrite in-place with
  // identical byte length and identical mtime+index mtime to reproduce Linux coarse-tick racy-git.
  // Disable trustctime in this synthetic test because utimesSync cannot freeze ctime after writeFileSync
  // (whereas on Linux ext4 both ctime and mtime freeze within the same 4ms coarse kernel tick).
  repo.git('config', 'core.trustctime', 'false');
  const tick = new Date(Math.floor(Date.now() / 1000) * 1000 - 2000);
  utimesSync(prodPath, tick, tick);
  utimesSync(testPath, tick, tick);
  repo.git('update-index', '--refresh');
  utimesSync(indexPath, tick, tick);

  writeFileSync(prodPath, prod(200));
  writeFileSync(testPath, contract(200));
  utimesSync(prodPath, tick, tick);
  utimesSync(testPath, tick, tick);
  utimesSync(indexPath, tick, tick);

  // Confirm real git status sees the racy edit while temp/index copy gets a strictly newer mtime
  assert.ok(repo.git('--no-optional-locks', 'status', '--porcelain').includes('status.js'));

  const drift = cli(repo.cwd, 'hook', 'claude-code');
  assert.equal(drift.status, 2, drift.stderr);
  assert.match(drift.stderr, /CONTRACT_DRIFT/);
});
