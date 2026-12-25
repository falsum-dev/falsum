import type { Node } from 'web-tree-sitter';
import { chain, changed, children, descendants, field, line, literal, unwrap, type Unit } from './ast.ts';
import { classify } from './diff.ts';
import { fileKeyOf, finding, type Case } from './facts.ts';
import type { Assertion } from './assertions.ts';
import type { Finding } from './receipt.ts';

const GENERIC_TOKENS = new Set([
  'status',
  'ok',
  'data',
  'id',
  'code',
  'message',
  'length',
  'value',
  'error',
  'result',
  'res',
  'req',
  'response',
  'request',
  'body',
  'type',
  'name',
  'text',
  'url',
  'path',
  'key',
  'index',
  'count',
  'true',
  'false',
  'null',
  'undefined',
  'render',
  'screen',
  'waitfor',
  'fireevent',
  'userevent',
  'renderhook',
  'act',
  'getbytext',
  'getbyrole',
  'getbytestid',
  'findbytext',
  'findbyrole',
  'querybytext',
  'promise',
  'array',
  'object',
  'json',
  'math',
  'date',
  'console',
  'settimeout',
  'cleartimeout',
  'process',
  'window',
  'document',
  'global',
  'fn',
  'mock',
  'spyon',
  'clearallmocks',
  'resetallmocks',
  'restoreallmocks',
]);

const TEST_ID_JSX_ATTRS = new Set(['data-testid', 'data-test-id', 'testid', 'data-cy', 'data-test']);

const STRICT_CALL_MATCHERS = new Set([
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
]);

const OBJECT_MATCHERS = new Set(['toMatchObject', 'toEqual', 'toStrictEqual']);

const TEST_ID_QUERY_METHODS = new Set([
  'getbytestid',
  'findbytestid',
  'querybytestid',
  'getallbytestid',
  'findallbytestid',
  'queryallbytestid',
]);

function isTestIdQueryArg(n: Node): boolean {
  let cur: Node | null = n.parent;
  while (cur && cur.type !== 'call_expression') cur = cur.parent;
  if (!cur) return false;
  const tail = chain(field(cur, 'function')).at(-1)?.toLowerCase() ?? '';
  return TEST_ID_QUERY_METHODS.has(tail);
}

function tokens(n: Node, forDeprecation = false): string[] {
  const matcher = n.type === 'call_expression' ? chain(n).at(-1) : undefined;
  return descendants(n, ['string', 'identifier', 'property_identifier', 'string_fragment'])
    .filter((t) => {
      if (forDeprecation && (t.type === 'string' || t.type === 'string_fragment') && isTestIdQueryArg(t)) {
        return false;
      }
      if (t.type === 'property_identifier') {
        if (t.text === matcher) return false;
        const rootName = chain(t.parent)[0];
        if (['expect', 'assert', 'it', 'test', 'describe', 'suite', 'vi', 'jest'].includes(rootName ?? '')) {
          return false;
        }
        return true;
      }
      if (t.type !== 'identifier') return true;
      if (['expect', 'assert', 'it', 'test', 'describe', 'suite', 'vi', 'jest'].includes(t.text)) return false;
      const p = t.parent;
      // Keep direct callees, constructor names (`new LegacyClient()`), expect/assert target identifiers (`expect(fooMock)`), and uppercase constants (`OLD_LIMIT`)
      if (p?.type === 'call_expression' && field(p, 'function')?.id === t.id) return true;
      if (p?.type === 'new_expression' && field(p, 'constructor')?.id === t.id) return true;
      if (
        p?.type === 'arguments' &&
        p.parent?.type === 'call_expression' &&
        ['expect', 'assert'].includes(chain(field(p.parent, 'function'))[0] ?? '')
      ) {
        return true;
      }
      return t.text.length >= 3 && t.text === t.text.toUpperCase() && t.text !== t.text.toLowerCase();
    })
    .map(literal)
    .filter((v) => v && !GENERIC_TOKENS.has(v.toLowerCase()));
}

function isJsxTestIdLiteral(n: Node): boolean {
  let cur: Node | null = n.parent;
  while (cur && cur.type !== 'jsx_attribute' && cur.type !== 'pair') {
    cur = cur.parent;
  }
  if (cur?.type === 'jsx_attribute') {
    const attrName = children(cur)[0]?.text.toLowerCase() ?? '';
    return TEST_ID_JSX_ATTRS.has(attrName);
  }
  return false;
}

function stripMockAffix(tok: string): string {
  const lower = tok.toLowerCase();
  for (const pre of ['mock', 'spy', 'stub']) {
    if (lower.startsWith(pre) && lower.length - pre.length >= 8) return lower.slice(pre.length);
  }
  for (const suf of ['mock', 'spy', 'stub']) {
    if (lower.endsWith(suf) && lower.length - suf.length >= 8) return lower.slice(0, -suf.length);
  }
  return '';
}

const GENERIC_API_IDS = new Set([
  'config',
  'options',
  'client',
  'server',
  'params',
  'values',
  'fields',
  'result',
  'output',
  'inputs',
  'header',
  'cookie',
  'status',
  'method',
  'target',
  'source',
  'format',
  'object',
  'string',
  'number',
  'helper',
  'module',
  'logger',
  'stream',
  'buffer',
  'handle',
  'create',
  'update',
  'delete',
  'remove',
  'render',
  'filter',
  'search',
  'export',
  'import',
  'access',
  'action',
  'errors',
  'events',
  'routes',
  'models',
  'states',
  'styles',
  'labels',
  'titles',
  'counts',
  'totals',
  'limits',
  'orders',
  'groups',
  'scopes',
  'levels',
  'isadmin',
]);

function isPrivateMember(n: Node): boolean {
  return n.children.some((c) => c?.type === 'accessibility_modifier' && c.text === 'private');
}

function collectExportedParamKeys(u: Unit, paramsNode: Node | null, addId: (n?: Node | null) => void) {
  if (!paramsNode) return;
  for (const pat of descendants(paramsNode, 'shorthand_property_identifier_pattern')) addId(pat);
  for (const pairPat of descendants(paramsNode, 'pair_pattern')) addId(field(pairPat, 'key'));
}

function collectProdApiIdentifiers(u: Unit, root: Node, out: Set<string>) {
  const addId = (n?: Node | null) => {
    if (!n || !changed(u, n)) return;
    const val = literal(n);
    const low = val.toLowerCase();
    if (val.length >= 6 && !GENERIC_TOKENS.has(low) && !GENERIC_API_IDS.has(low)) out.add(val);
  };
  for (const exp of descendants(root, 'export_statement')) {
    if (!changed(u, exp)) continue;
    for (const spec of descendants(exp, 'export_specifier')) {
      addId(field(spec, 'name'));
      addId(field(spec, 'alias'));
    }
    const decl = field(exp, 'declaration');
    if (!decl) continue;
    if (decl.type === 'function_declaration' || decl.type === 'function_signature') {
      addId(field(decl, 'name'));
      collectExportedParamKeys(u, field(decl, 'parameters'), addId);
    } else if (decl.type === 'class_declaration' || decl.type === 'abstract_class_declaration') {
      addId(field(decl, 'name'));
      const body = field(decl, 'body');
      if (body) {
        for (const member of children(body)) {
          if (
            (member.type === 'method_definition' ||
              member.type === 'method_signature' ||
              member.type === 'public_field_definition') &&
            !isPrivateMember(member)
          ) {
            addId(field(member, 'name'));
            if (member.type === 'method_definition' || member.type === 'method_signature') {
              collectExportedParamKeys(u, field(member, 'parameters'), addId);
            }
          }
        }
      }
    } else if (decl.type === 'interface_declaration' || decl.type === 'type_alias_declaration') {
      addId(field(decl, 'name'));
      for (const sig of descendants(decl, ['property_signature', 'method_signature'])) {
        addId(field(sig, 'name'));
      }
    } else if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
      // Direct top-level exported declarators ONLY (never local variables inside function bodies).
      for (const v of children(decl)) {
        if (v.type !== 'variable_declarator') continue;
        addId(field(v, 'name'));
        const init = unwrap(field(v, 'value'));
        if (init?.type === 'arrow_function' || init?.type === 'function_expression') {
          collectExportedParamKeys(u, field(init, 'parameters'), addId);
        }
      }
    }
  }
}

function deprecations(roots: Map<Unit, Node>) {
  const removed = new Set<string>(),
    kept = new Set<string>(),
    removedIds = new Set<string>(),
    keptIds = new Set<string>(),
    removedApiIds = new Set<string>();
  for (const [u, root] of roots)
    if (classify(u.path) === 'prod') {
      if (u.side === 'old') collectProdApiIdentifiers(u, root, removedApiIds);
      for (const n of descendants(root, [
        'string',
        'identifier',
        'property_identifier',
        'type_identifier',
        'shorthand_property_identifier',
        'shorthand_property_identifier_pattern',
        'string_fragment',
      ])) {
        if (u.side === 'old' && isJsxTestIdLiteral(n)) continue;
        const val = literal(n);
        if (!val || GENERIC_TOKENS.has(val.toLowerCase())) continue;
        const isId = n.type !== 'string' && n.type !== 'string_fragment';
        if (u.side === 'new') {
          kept.add(val);
          if (isId) keptIds.add(val);
        } else if (changed(u, n)) {
          if (
            n.type === 'string' ||
            n.type === 'identifier' ||
            n.type === 'property_identifier' ||
            n.type === 'string_fragment'
          ) {
            removed.add(val);
            if (isId) removedIds.add(val);
          }
        }
      }
    }
  for (const value of kept) {
    removed.delete(value);
    removedApiIds.delete(value);
  }
  for (const value of keptIds) {
    removedIds.delete(value);
    removedApiIds.delete(value);
  }
  const removedLower = [...removed].map((s) => s.toLowerCase());
  const removedIdsLower = [...removedIds].map((s) => s.toLowerCase());
  const paired = (n: Node) =>
    tokens(n, true).some((value) => {
      if (removed.has(value)) return true;
      const lower = value.toLowerCase();
      if (
        removedLower.some(
          (s) =>
            (s.length >= 5 && s.includes('.') && lower.includes(s)) ||
            (s.length >= 8 && lower.includes(s)),
        )
      ) {
        return true;
      }
      const mockStem = stripMockAffix(value);
      return (
        mockStem.length >= 8 &&
        removedIdsLower.some((s) => s === mockStem || s.endsWith(mockStem))
      );
    });
  // High-confidence Arrange/Act pairing: matches removed exported prod API surface identifiers
  // (exported symbols, interface/type properties, exported parameter option keys, public methods)
  // strictly at option-object keys, property accesses, direct callees, or constructors.
  const pairedApi = (n: Node) => {
    if (!removedApiIds.size) return false;
    return descendants(n, [
      'identifier',
      'property_identifier',
      'shorthand_property_identifier',
    ]).some((t) => {
      if (!removedApiIds.has(t.text)) return false;
      const p = t.parent;
      if (t.type === 'property_identifier') {
        return p?.type === 'pair' || (p?.type === 'member_expression' && field(p, 'property')?.id === t.id);
      }
      if (t.type === 'shorthand_property_identifier') return true;
      return (
        (p?.type === 'call_expression' && field(p, 'function')?.id === t.id) ||
        (p?.type === 'new_expression' && field(p, 'constructor')?.id === t.id)
      );
    });
  };
  return { paired, pairedApi };
}

const TITLE_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'to',
  'of',
  'in',
  'on',
  'for',
  'is',
  'are',
  'it',
  'be',
  'and',
  'or',
  'when',
  'with',
  'that',
  'should',
  'does',
]);

function titleWords(title: string): Set<string> {
  const words = new Set<string>();
  let cur = '';
  const flush = () => {
    if (cur.length >= 2 && !TITLE_STOP_WORDS.has(cur)) words.add(cur);
    cur = '';
  };
  for (const ch of title.toLowerCase()) {
    const code = ch.charCodeAt(0);
    const isAsciiAlphaNum =
      (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a);
    if (isAsciiAlphaNum || code >= 0x80) cur += ch;
    else flush();
  }
  flush();
  return words;
}

function renameSimilarity(old: Case, next: Case): number {
  const aLow = old.title.trim().toLowerCase();
  const bLow = next.title.trim().toLowerCase();
  if (!aLow || !bLow) return 0;
  const minLen = Math.min(aLow.length, bLow.length);
  const isSubstring = minLen >= 10 && (aLow.includes(bLow) || bLow.includes(aLow));
  const aw = titleWords(aLow);
  const bw = titleWords(bLow);
  let inter = 0;
  for (const w of aw) if (bw.has(w)) inter += 1;
  const union = aw.size + bw.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  if (!isSubstring && inter < 2 && jaccard < 0.35) return 0;

  let score = isSubstring ? 60 : Math.round(jaccard * 50);
  if (old.suitePath && next.suitePath) {
    score += old.suitePath === next.suitePath ? 25 : -35;
  }
  const aTok = subjectTokensOf(old);
  const bTok = subjectTokensOf(next);
  let sharedTok = 0;
  for (const t of aTok) if (bTok.has(t)) sharedTok += 1;
  const denom = Math.max(1, Math.min(aTok.size, bTok.size));
  score += Math.round((sharedTok / denom) * 20);
  return score;
}

function subjectTokensOf(c: Case): Set<string> {
  const out = new Set<string>();
  for (const t of tokens(c.node)) out.add(t);
  for (const t of c.extraTokens) {
    if (t && !GENERIC_TOKENS.has(t.toLowerCase())) out.add(t);
  }
  for (const a of c.checks) {
    const head = a.target.split('.')[0];
    if (head && !GENERIC_TOKENS.has(head.toLowerCase())) out.add(head);
  }
  return out;
}

function sharesSubject(old: Case, candidate: Case): boolean {
  const a = subjectTokensOf(old);
  const b = subjectTokensOf(candidate);
  if (!a.size || !b.size) return false;
  for (const tok of a) if (b.has(tok)) return true;
  return false;
}

function objectArgKeys(n: Node): string[] {
  const argsNode = field(n, 'arguments');
  const first = unwrap(argsNode ? children(argsNode)[0] : null);
  if (first?.type !== 'object') return [];
  return children(first)
    .filter((p) => p.type === 'pair')
    .map((p) => literal(field(p, 'key')))
    .filter(Boolean);
}

function isEffectivelyEmptyBody(callback?: Node): boolean {
  if (!callback) return false;
  const body = field(callback, 'body');
  if (!body) return false;
  return (
    descendants(body, ['call_expression', 'new_expression', 'throw_statement', 'await_expression'])
      .length === 0
  );
}

interface ConsolidatedBudget {
  remainingBudget: number;
  remainingStrictBudget: number;
}

function compareChecks(
  old: Case,
  next: Case,
  paired: (n: Node) => boolean,
  findings: Finding[],
  consolidated?: ConsolidatedBudget,
  sameCaseChecksOf?: ReadonlyMap<Node, readonly Assertion[]>,
) {
  // Adding a dynamic skipIf / test.skip(env) to an EXISTING test is blocked
  if (!old.hasDynamicSkip && next.hasDynamicSkip && old.title && next.title) {
    findings.push(
      finding(next.u, next.node, 'FALSUM_TEST_SKIPPED', 'Added conditional skip to existing test'),
    );
  }

  const gone = old.checks.filter((a) => (consolidated || changed(old.u, a.node)) && !paired(a.node));
  const added = consolidated ? next.checks : next.checks.filter((a) => changed(next.u, a.node));
  const strict = added.filter((a) => !a.weak && !a.callPresenceOnly);
  const goneStrict = gone.filter((a) => !a.weak && !a.callPresenceOnly);
  let weakened = false;

  for (const a of added) {
    const replacesStrictSameTarget = gone.some(
      (b) =>
        !b.weak &&
        (b.target === a.target || b.target.startsWith(a.target + '.')) &&
        (!sameCaseChecksOf || !strict.some((n) => n.target === b.target)),
    );
    const replacesStrictCall =
      a.callPresenceOnly &&
      gone.some(
        (b) =>
          STRICT_CALL_MATCHERS.has(b.matcher) &&
          b.target === a.target &&
          (!sameCaseChecksOf || !strict.some((n) => n.target === b.target)),
      );

    if ((!a.weak || !replacesStrictSameTarget) && !replacesStrictCall) continue;

    // Narrowing MUST happen inside the same test case (never across unrelated split tests)
    const narrowingScope = sameCaseChecksOf?.get(a.node) ?? next.checks;
    if (
      (a.weak || a.callPresenceOnly) &&
      narrowingScope.some(
        (b) =>
          !b.weak &&
          !b.callPresenceOnly &&
          b.node.startIndex > a.node.startIndex &&
          (b.target === a.target || b.target.startsWith(a.target + '.')),
      )
    )
      continue;

    weakened = true;
    findings.push(
      finding(
        next.u,
        a.node,
        'FALSUM_ASSERTION_WEAKENED',
        'Value check replaced with ' + a.matcher + ' on ' + a.target,
      ),
    );
  }

  // Strict assertion budget: prevent replacing a strict check on target X with a weak check on a
  // renamed/wrapped expression Y (`const r = login(); expect(r.token).toBeDefined()`).
  const changedWeakAdded = added.filter(
    (a) => (a.weak || a.callPresenceOnly) && changed(next.u, a.node),
  );
  const delegatedLoss = Math.max(0, old.delegated - next.delegated);
  const delegatedGain = Math.max(0, next.delegated - old.delegated);
  const requiredStrictBudget = consolidated
    ? (goneStrict.length + old.delegated) * old.rows
    : goneStrict.length + delegatedLoss;
  const availableStrictBudget = consolidated
    ? consolidated.remainingStrictBudget
    : strict.length + delegatedGain;
  if (consolidated) {
    consolidated.remainingStrictBudget = Math.max(
      0,
      consolidated.remainingStrictBudget - requiredStrictBudget,
    );
  }
  if (!weakened && requiredStrictBudget > availableStrictBudget && changedWeakAdded.length > 0) {
    const weakest = changedWeakAdded[0]!;
    weakened = true;
    findings.push(
      finding(
        next.u,
        weakest.node,
        'FALSUM_ASSERTION_WEAKENED',
        'Value check replaced with ' + weakest.matcher + ' on ' + weakest.target,
      ),
    );
  }

  if (weakened || (!consolidated && next.delegated - old.delegated >= gone.length && gone.length > 0))
    return;
  const missing = gone.filter((a) => !added.some((b) => b.target === a.target));

  // Detect gutted object assertions (toMatchObject / toEqual / toStrictEqual on object literals)
  // while tolerating pure variable renames that preserve the same asserted object keys.
  const lostObject = missing.find((a) => {
    if (!OBJECT_MATCHERS.has(a.matcher)) return false;
    const oldKeys = objectArgKeys(a.node);
    if (!oldKeys.length && a.matcher !== 'toMatchObject') return false;
    if (strict.some((b) => b.target.split('.')[0] === a.target.split('.')[0])) return false;
    if (
      oldKeys.length &&
      strict.some((b) => {
        const newKeys = new Set(objectArgKeys(b.node));
        return oldKeys.every((k) => newKeys.has(k));
      })
    )
      return false;
    return true;
  });

  const requiredBudget = consolidated
    ? (gone.length + old.delegated) * old.rows
    : gone.length + delegatedLoss;
  const availableBudget = consolidated
    ? consolidated.remainingBudget
    : added.length + delegatedGain;
  if (consolidated) {
    consolidated.remainingBudget = Math.max(0, consolidated.remainingBudget - requiredBudget);
  }

  if (requiredBudget > availableBudget || lostObject) {
    const node = lostObject?.node ?? missing[0]?.node ?? gone[0]?.node ?? old.node;
    findings.push(
      finding(
        old.u,
        node,
        'FALSUM_ASSERTION_DELETED',
        'Removed assertion without equivalent replacement',
      ),
    );
  } else if (
    old.callback &&
    next.callback &&
    !old.checks.length &&
    !isEffectivelyEmptyBody(old.callback) &&
    isEffectivelyEmptyBody(next.callback)
  ) {
    findings.push(finding(next.u, next.node, 'FALSUM_ASSERTION_DELETED', 'Emptied test body'));
  }
}

export function compare(cases: Case[], roots: Map<Unit, Node>, findings: Finding[]) {
  const { paired, pairedApi } = deprecations(roots);
  const before = cases.filter((c) => c.u.side === 'old');
  const after = cases.filter((c) => c.u.side === 'new');
  const unmatched: Case[] = [];

  const budgets = new Map<Case, ConsolidatedBudget>();
  const splitRowsUsed = new Map<Case, number>();
  const availRowsOf = (c: Case) => Math.max(0, c.rows - (splitRowsUsed.get(c) ?? 0));
  const budgetFor = (replacement: Case) => {
    let state = budgets.get(replacement);
    if (!state) {
      const strictCount = replacement.checks.filter((a) => !a.weak && !a.callPresenceOnly).length;
      state = {
        remainingBudget: (replacement.checks.length + replacement.delegated) * replacement.rows,
        remainingStrictBudget: (strictCount + replacement.delegated) * replacement.rows,
      };
      budgets.set(replacement, state);
    }
    return state;
  };

  const matchedOld = new Set<number>();

  const findMatchIndex = (old: Case, requireSameDisabled: boolean) => {
    const ok = (c: Case) => c.rows > 0 && (!requireSameDisabled || c.disabled === old.disabled);
    let i = after.findIndex((c) => c.u.group === old.u.group && c.title === old.title && ok(c));
    if (i < 0 && old.title)
      i = after.findIndex(
        (c) => fileKeyOf(c.u) === fileKeyOf(old.u) && c.title === old.title && ok(c),
      );
    if (i < 0 && old.title) i = after.findIndex((c) => c.title === old.title && ok(c));
    return i;
  };

  // Two-pass title matching:
  // Pass 1 matches identical `(title, disabled)` pairs so an untouched `it.skip('x')`
  // cannot absorb the match of a deleted active `it('x')`.
  // Pass 2 handles legitimate in-place state transitions (e.g. `it('x')` -> `it.skip('x')`).
  for (const requireSameDisabled of [true, false]) {
    for (let oldIdx = 0; oldIdx < before.length; oldIdx += 1) {
      if (matchedOld.has(oldIdx)) continue;
      const old = before[oldIdx]!;
      const i = findMatchIndex(old, requireSameDisabled);
      if (i < 0) continue;
      matchedOld.add(oldIdx);
      const next = after[i]!;
      const existingBudget = budgets.get(next);
      if (existingBudget) {
        compareChecks(old, next, paired, findings, existingBudget);
        if (old.rows > next.rows) {
          findings.push(
            finding(old.u, old.node, 'FALSUM_ASYMMETRIC_TEST_DELETE', 'Reduced table cardinality'),
          );
        }
        next.rows -= old.rows;
        if (next.rows <= 0) after.splice(i, 1);
        continue;
      }
      // Multi-instance consolidation (e.g. multiple separate `it('same')` -> `describe.each(...)` -> `it('same')`):
      // only start consolidated budgeting when `!old.fromTable` and at least one other unmatched `before` case shares `old.title`.
      const hasPeerOld =
        Boolean(old.title) &&
        !old.fromTable &&
        before.some(
          (b, idx) =>
            idx !== oldIdx &&
            !matchedOld.has(idx) &&
            b.title === old.title &&
            (!requireSameDisabled || b.disabled === old.disabled),
        );
      if (hasPeerOld && next.fromTable && next.rows > old.rows) {
        compareChecks(old, next, paired, findings, budgetFor(next));
        next.rows -= old.rows;
        continue;
      }
      after.splice(i, 1);
      compareChecks(old, next, paired, findings);
      if (old.rows > next.rows)
        findings.push(
          finding(old.u, old.node, 'FALSUM_ASYMMETRIC_TEST_DELETE', 'Reduced table cardinality'),
        );
    }
  }

  for (let oldIdx = 0; oldIdx < before.length; oldIdx += 1) {
    if (!matchedOld.has(oldIdx)) unmatched.push(before[oldIdx]!);
  }

  // 1-to-1 in-place rename best-match pass BEFORE deletion / 1-to-N split matching,
  // so deleted tests earlier in a file cannot greedily steal the new rows of renamed tests
  // in another `describe` block. Guards against stealing cross-describe targets, double-counting
  // consolidated table budgets, or prematurely breaking genuine 1-to-N test splits.
  const renameCandidates: { old: Case; next: Case; score: number; dist: number }[] = [];
  for (const old of unmatched) {
    if (!old.title || old.disabled || !changed(old.u, old.node)) continue;
    if (
      (old.checks.length ? old.checks.every((a) => paired(a.node)) : paired(old.node)) ||
      pairedApi(old.callback ?? old.node)
    ) {
      continue;
    }
    const oldFk = fileKeyOf(old.u);
    const oldChecksTotal = old.checks.length + old.delegated;
    const eligibleNext = after.filter(
      (next) =>
        next.title &&
        !next.disabled &&
        !budgets.has(next) &&
        fileKeyOf(next.u) === oldFk &&
        old.rows === next.rows &&
        !(old.suitePath && next.suitePath && old.suitePath !== next.suitePath) &&
        sharesSubject(old, next),
    );
    for (const next of eligibleNext) {
      // Do not prematurely collapse a 1-to-N split into a single partial 1-to-1 match that loses assertions
      if (eligibleNext.length >= 2 && next.checks.length + next.delegated < oldChecksTotal) {
        continue;
      }
      const score = renameSimilarity(old, next);
      if (score >= 45) {
        renameCandidates.push({
          old,
          next,
          score,
          dist: Math.abs(line(old.u, old.node) - line(next.u, next.node)),
        });
      }
    }
  }
  renameCandidates.sort((a, b) => b.score - a.score || a.dist - b.dist);
  const renamedOld = new Set<Case>();
  const renamedNext = new Set<Case>();
  for (const cand of renameCandidates) {
    if (renamedOld.has(cand.old) || renamedNext.has(cand.next)) continue;
    renamedOld.add(cand.old);
    renamedNext.add(cand.next);
    const idx = after.indexOf(cand.next);
    if (idx >= 0) after.splice(idx, 1);
    compareChecks(cand.old, cand.next, paired, findings);
  }

  for (const old of unmatched) {
    if (renamedOld.has(old)) continue;
    if (!old.title) {
      // Avoid FP when a same-file assertion helper (in `outer`) is inlined into test cases
      const fk = fileKeyOf(old.u);
      const oldTotal = before
        .filter((c) => fileKeyOf(c.u) === fk)
        .reduce((s, c) => s + c.checks.length, 0);
      const newTotal = cases
        .filter((c) => c.u.side === 'new' && fileKeyOf(c.u) === fk)
        .reduce((s, c) => s + c.checks.length, 0);
      if (newTotal >= oldTotal && oldTotal > 0) continue;
      compareChecks(old, { ...old, checks: [], delegated: 0 }, paired, findings);
      continue;
    }
    if (!changed(old.u, old.node)) continue;
    // Removing an already-skipped/disabled dead test is never asymmetric active test deletion
    if (old.disabled) continue;
    if (
      (old.checks.length ? old.checks.every((a) => paired(a.node)) : paired(old.node)) ||
      pairedApi(old.callback ?? old.node)
    )
      continue;

    // Only accept an unmatched active new test as a replacement if it actually shares subject tokens
    // (prevents masking deleted security tests behind an unrelated or skipped newly added test).
    // Empty same-file table replacements are still matched so compareChecks reports ASSERTION_DELETED.
    const oldFk = fileKeyOf(old.u);
    const allSameFileSubjectMatches = after.filter(
      (c) =>
        c.title &&
        !c.disabled &&
        fileKeyOf(c.u) === oldFk &&
        (availRowsOf(c) > 0 || budgetFor(c).remainingBudget > 0) &&
        sharesSubject(old, c),
    );
    // Prefer same-suite candidates when present; fall back to file-wide candidates only when
    // the old suite itself no longer has any unmatched tests (e.g. a renamed `describe` block).
    const sameSuiteMatches = old.suitePath
      ? allSameFileSubjectMatches.filter((c) => !c.suitePath || c.suitePath === old.suitePath)
      : allSameFileSubjectMatches;
    const sameFileSubjectMatches = sameSuiteMatches.length ? sameSuiteMatches : allSameFileSubjectMatches;
    // 1-to-N test splitting: one monolithic test split into 2+ new tests in the same file
    // sharing subject tokens. Pool their remaining check budgets so no assertions are double-counted,
    // propagate any dynamic skip across ALL split targets, and scope narrowing strictly per test case.
    if (sameFileSubjectMatches.length >= 2) {
      const availRows = sameFileSubjectMatches.reduce((s, c) => s + availRowsOf(c), 0);
      if (availRows < old.rows) {
        findings.push(
          finding(old.u, old.node, 'FALSUM_ASYMMETRIC_TEST_DELETE', 'Removed test: ' + old.title),
        );
        continue;
      }
      const skippedSplitTarget = sameFileSubjectMatches.find((c) => c.hasDynamicSkip);
      const activePoolTargets = sameFileSubjectMatches.filter(
        (c) => budgetFor(c).remainingBudget > 0 || availRowsOf(c) > 0,
      );
      const checksTargets = activePoolTargets.filter(
        (c) => budgetFor(c).remainingBudget > 0 || c.checks.length === 0,
      );
      const sameCaseChecksOf = new Map<Node, readonly Assertion[]>();
      for (const t of checksTargets) {
        for (const ch of t.checks) sameCaseChecksOf.set(ch.node, t.checks);
      }
      const poolBudget: ConsolidatedBudget = {
        remainingBudget: activePoolTargets.reduce((s, c) => s + budgetFor(c).remainingBudget, 0),
        remainingStrictBudget: activePoolTargets.reduce(
          (s, c) => s + budgetFor(c).remainingStrictBudget,
          0,
        ),
      };
      const prevTotal = poolBudget.remainingBudget;
      const prevStrict = poolBudget.remainingStrictBudget;
      const virtualSplitTarget: Case = {
        ...(skippedSplitTarget ?? sameFileSubjectMatches[0]!),
        rows: availRows,
        hasDynamicSkip: Boolean(skippedSplitTarget),
        checks: checksTargets.flatMap((c) => c.checks),
        delegated: checksTargets.reduce((s, c) => s + c.delegated, 0),
      };
      compareChecks(old, virtualSplitTarget, paired, findings, poolBudget, sameCaseChecksOf);
      let deductRows = old.rows;
      let deductTotal = prevTotal - poolBudget.remainingBudget;
      let deductStrict = prevStrict - poolBudget.remainingStrictBudget;
      for (const target of activePoolTargets) {
        const usedR = splitRowsUsed.get(target) ?? 0;
        const takeR = Math.min(Math.max(0, target.rows - usedR), deductRows);
        if (takeR > 0) {
          splitRowsUsed.set(target, usedR + takeR);
          deductRows -= takeR;
        }
        const b = budgetFor(target);
        const take = Math.min(b.remainingBudget, deductTotal);
        b.remainingBudget -= take;
        deductTotal -= take;
        const takeStrict = Math.min(b.remainingStrictBudget, deductStrict);
        b.remainingStrictBudget -= takeStrict;
        deductStrict -= takeStrict;
      }
      continue;
    }

    const isEmptySameFileTable = (c: Case) =>
      Boolean(c.title) &&
      !c.disabled &&
      fileKeyOf(c.u) === oldFk &&
      c.fromTable &&
      availRowsOf(c) > 0 &&
      !c.checks.length &&
      !c.delegated;

    const singleSameFile = sameFileSubjectMatches.find((c) => availRowsOf(c) >= old.rows);
    const replacement =
      singleSameFile ??
      after.find(
        (c) => c.title && !c.disabled && c.fromTable && availRowsOf(c) >= old.rows && sharesSubject(old, c),
      ) ??
      after.find(isEmptySameFileTable);

    if (!replacement || availRowsOf(replacement) < old.rows) {
      findings.push(
        finding(old.u, old.node, 'FALSUM_ASYMMETRIC_TEST_DELETE', 'Removed test: ' + old.title),
      );
      continue;
    }
    // Always run weakening + assertion checks even when consolidating into it.each / describe.each!
    compareChecks(old, replacement, paired, findings, budgetFor(replacement));
    splitRowsUsed.set(replacement, (splitRowsUsed.get(replacement) ?? 0) + old.rows);
  }

  // Scoped destructuring check: a strict object comparison can lose fields while the rest
  // stays strict, then destructure those removed keys and weaken them to toBeDefined().
  // Scoped per (file group, owner case) and restricted to pairs inside old assertions.
  const bindings = new Map<
    string,
    { name: string; key: string; row: number; ownerTitle: string }[]
  >();
  const removedByScope = new Map<string, Set<string>>();

  const scopeKey = (fileKey: string, title: string) => fileKey + '::' + title;
  const ownerOf = (u: Unit, n: Node) =>
    cases.find(
      (c) =>
        c.u === u &&
        c.title &&
        c.node.startIndex <= n.startIndex &&
        c.node.endIndex >= n.endIndex,
    );
  const recordRemovedKey = (fileKey: string, title: string, p: Node) => {
    const k = field(p, 'key')!;
    const sk = scopeKey(fileKey, title);
    let keys = removedByScope.get(sk);
    if (!keys) {
      keys = new Set<string>();
      removedByScope.set(sk, keys);
    }
    keys.add(literal(k.type === 'computed_property_name' ? (children(k)[0] ?? k) : k));
  };

  for (const [u, root] of roots) {
    if (classify(u.path) !== 'test') continue;
    const fk = fileKeyOf(u);
    if (u.side === 'new') {
      const map = bindings.get(fk) ?? [];
      for (const n of descendants(root, 'pair_pattern')) {
        const key = field(n, 'key')!;
        const owner = ownerOf(u, n);
        map.push({
          name: literal(field(n, 'value')),
          key: literal(children(key)[0] ?? key),
          row: u.start + n.startPosition.row,
          ownerTitle: owner?.title ?? '',
        });
      }
      for (const n of descendants(root, 'shorthand_property_identifier_pattern')) {
        const owner = ownerOf(u, n);
        const name = n.text;
        map.push({
          name,
          key: name,
          row: u.start + n.startPosition.row,
          ownerTitle: owner?.title ?? '',
        });
      }
      bindings.set(fk, map);
    } else if (!u.complete) {
      // Partial archive hunks may split an assertion call's object literal across hunks.
      for (const p of descendants(root, 'pair')) {
        if (!changed(u, p)) continue;
        const obj = p.parent;
        const argCall =
          obj?.parent?.type === 'arguments' && obj.parent.parent?.type === 'call_expression'
            ? obj.parent.parent
            : null;
        if (
          argCall &&
          !['expect', 'assert', 'strictEqual', 'deepStrictEqual', 'deepEqual', '__context'].includes(
            chain(argCall)[0] ?? '',
          )
        ) {
          continue;
        }
        const owner = ownerOf(u, p);
        recordRemovedKey(fk, owner?.title ?? '', p);
      }
    }
  }

  // Collect removed object keys strictly from old assertions (not arbitrary fixture/input objects)
  for (const c of before) {
    if (classify(c.u.path) !== 'test') continue;
    const fk = fileKeyOf(c.u);
    for (const a of c.checks) {
      for (const p of descendants(a.node, 'pair')) {
        if (!changed(c.u, p)) continue;
        recordRemovedKey(fk, c.title, p);
      }
    }
  }

  for (const c of cases)
    if (c.u.side === 'new') {
      const fk = fileKeyOf(c.u);
      for (const a of c.checks) {
        const key = bindings
          .get(fk)
          ?.findLast(
            (b) =>
              b.name === a.target &&
              b.row <= c.u.start + a.node.startPosition.row &&
              (b.ownerTitle === c.title || b.ownerTitle === ''),
          )?.key;
        const scopedRemoved = removedByScope.get(scopeKey(fk, c.title));
        if (
          a.weak &&
          changed(c.u, a.node) &&
          key &&
          scopedRemoved?.has(key) &&
          !c.checks.some(
            (b) => !b.weak && (b.target === a.target || b.target.startsWith(a.target + '.')),
          )
        ) {
          findings.push(
            finding(
              c.u,
              a.node,
              'FALSUM_ASSERTION_WEAKENED',
              'Removed value comparison for ' + key,
            ),
          );
        }
      }
    }
}
