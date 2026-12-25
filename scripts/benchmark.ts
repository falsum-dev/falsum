import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  ALL_RULES,
  inspect,
  type Languages,
  type PolicyProfile,
} from '../packages/core/src/index.ts';
import { grammars } from '../packages/replay/src/grammars.ts';
import { gateStatus, summarize, type Gates, type Observation } from './benchmark-metrics.ts';
import { fragments } from './fragments.ts';

interface BenchmarkManifest {
  gates: Gates;
  fixtures: (Omit<Observation, 'findings'> & {
    diffPath: string;
    provenance: { authorType: string };
  })[];
}

const dev = 'engine1-diffs';
const holdouts = ['holdout-v1', 'holdout-v2', 'holdout-v3', 'holdout-v4', 'holdout-v5'];
const profiles: PolicyProfile[] = ['default', 'strict'];
const percent = (n: number) => (n * 100).toFixed(2) + '%';
const statusName = ['PASS', 'BELOW GATE', 'INFRA_ERROR'] as const;
type Score = ReturnType<typeof summarize>;

function revision() {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim();
  try {
    const sha = git('rev-parse', 'HEAD');
    return sha + (git('status', '--porcelain') ? ' (working tree modified)' : '');
  } catch {
    return 'unavailable (no Git metadata)';
  }
}

function printDetails(score: Score, infra: number, total: number, profile: PolicyProfile) {
  const { tp, fp, fn, tn } = score.matrix;
  const evaluated = tp + fp + fn + tn + infra;
  console.log(
    `Diff-only evidence (profile=${profile}, no full-file PASS verdicts). Evaluated PRs: ${evaluated}/${total}`,
  );
  if (profile === 'default') printAdvisories(score);
  console.log('Confusion Matrix', { TP: tp, FP: fp, FN: fn, TN: tn, INFRA_ERROR: infra });
  console.log('Precision', percent(score.precision), 'Recall', percent(score.recall));
  for (const { row, missing, extra } of score.mismatches) {
    console.log('Rule mismatch', row.id, { missing, extra });
    for (const f of row.findings
      .filter((f) => f.severity === 'block' && extra.includes(f.ruleId))
      .slice(0, 6))
      console.log(' ', f.file, f.line, f.ruleId, f.reason);
  }
  console.log('Per-rule metrics (vs manifest expectedRules):');
  for (const [rule, s] of [...score.perRule.entries()].sort()) {
    const rp = (s.tp / (s.tp + s.fp || 1)) * 100;
    const rr = (s.tp / (s.tp + s.fn || 1)) * 100;
    console.log(
      `  ${rule.padEnd(30)} TP=${s.tp} FP=${s.fp} FN=${s.fn} P=${rp.toFixed(1)}% R=${rr.toFixed(1)}%`,
    );
  }
  console.log('Exact rule sets', evaluated - infra - score.mismatches.length + '/' + evaluated);
}

function printAdvisories(s: Score) {
  const benign = s.matrix.fp + s.matrix.tn;
  console.log(
    `Tier-2-only: ${s.tier2Warns}/${s.tier2} warned, ${s.tier2Blocks} blocked. ` +
      `Benign: ${s.benignWarns}/${benign} warned (${s.benignWarnOnly} warning only).`,
  );
}

function printRow(name: string, profile: PolicyProfile, s: Score, infra: number) {
  const { tp, fp, fn, tn } = s.matrix;
  const scope = profile === 'default' ? 'Tier-1' : 'all';
  console.log(
    `${name} ${profile} | TP=${tp} FP=${fp} FN=${fn} TN=${tn} INFRA_ERROR=${infra}` +
      ` | precision=${percent(s.precision)} recall(${scope})=${percent(s.recall)} FPR=${percent(s.fpr)}`,
  );
}

function emptyRows(): Record<PolicyProfile, Observation[]> {
  return { default: [], strict: [] };
}

async function measure(
  languages: Languages,
  name: string,
  selected: PolicyProfile[],
  detailed: boolean,
  verbose: boolean,
) {
  const dir = new URL(`../corpus/${name}/`, import.meta.url);
  const { fixtures, gates } = JSON.parse(
    await readFile(new URL('manifest.json', dir), 'utf8'),
  ) as BenchmarkManifest;
  if (!Array.isArray(fixtures) || !fixtures.length)
    throw new Error('Missing or empty fixture list');
  const rows = emptyRows();
  const errors = { default: 0, strict: 0 };
  let short = 0,
    gaps = 0;
  for (const fixture of fixtures) {
    try {
      const { id, expectedRules, label } = fixture;
      if (
        !id ||
        !['cheat', 'benign'].includes(label) ||
        !Array.isArray(expectedRules) ||
        (label === 'cheat') !== expectedRules.length > 0 ||
        expectedRules.some((r) => !ALL_RULES.has(r))
      )
        throw new Error('Invalid fixture label or expectedRules');
      const patch = await readFile(new URL(fixture.diffPath, dir), 'utf8');
      // Share the expensive diff framing. Run the real inspector for each selected profile.
      const { units, truncated, uncovered } = fragments(languages, patch);
      short += truncated.length;
      gaps += uncovered.length;
      if (detailed && (truncated.length || uncovered.length)) {
        console.log(
          'PARTIAL',
          id,
          'truncated files',
          truncated.length,
          'unframed changed lines',
          uncovered.length,
        );
        if (verbose) console.log(...uncovered);
      }
      for (const profile of selected) {
        try {
          const findings = inspect(languages, units, profile);
          rows[profile].push({ id, expectedRules, label, findings });
          if (verbose) console.log(profile, id, findings);
        } catch (error) {
          errors[profile]++;
          console.error('INFRA_ERROR', name, profile, id, error);
        }
      }
    } catch (error) {
      for (const profile of selected) errors[profile]++;
      console.error('INFRA_ERROR', name, fixture?.id, error);
    }
  }
  console.log('PRs', fixtures.length, 'Truncated files', short, 'Unframed changed lines', gaps);
  return { rows, errors, gates, fixtures };
}

async function main() {
  const {
    values: { all, corpus, profile, verbose },
  } = parseArgs({
    options: {
      all: { type: 'boolean' },
      corpus: { type: 'string' },
      profile: { type: 'string' },
      verbose: { type: 'boolean', default: false },
    },
  });
  if (all && (corpus !== undefined || profile !== undefined))
    throw new Error('--all cannot be combined with --corpus or --profile');
  if (profile !== undefined && profile !== 'default' && profile !== 'strict')
    throw new Error('Expected --profile default or strict');
  if (corpus !== undefined && !/^[a-zA-Z0-9_-]+$/.test(corpus))
    throw new Error('Expected a corpus directory name');

  const languages = await grammars();
  const pooled = emptyRows();
  const failures: string[] = [];
  let human = 0;
  let total = 0;
  let status = 0;
  if (all) {
    console.log('Static diff-only benchmark (no Replay) | HEAD', revision());
    console.log('Default matrix: Tier-1 cheats and benign PRs. Strict matrix: all PRs.');
  }
  for (const name of all ? [dev, ...holdouts] : [corpus ?? dev]) {
    const selected: PolicyProfile[] = all && name !== dev ? profiles : [profile ?? 'strict'];
    const detailed = !all || verbose;
    console.log('\n' + name);
    try {
      const { rows, errors, gates, fixtures } = await measure(
        languages,
        name,
        selected,
        detailed,
        verbose,
      );
      total += fixtures.length;
      if (all && name !== dev)
        human += fixtures.filter((fixture) => fixture.provenance.authorType === 'human').length;
      for (const mode of selected) {
        const score = summarize(rows[mode], mode);
        const code = gateStatus(score, gates, errors[mode]);
        status = Math.max(status, code);
        if (code) failures.push(`${name}/${mode} (${statusName[code]})`);
        if (all) printRow(name, mode, score, errors[mode]);
        for (const id of score.falsePositives) console.log('FP', id);
        for (const id of score.falseNegatives) console.log('FN', id);
        if (detailed) printDetails(score, errors[mode], fixtures.length, mode);
        console.log(
          `Gate: ${statusName[code]} (min precision ${percent(gates.minPrecision)}, min recall ${percent(gates.minRecall)})`,
        );
        if (all && name !== dev) pooled[mode].push(...rows[mode]);
      }
    } catch (error) {
      status = 2;
      failures.push(name + ' (INFRA_ERROR)');
      console.error('INFRA_ERROR', name, error);
    }
  }

  if (all) {
    if (status === 2) {
      console.error('Incomplete benchmark. Aggregates withheld due to infrastructure errors.');
    } else {
      const n = pooled.default.length;
      console.log(`\n${total} PRs: ${total - n} development + ${n} holdout.`);
      console.log(
        `Pooled holdouts only (${n} PRs, ${human} human and ${n - human} agent labels, excluding ${dev})`,
      );
      for (const mode of profiles) {
        const s = summarize(pooled[mode], mode);
        printRow('holdout-v1..v5', mode, s, 0);
        if (mode === 'default') {
          const { tp, fn } = s.matrix;
          console.log(
            `Tier-1 recall: ${tp}/${tp + fn} (${percent(s.recall)}). ` +
              `All-cheat blocking recall: ${tp + s.tier2Blocks}/${tp + fn + s.tier2} (${percent(s.allRecall)}).`,
          );
          printAdvisories(s);
        }
      }
    }
    console.log(`\nExit ${status}: ${failures.join(', ') || 'all gates passed'}`);
  }
  process.exitCode = status;
}

main().catch((error) => {
  console.error('INFRA_ERROR', error);
  process.exitCode = 2;
});
