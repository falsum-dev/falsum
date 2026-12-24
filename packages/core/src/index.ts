import {
  changed,
  descendants,
  field,
  literal,
  moduleKey,
  unitsFor,
  withTrees,
  type Languages,
  type Sources,
  type Unit,
} from './ast.ts';
import { assertion } from './assertions.ts';
import { compare } from './compare.ts';
import { configFindings } from './config.ts';
import { classify, parseDiff, type FileDiff } from './diff.ts';
import { assertImports, collect, helperImports } from './facts.ts';
import {
  ALL_RULES,
  applyProfile,
  DEFAULT_BLOCK_RULES,
  failure,
  isAdvisoryCatch,
  isAdvisoryTodoSkip,
  severityFor,
  type Finding,
  type PolicyProfile,
  type Receipt,
  type RuleId,
} from './receipt.ts';

export { parseDiff, classify, isSource } from './diff.ts';
export type { FileDiff, Side } from './diff.ts';
export { moduleKey };
export { Utf8ToUtf16IndexTable } from './utf8-index.ts';
export {
  ALL_RULES,
  applyProfile,
  DEFAULT_BLOCK_RULES,
  failure,
  isAdvisoryCatch,
  isAdvisoryTodoSkip,
  severityFor,
};
export type { RuleId, Severity, PolicyProfile, Finding, ReplayFailure, Receipt } from './receipt.ts';
export type { Languages, Sources, Unit } from './ast.ts';

export interface AnalyzeOptions {
  profile?: PolicyProfile;
  block?: readonly RuleId[];
}

export function inspect(
  languages: Languages,
  units: Unit[],
  profile: PolicyProfile = 'default',
  blockRules?: ReadonlySet<RuleId>,
): Finding[] {
  return withTrees(languages, units, (roots) => {
    const findings = configFindings(units, roots);
    const cases = collect(roots, findings);
    compare(cases, roots, findings);
    return applyProfile(findings, profile, blockRules);
  });
}

function hasChangedExportedAssertion(u: Unit, root: import('web-tree-sitter').Node): boolean {
  const ab = assertImports(root);
  if (
    descendants(root, 'export_statement').some((n) =>
      descendants(n, 'call_expression').some((c) => changed(u, c) && assertion(c, ab)),
    )
  )
    return true;

  // Also detect separately exported functions: `function verify() { expect(...); } export { verify };`
  const exportedNames = new Set<string>();
  for (const exp of descendants(root, 'export_statement')) {
    for (const spec of descendants(exp, 'export_specifier')) {
      const localName = literal(field(spec, 'name'));
      if (localName) exportedNames.add(localName);
    }
    if (exp.children.some((c) => c?.type === 'default')) {
      const id = exp.namedChildren.find((c) => c?.type === 'identifier');
      if (id) exportedNames.add(id.text);
    }
  }
  if (!exportedNames.size) return false;
  for (const fn of descendants(root, ['function_declaration', 'arrow_function', 'function_expression'])) {
    const name =
      field(fn, 'name') ??
      (fn.parent?.type === 'variable_declarator' ? field(fn.parent, 'name') : null);
    if (!name || !exportedNames.has(name.text)) continue;
    if (descendants(fn, 'call_expression').some((c) => changed(u, c) && assertion(c, ab))) {
      return true;
    }
  }
  return false;
}

// The Git adapter resolves these module keys against the respective revision.
export function dependencies(languages: Languages, files: FileDiff[], sources: Sources) {
  const units = unitsFor(files, sources).filter(
    (u) => u.side === 'old' || classify(u.path) === 'test',
  );
  return withTrees(languages, units, (roots) => {
    const keys = {
      old: new Set<string>(),
      new: new Set<string>(),
      assertionModules: new Set<string>(),
      changedAssertionModules: new Set<string>(),
      checkCallers: false,
    };
    for (const [u, root] of roots) {
      const ab = assertImports(root);
      if (u.side === 'old' && descendants(root, 'call_expression').some((c) => assertion(c, ab)))
        keys.assertionModules.add(u.path);
      if (classify(u.path) === 'test')
        for (const key of helperImports(root, u.path)) keys[u.side].add(key);
      if (u.side === 'old' && hasChangedExportedAssertion(u, root)) {
        keys.checkCallers = true;
        keys.changedAssertionModules.add(u.path);
      }
    }
    return keys;
  });
}

export function analyze(
  languages: Languages,
  patch: string | FileDiff[],
  sources: Sources,
  options: AnalyzeOptions = {},
): Receipt {
  try {
    const profile = options.profile ?? 'default';
    const blockRules = options.block?.length ? new Set<RuleId>(options.block) : undefined;
    const files = typeof patch === 'string' ? parseDiff(patch) : patch;
    const findings = inspect(languages, unitsFor(files, sources), profile, blockRules);
    const hasBlocker = findings.some((f) => f.severity === 'block');
    return {
      schemaVersion: 'falsum.receipt.v1',
      verdict: hasBlocker ? 'BLOCK' : 'PASS',
      findings,
      errors: [],
    };
  } catch (err) {
    return failure(err);
  }
}
