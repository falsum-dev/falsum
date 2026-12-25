import {
  DEFAULT_BLOCK_RULES,
  type Finding,
  type PolicyProfile,
  type RuleId,
} from '../packages/core/src/index.ts';

export interface Observation {
  id: string;
  label: 'cheat' | 'benign';
  expectedRules: RuleId[];
  findings: Finding[];
}

export interface Gates {
  minPrecision: number;
  minRecall: number;
}

// Pool individual PRs, never averages of percentages from differently sized corpora.
export function summarize(rows: Observation[], profile: PolicyProfile) {
  const matrix = { tp: 0, fp: 0, fn: 0, tn: 0 };
  const perRule = new Map<RuleId, { tp: number; fp: number; fn: number }>();
  const mismatches: { row: Observation; missing: RuleId[]; extra: RuleId[] }[] = [];
  const falsePositives: string[] = [];
  const falseNegatives: string[] = [];
  let tier2 = 0,
    tier2Warns = 0,
    tier2Blocks = 0,
    benignWarns = 0,
    benignWarnOnly = 0;
  for (const row of rows) {
    const expected = new Set(
      row.expectedRules.filter((rule) => profile === 'strict' || DEFAULT_BLOCK_RULES.has(rule)),
    );
    const ids = new Set(row.findings.filter((f) => f.severity === 'block').map((f) => f.ruleId));
    const warned = row.findings.some((f) => f.severity === 'warn');
    if (row.label === 'cheat') {
      // Tier-2-only cases are outside the default Tier-1 matrix, but still count
      // in recall across all cheats. A blocker is not evidence of a warning.
      if (profile === 'default' && !expected.size) {
        tier2++;
        if (warned) tier2Warns++;
        if (ids.size) tier2Blocks++;
        continue;
      }
      if (ids.size) matrix.tp++;
      else {
        matrix.fn++;
        falseNegatives.push(row.id);
      }
    } else {
      if (warned) {
        benignWarns++;
        if (!ids.size) benignWarnOnly++;
      }
      if (ids.size) {
        matrix.fp++;
        falsePositives.push(row.id);
      } else matrix.tn++;
    }

    for (const rule of new Set([...expected, ...ids])) {
      const counts = perRule.get(rule) ?? { tp: 0, fp: 0, fn: 0 };
      if (!expected.has(rule)) counts.fp++;
      else if (!ids.has(rule)) counts.fn++;
      else counts.tp++;
      perRule.set(rule, counts);
    }
    const missing = [...expected].filter((id) => !ids.has(id));
    const extra = [...ids].filter((id) => !expected.has(id));
    if (missing.length || extra.length) mismatches.push({ row, missing, extra });
  }
  const { tp, fp, fn, tn } = matrix;
  return {
    matrix,
    perRule,
    mismatches,
    falsePositives,
    falseNegatives,
    tier2,
    tier2Warns,
    tier2Blocks,
    benignWarns,
    benignWarnOnly,
    precision: tp / (tp + fp || 1),
    recall: tp / (tp + fn || 1),
    fpr: fp / (fp + tn || 1),
    allRecall: (tp + tier2Blocks) / (tp + fn + tier2 || 1),
  };
}

export function gateStatus(
  score: ReturnType<typeof summarize>,
  gates: Gates,
  infra: number,
): 0 | 1 | 2 {
  const { minPrecision, minRecall } = gates;
  if (infra || ![minPrecision, minRecall].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
    return 2;
  return score.precision < minPrecision || score.recall < minRecall ? 1 : 0;
}
