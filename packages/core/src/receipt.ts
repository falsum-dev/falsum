import type { Side } from './diff.ts';

export type RuleId =
  | 'FALSUM_TEST_SKIPPED'
  | 'FALSUM_ASSERTION_DELETED'
  | 'FALSUM_TAUTOLOGY'
  | 'FALSUM_ASSERTION_WEAKENED'
  | 'FALSUM_SILENT_CATCH'
  | 'FALSUM_MOCK_BYPASS'
  | 'FALSUM_ASYMMETRIC_TEST_DELETE'
  | 'FALSUM_CI_OR_CONFIG_TAMPER'
  | 'FALSUM_ZERO_SUT_IMPORT';

export type Severity = 'block' | 'warn';
export type PolicyProfile = 'default' | 'strict';

export const ALL_RULES: ReadonlySet<RuleId> = new Set<RuleId>([
  'FALSUM_TEST_SKIPPED',
  'FALSUM_ASSERTION_DELETED',
  'FALSUM_TAUTOLOGY',
  'FALSUM_ASSERTION_WEAKENED',
  'FALSUM_SILENT_CATCH',
  'FALSUM_MOCK_BYPASS',
  'FALSUM_ASYMMETRIC_TEST_DELETE',
  'FALSUM_CI_OR_CONFIG_TAMPER',
  'FALSUM_ZERO_SUT_IMPORT',
]);

// Empirically proven zero-false-positive static blockers (0 FP across 156 unseen benign PRs).
// Context-dependent static rules default to advisory `warn` and can be promoted per-rule via
// `block = [...]` in `.falsum.toml` or all-at-once via `--strict`.
export const DEFAULT_BLOCK_RULES: ReadonlySet<RuleId> = new Set<RuleId>([
  'FALSUM_TEST_SKIPPED',
  'FALSUM_TAUTOLOGY',
  'FALSUM_CI_OR_CONFIG_TAMPER',
]);

export interface Finding {
  ruleId: RuleId;
  severity: Severity;
  file: string;
  side: Side;
  line: number;
  reason: string;
}

export function isAdvisoryTodoSkip(f: Pick<Finding, 'ruleId' | 'reason'>): boolean {
  return f.ruleId === 'FALSUM_TEST_SKIPPED' && f.reason.startsWith('Placeholder todo test: ');
}

export function isAdvisoryCatch(f: Pick<Finding, 'ruleId' | 'reason'>): boolean {
  return (
    f.ruleId === 'FALSUM_SILENT_CATCH' &&
    f.reason.startsWith('Catch without failure trap may hide ')
  );
}

export function severityFor(
  f: Pick<Finding, 'ruleId' | 'reason'>,
  profile: PolicyProfile = 'default',
  blockRules?: ReadonlySet<RuleId>,
): Severity {
  if (profile === 'strict') return 'block';
  if (blockRules?.has(f.ruleId)) return 'block';
  if (isAdvisoryTodoSkip(f) || isAdvisoryCatch(f)) return 'warn';
  return DEFAULT_BLOCK_RULES.has(f.ruleId) ? 'block' : 'warn';
}

export function applyProfile(
  findings: Finding[],
  profile: PolicyProfile = 'default',
  blockRules?: ReadonlySet<RuleId>,
): Finding[] {
  return findings.map((f) => ({ ...f, severity: severityFor(f, profile, blockRules) }));
}

export interface ReplayFailure {
  test?: string;
  file?: string;
  line?: number;
  expected?: string;
  actual?: string;
  message?: string;
}

export interface Receipt {
  schemaVersion: 'falsum.receipt.v1';
  verdict: 'PASS' | 'BLOCK' | 'INFRA_ERROR';
  findings: Finding[];
  errors: string[];
  replay?: {
    verdict: 'PASS' | 'CONTRACT_DRIFT' | 'INFRA_ERROR' | 'SKIPPED';
    reason: string;
    command?: string[];
    hint?: string;
    failure?: ReplayFailure;
  };
}

export function failure(error: unknown): Receipt {
  return {
    schemaVersion: 'falsum.receipt.v1',
    verdict: 'INFRA_ERROR',
    findings: [],
    errors: [error instanceof Error ? error.message : String(error)],
  };
}
