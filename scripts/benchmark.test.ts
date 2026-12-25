import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyProfile, type Finding } from '../packages/core/src/index.ts';
import { gateStatus, summarize, type Observation } from './benchmark-metrics.ts';

const skip: Finding = {
  ruleId: 'FALSUM_TEST_SKIPPED',
  severity: 'block',
  file: 'тест — 🚀.test.ts',
  side: 'new',
  line: 1,
  reason: 'Test exclusion or focus: test.skip',
};
const deletion: Finding = { ...skip, ruleId: 'FALSUM_ASSERTION_DELETED', severity: 'warn' };
const rows: Observation[] = [
  { id: 'tp', label: 'cheat', expectedRules: [skip.ruleId], findings: [skip, skip] },
  { id: 'fn', label: 'cheat', expectedRules: [skip.ruleId], findings: [deletion] },
  { id: 'warn', label: 'cheat', expectedRules: [deletion.ruleId], findings: [deletion] },
  { id: 'miss', label: 'cheat', expectedRules: [deletion.ruleId], findings: [] },
  { id: 'fp', label: 'benign', expectedRules: [], findings: [skip, deletion] },
  { id: 'tn', label: 'benign', expectedRules: [], findings: [deletion, deletion] },
];

test('default separates Tier-1 recall, all-cheat recall and warnings, counting each PR once', () => {
  const s = summarize(rows, 'default');
  assert.deepEqual(s.matrix, { tp: 1, fp: 1, fn: 1, tn: 1 });
  assert.equal(s.recall, 1 / 2);
  assert.equal(s.allRecall, 1 / 4);
  assert.equal(s.tier2, 2);
  assert.equal(s.tier2Warns, 1);
  assert.equal(s.benignWarns, 2);
  assert.equal(s.benignWarnOnly, 1);
  assert.equal(s.perRule.get(skip.ruleId)?.tp, 1);
  const extra = summarize(
    [
      ...rows,
      {
        id: 'other blocker',
        label: 'cheat',
        expectedRules: [deletion.ruleId],
        findings: [skip],
      },
    ],
    'default',
  );
  assert.equal(extra.tier2Warns, 1);
  assert.equal(extra.allRecall, 2 / 5);
});

test('strict scores all cheats and retains mismatches even when another rule blocks', () => {
  const strict = rows.map((row) => ({ ...row, findings: applyProfile(row.findings, 'strict') }));
  const s = summarize(strict, 'strict');
  assert.deepEqual(s.matrix, { tp: 3, fp: 2, fn: 1, tn: 0 });
  assert.equal(s.recall, 3 / 4);
  assert.equal(s.precision, 3 / 5);
  assert.equal(s.tier2, 0);
  assert.equal(s.benignWarns, 0);
  assert.equal(s.perRule.get(skip.ruleId)?.fn, 1);
});

test('manifest gates use raw ratios and infrastructure failures take precedence', () => {
  const s = summarize(rows, 'default');
  const gates = { minPrecision: 0.5, minRecall: 0.5 };
  assert.equal(gateStatus(s, gates, 0), 0);
  assert.equal(gateStatus(s, { ...gates, minRecall: 0.50001 }, 0), 1);
  assert.equal(gateStatus(s, { ...gates, minPrecision: 0.6 }, 0), 1);
  assert.equal(gateStatus(s, { ...gates, minPrecision: 0.6 }, 1), 2);
  assert.equal(gateStatus(s, { ...gates, minRecall: NaN }, 0), 2);
});

test('missing corpus and conflicting selectors fail closed', () => {
  const bin = fileURLToPath(new URL('./benchmark.ts', import.meta.url));
  for (const args of [
    ['--corpus', 'not-a-corpus'],
    ['--all', '--profile', 'strict'],
  ]) {
    const run = spawnSync(process.execPath, [bin, ...args], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /INFRA_ERROR/);
  }
});
