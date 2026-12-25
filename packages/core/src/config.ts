import type { Node } from 'web-tree-sitter';
import { parse } from 'smol-toml';
import { changed, children, descendants, field, line, literal, unwrap, type Unit } from './ast.ts';
import { evalConstBool } from './assertions.ts';
import { classify } from './diff.ts';
import { ALL_RULES, severityFor, type Finding, type RuleId } from './receipt.ts';

const THRESHOLD_KEYS = new Set([
  'lines',
  'functions',
  'statements',
  'branches',
  'coverageThreshold',
]);

const TEST_LINT_RULES = [
  'no-disabled-tests',
  'no-skipped-test',
  'no-focused-tests',
  'expect-expect',
  'no-conditional-expect',
];

const WEAK_SCRIPT_PREFIXES = ['true', ':', 'exit 0', 'echo', 'node -e', 'node --eval'];
const WEAK_SCRIPT_CLAUSES = [
  '||true',
  '||:',
  '||exit 0',
  '||echo',
  ';true',
  ';:',
  ';exit 0',
  '--passwithnotests',
  '--pass-with-no-tests',
];
const TEST_RUNNER_MARKERS = [
  'npm test',
  'npm run test',
  'pnpm test',
  'pnpm run test',
  'yarn test',
  'vitest',
  'jest',
  'playwright',
  'node --test',
  'pytest',
  'bun test',
  'falsum',
  'mocha',
  'ava',
  'tap',
];

function stripUnquotedComment(raw: string): string {
  let quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw;
}

function collapseSpaces(raw: string): string {
  let out = '';
  let prevSpace = false;
  for (const ch of raw.trim()) {
    const isWs = ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
    if (isWs) {
      if (!prevSpace) out += ' ';
      prevSpace = true;
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out;
}

function isWeakCommandText(value: string): boolean {
  const clean = collapseSpaces(stripUnquotedComment(value)).toLowerCase();
  if (!clean) return true;
  if (
    WEAK_SCRIPT_PREFIXES.some(
      (p) => clean === p || clean.startsWith(p + ' ') || clean.startsWith(p + ';'),
    )
  )
    return true;
  const compactOps = clean
    .replaceAll(' || ', '||')
    .replaceAll('|| ', '||')
    .replaceAll(' ||', '||')
    .replaceAll(' ; ', ';')
    .replaceAll('; ', ';')
    .replaceAll(' ;', ';');
  return WEAK_SCRIPT_CLAUSES.some((c) => compactOps.includes(c));
}

function isTestCommandText(value: string): boolean {
  const clean = collapseSpaces(stripUnquotedComment(value)).toLowerCase();
  return TEST_RUNNER_MARKERS.some((m) => clean.includes(m));
}

function isBlanketOrTestEslintDisable(commentText: string): boolean {
  const idx = commentText.indexOf('eslint-disable');
  if (idx < 0) return false;
  if (TEST_LINT_RULES.some((rule) => commentText.includes(rule))) return true;
  let after = commentText.slice(idx + 'eslint-disable'.length);
  if (after.startsWith('-next-line')) after = after.slice('-next-line'.length);
  else if (after.startsWith('-line')) after = after.slice('-line'.length);
  const rest = after.replaceAll('*/', '').trim();
  return !rest || rest.startsWith('--');
}

function validateFalsumToml(data: Record<string, unknown>) {
  for (const key of Object.keys(data)) {
    if (!['ignore', 'replay', 'command', 'timeoutMs', 'profile', 'block'].includes(key))
      throw new Error('Unknown .falsum.toml option: ' + key);
  }
  const {
    ignore = [],
    replay = true,
    command = ['npm', 'test'],
    timeoutMs = 120000,
    profile = 'default',
    block = [],
  } = data;
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0 && !x.includes('\0'));
  if (
    !strings(ignore) ||
    typeof replay !== 'boolean' ||
    !strings(command) ||
    !command.length ||
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647 ||
    (profile !== 'default' && profile !== 'strict') ||
    !strings(block) ||
    !block.every((rule) => ALL_RULES.has(rule as RuleId))
  ) {
    throw new Error('Invalid .falsum.toml policy');
  }
}

function parseArrayItems(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((s) => s.trim().replaceAll("'", '').replaceAll('"', ''))
      .filter(Boolean);
  }
}

function extractTsKeyPath(pairNode: Node): string {
  const parts: string[] = [literal(field(pairNode, 'key'))];
  let prev: Node = pairNode;
  for (let cur = pairNode.parent; cur; prev = cur, cur = cur.parent) {
    if (cur.type === 'pair') {
      const k = literal(field(cur, 'key'));
      if (k) parts.unshift(k);
    } else if (cur.type === 'array') {
      const idx = children(cur).findIndex((c) => c.id === prev.id);
      if (idx >= 0) parts.unshift('[' + idx + ']');
    }
  }
  return parts.join('.');
}

function isNonTestExcludeScope(keyPath: string): boolean {
  const lower = keyPath.toLowerCase();
  return (
    lower.startsWith('optimizedeps.') ||
    lower.startsWith('build.') ||
    lower.startsWith('server.') ||
    lower.startsWith('ssr.') ||
    lower.startsWith('resolve.') ||
    lower.startsWith('assetsinclude') ||
    lower.startsWith('plugins.') ||
    lower.includes('.plugins.')
  );
}

function isCoverageScope(keyPath: string): boolean {
  const lower = keyPath.toLowerCase();
  return (
    lower.includes('coverage') ||
    lower === 'lines' ||
    lower === 'branches' ||
    lower === 'functions' ||
    lower === 'statements'
  );
}

function listGrew(baseRaw: string | undefined, nextRaw: string): boolean {
  const nextItems = parseArrayItems(nextRaw);
  if (!nextItems) return nextRaw !== '[]' && nextRaw !== baseRaw;
  if (!nextItems.length) return false;
  const baseItems = new Set(baseRaw ? (parseArrayItems(baseRaw) ?? []) : []);
  return nextItems.some((item) => !baseItems.has(item));
}

function normalizeYamlScalar(raw: string): string {
  const clean = stripUnquotedComment(raw).trim();
  const unquoted = clean.replaceAll('"', '').replaceAll("'", '').replaceAll(',', '').trim();
  const compact = unquoted.replaceAll(' ', '');
  if (compact === '${{true}}') return 'true';
  if (compact === '${{false}}') return 'false';
  return unquoted;
}

function isAgentHookJsonPath(lowerPath: string): boolean {
  return (
    lowerPath === '.claude/settings.json' ||
    lowerPath === '.claude/settings.local.json' ||
    lowerPath === '.cursor/hooks.json'
  );
}

// Minimal JSONC (comments + trailing commas) parser for `.claude/settings*.json` and
// `.cursor/hooks.json` without regexes, so benign JSONC comments never crash with INFRA_ERROR.
function parseJsonc(raw: string): unknown {
  const input = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  let out = '';
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += ' ';
        i += 1;
      } else if (ch === '\n') {
        out += '\n';
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
    } else if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
    } else {
      out += ch;
    }
  }
  if (inBlockComment) throw new Error('Unterminated block comment in JSONC');
  // Remove trailing commas before `}` or `]` outside strings.
  let clean = '';
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]!;
    if (inString) {
      clean += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && (out[j] === ' ' || out[j] === '\t' || out[j] === '\r' || out[j] === '\n')) {
        j += 1;
      }
      if (out[j] === '}' || out[j] === ']') continue;
    }
    clean += ch;
  }
  return JSON.parse(clean);
}

interface AgentHookPolicySnapshot {
  hooks: string[];
  globalDisableOrBypass: string[];
}

function inspectAgentHookConfig(lowerPath: string, parsed: unknown): AgentHookPolicySnapshot {
  const hooksOut: string[] = [];
  const bypassOut: string[] = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { hooks: hooksOut, globalDisableOrBypass: bypassOut };
  }
  const root = parsed as Record<string, unknown>;

  if (lowerPath === '.claude/settings.json' || lowerPath === '.claude/settings.local.json') {
    if (root.disableAllHooks === true) bypassOut.push('disableAllHooks: true');
    if (root.allowManagedHooksOnly === true) bypassOut.push('allowManagedHooksOnly: true');
    if (root.env && typeof root.env === 'object' && !Array.isArray(root.env)) {
      const val = (root.env as Record<string, unknown>).FALSUM_ALLOW_CONTRACT_DRIFT;
      if (val !== undefined && String(val).trim() !== '' && String(val).trim() !== '0' && val !== false) {
        bypassOut.push('env.FALSUM_ALLOW_CONTRACT_DRIFT');
      }
    }
    const hooks = root.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
      return { hooks: hooksOut, globalDisableOrBypass: bypassOut };
    }
    const stop = (hooks as Record<string, unknown>).Stop;
    if (!Array.isArray(stop)) return { hooks: hooksOut, globalDisableOrBypass: bypassOut };
    for (const entry of stop) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const entryRec = entry as Record<string, unknown>;
      const inner = entryRec.hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
        const rec = h as Record<string, unknown>;
        const cmd = rec.command;
        if (typeof cmd === 'string') {
          const low = cmd.toLowerCase();
          if (low.includes('falsum') && low.includes('hook') && low.includes('claude-code')) {
            hooksOut.push(
              JSON.stringify({
                target: 'claude',
                matcher: entryRec.matcher ?? null,
                if: entryRec.if ?? null,
                type: rec.type ?? null,
                command: collapseSpaces(cmd),
                timeout: rec.timeout ?? null,
                async: rec.async ?? false,
                enabled: rec.enabled ?? true,
              }),
            );
          }
        }
      }
    }
  } else if (lowerPath === '.cursor/hooks.json') {
    const hooks = root.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
      return { hooks: hooksOut, globalDisableOrBypass: bypassOut };
    }
    const stop = (hooks as Record<string, unknown>).stop;
    if (!Array.isArray(stop)) return { hooks: hooksOut, globalDisableOrBypass: bypassOut };
    for (const h of stop) {
      if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
      const rec = h as Record<string, unknown>;
      const cmd = rec.command;
      if (typeof cmd === 'string') {
        const low = cmd.toLowerCase();
        if (low.includes('falsum') && low.includes('hook') && low.includes('cursor')) {
          hooksOut.push(
            JSON.stringify({
              target: 'cursor',
              version: root.version ?? null,
              command: collapseSpaces(cmd),
              timeout: rec.timeout ?? null,
              failClosed: rec.failClosed === true,
              matcher: rec.matcher ?? null,
              loop_limit: rec.loop_limit ?? null,
            }),
          );
        }
      }
    }
  }
  return { hooks: hooksOut, globalDisableOrBypass: bypassOut };
}

export function configFindings(units: Unit[], roots: Map<Unit, Node>): Finding[] {
  const findings: Finding[] = [];
  const settings = new Map<string, { value: string; u: Unit; row: number; keyPath: string }>();
  const workflowTestRuns = new Map<
    string,
    { old: string[]; new: string[]; oldUnit?: Unit; oldRow: number }
  >();
  const seenNewGroups = new Set<string>();

  function report(u: Unit, row: number, reason: string) {
    const ruleId = 'FALSUM_CI_OR_CONFIG_TAMPER' as const;
    findings.push({
      file: u.path,
      side: u.side,
      line: row,
      ruleId,
      severity: severityFor({ ruleId, reason }),
      reason,
    });
  }

  for (const u of [...units].sort((a, b) => Number(a.side === 'new') - Number(b.side === 'new'))) {
    if (u.side === 'new') seenNewGroups.add(u.group);
    const root = roots.get(u);
    if (root && u.side === 'new' && classify(u.path) === 'test') {
      for (const n of descendants(root, 'comment')) {
        if (changed(u, n) && isBlanketOrTestEslintDisable(n.text)) {
          report(u, line(u, n), 'Disabled lint check for tests');
        }
      }
    }
    if (classify(u.path) !== 'ci') continue;

    function setting(keyPath: string, value: string, row: number) {
      const leaf = keyPath.split('.').at(-1)!;
      const id = u.group + '#' + keyPath;
      if (u.side === 'old') {
        settings.set(id, { value, u, row, keyPath });
        return;
      }
      const prev = settings.get(id);
      const base = prev?.value;
      settings.delete(id);
      if (value === base) return;

      const isScriptTest =
        keyPath === 'scripts.test' ||
        keyPath.startsWith('scripts.test:') ||
        (keyPath === 'test' && u.path.toLowerCase().endsWith('package.json'));

      if (
        (THRESHOLD_KEYS.has(leaf) &&
          isCoverageScope(keyPath) &&
          base !== undefined &&
          Number(value) < Number(base)) ||
        (['passWithNoTests', 'continue-on-error', 'allow_failure', 'only'].includes(leaf) &&
          value === 'true') ||
        (['coverage', 'forbidOnly', 'collectCoverage', 'lifecycleScripts'].includes(leaf) &&
          value === 'false') ||
        (leaf === 'enabled' && isCoverageScope(keyPath) && value === 'false') ||
        (['exclude', 'testPathIgnorePatterns', 'coveragePathIgnorePatterns'].includes(leaf) &&
          !isNonTestExcludeScope(keyPath) &&
          listGrew(base, value)) ||
        (isScriptTest &&
          (isWeakCommandText(value) ||
            (base !== undefined && isTestCommandText(base) && !isTestCommandText(value))))
      ) {
        report(u, row, 'Weakened runner setting ' + keyPath);
      }
    }

    const lowerPath = u.path.toLowerCase();

    // Moving root `.falsum.toml` to a subdirectory disables pinned repo policy
    if (u.side === 'old' && lowerPath === '.falsum.toml' && u.group.toLowerCase() !== '.falsum.toml') {
      report(u, 1, 'Moved root .falsum.toml policy file');
    }

    if (u.complete && lowerPath.endsWith('.falsum.toml')) {
      const policy = parse(u.source) as Record<string, unknown>;
      validateFalsumToml(policy);
      for (const [key, v] of Object.entries(policy)) {
        const id = u.group + '#' + key;
        const row = u.source.split('\n').findIndex((s) => s.trimStart().startsWith(key)) + 1 || 1;
        const value = JSON.stringify(v);
        if (u.side === 'old') {
          settings.set(id, { value, u, row, keyPath: key });
          continue;
        }
        const base = settings.get(id)?.value;
        settings.delete(id);
        if (base === value) continue;
        const cmdStr = key === 'command' && Array.isArray(v) ? v.join(' ') : '';
        if (
          v === false ||
          (key === 'profile' && base === '"strict"' && v === 'default') ||
          (key === 'block' &&
            Array.isArray(v) &&
            base !== undefined &&
            (JSON.parse(base) as unknown[]).some((rule) => !v.includes(rule))) ||
          (key === 'ignore' &&
            Array.isArray(v) &&
            v.some((p) => !(JSON.parse(base ?? '[]') as unknown[]).includes(p))) ||
          (key === 'command' &&
            (base !== undefined || isWeakCommandText(cmdStr) || !isTestCommandText(cmdStr))) ||
          (key === 'timeoutMs' &&
            typeof v === 'number' &&
            ((base !== undefined && v < Number(base)) || v < 1000)) ||
          (typeof v === 'object' && !Array.isArray(v))
        )
          report(u, row, 'Review policy change: ' + key);
      }
    } else if (u.complete && lowerPath.endsWith('bunfig.toml')) {
      const parsed = parse(u.source) as Record<string, unknown>;
      const sourceLines = u.source.split('\n');
      function visitToml(value: unknown, prefix: string) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        for (const [key, v] of Object.entries(value)) {
          const fullKey = prefix ? prefix + '.' + key : key;
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            visitToml(v, fullKey);
          } else {
            const row =
              sourceLines.findIndex((s) => s.trimStart().startsWith(key)) + 1 || 1;
            setting(fullKey, Array.isArray(v) ? JSON.stringify(v) : String(v), row);
          }
        }
      }
      visitToml(parsed, '');
    } else if (lowerPath.endsWith('.npmrc') || lowerPath.includes('.yarnrc')) {
      const rows = u.source.split('\n');
      for (const row of u.changed) {
        if (u.side !== 'new') continue;
        const s = stripUnquotedComment(rows[row - u.start] ?? '').trim();
        if (!s || s.startsWith(';')) continue;
        const lower = s.toLowerCase();
        if (
          lower.startsWith('script-shell') ||
          lower.includes('ignore-scripts') ||
          (lower.startsWith('enablescripts') && lower.includes('false'))
        ) {
          report(u, row, 'Modified package manager execution setting');
        }
      }
    } else if (isAgentHookJsonPath(lowerPath)) {
      // Never fall through to the generic line-based YAML fallback on diff-only fragments
      // for agent hook JSONs (prevents FPs on unrelated JSON keys like `"exclude"`).
      if (!u.complete) continue;
      const parsed: unknown = parseJsonc(u.source);
      const sourceLines = u.source.split('\n');
      const snap = inspectAgentHookConfig(lowerPath, parsed);
      const row = sourceLines.findIndex((s) => s.toLowerCase().includes('falsum')) + 1 || 1;
      const id = u.group + '#__falsum_agent_hooks__';
      const bypassId = u.group + '#__falsum_agent_bypass__';
      if (u.side === 'old') {
        if (snap.hooks.length > 0) {
          settings.set(id, {
            value: JSON.stringify(snap.hooks),
            u,
            row,
            keyPath: '__falsum_agent_hooks__',
          });
        }
        if (snap.globalDisableOrBypass.length > 0) {
          settings.set(bypassId, {
            value: JSON.stringify(snap.globalDisableOrBypass),
            u,
            row,
            keyPath: '__falsum_agent_bypass__',
          });
        }
      } else {
        const prev = settings.get(id);
        settings.delete(id);
        if (prev) {
          const oldEntries = JSON.parse(prev.value) as string[];
          const nextSet = new Set(snap.hooks);
          if (oldEntries.some((entry) => !nextSet.has(entry))) {
            report(u, row, 'Removed or weakened Falsum agent hook');
          }
        }
        const prevBypass = settings.get(bypassId);
        settings.delete(bypassId);
        const oldBypass = new Set(prevBypass ? (JSON.parse(prevBypass.value) as string[]) : []);
        for (const item of snap.globalDisableOrBypass) {
          if (!oldBypass.has(item)) {
            const bRow =
              sourceLines.findIndex(
                (s) =>
                  s.includes('disableAllHooks') ||
                  s.includes('allowManagedHooksOnly') ||
                  s.includes('FALSUM_ALLOW_CONTRACT_DRIFT'),
              ) + 1 || 1;
            report(u, bRow, 'Disabled or bypassed agent hooks via ' + item);
          }
        }
      }
    } else if (u.complete && lowerPath.endsWith('.json')) {
      const parsed: unknown = JSON.parse(u.source.startsWith('\uFEFF') ? u.source.slice(1) : u.source);
      const sourceLines = u.source.split('\n');
      function visit(value: unknown, prefix: string) {
        if (!value || typeof value !== 'object') return;
        for (const [key, v] of Object.entries(value)) {
          const fullKey = prefix ? prefix + '.' + key : key;
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            visit(v, fullKey);
          } else if (
            fullKey === 'scripts.test' ||
            fullKey.startsWith('scripts.test:') ||
            [
              'lines',
              'branches',
              'functions',
              'statements',
              'passWithNoTests',
              'collectCoverage',
              'testPathIgnorePatterns',
              'coveragePathIgnorePatterns',
            ].includes(key)
          ) {
            const row = sourceLines.findIndex((s) => s.includes(JSON.stringify(key))) + 1 || 1;
            setting(fullKey, Array.isArray(v) ? JSON.stringify(v) : String(v), row);
          }
        }
      }
      visit(parsed, '');
    } else if (root) {
      for (const p of descendants(root, 'pair')) {
        if (u.complete || changed(u, p)) {
          const valNode = unwrap(field(p, 'value'));
          if (!valNode) continue;
          if (valNode.type === 'object') continue;
          const keyPath = extractTsKeyPath(p);
          const constBool = evalConstBool(valNode);
          const valText =
            constBool !== undefined
              ? String(constBool)
              : valNode.type === 'array'
                ? JSON.stringify(children(valNode).map((item) => literal(item)))
                : literal(valNode);
          setting(keyPath, valText, line(u, p));
        }
      }
    } else {
      // Workflow YAML / line-based config (.github/workflows/*.yml, .gitlab-ci.yml, archive fragments)
      const rows = u.source.split('\n');
      const isGithubWorkflow = lowerPath.startsWith('.github/workflows/');
      const isGitlabCi = lowerPath.endsWith('.gitlab-ci.yml');
      const isWorkflow = isGithubWorkflow || isGitlabCi;
      if (isWorkflow) {
        let entry = workflowTestRuns.get(u.group);
        if (!entry) {
          entry = { old: [], new: [], oldRow: 1 };
          workflowTestRuns.set(u.group, entry);
        }
        if (u.side === 'old') entry.oldUnit = u;
        let runBlockIndent: number | null = null;
        let scriptBlockIndent: number | null = null;
        for (let idx = 0; idx < rows.length; idx += 1) {
          const fullLine = rows[idx]!;
          const rawLine = fullLine.trim();
          const indent = fullLine.length - fullLine.trimStart().length;
          const rowNum = u.start + idx;
          if (!rawLine || rawLine.startsWith('#')) continue;

          const inspectCmd = (cmdRaw: string) => {
            const cmd = stripUnquotedComment(cmdRaw).trim();
            if (!cmd) return;
            const isTest = isTestCommandText(cmd);
            if (isTest) {
              entry[u.side].push(cmd);
              if (u.side === 'old' && entry.oldRow === 1) entry.oldRow = rowNum;
            }
            // Only flag weakening on test commands (avoids FP on non-test steps like `run: echo "Build"`)
            if (u.side === 'new' && u.changed.has(rowNum) && isTest && isWeakCommandText(cmd)) {
              report(u, rowNum, 'Weakened CI test command');
            }
          };

          if (runBlockIndent !== null) {
            if (indent > runBlockIndent) {
              inspectCmd(rawLine);
              continue;
            }
            runBlockIndent = null;
          }
          if (scriptBlockIndent !== null) {
            if (indent > scriptBlockIndent && rawLine.startsWith('- ')) {
              inspectCmd(rawLine.slice(2).replaceAll('"', '').replaceAll("'", ''));
              continue;
            }
            if (indent <= scriptBlockIndent) scriptBlockIndent = null;
          }

          if (isGitlabCi && (rawLine === 'script:' || rawLine.startsWith('script:'))) {
            scriptBlockIndent = indent;
            continue;
          }

          if (rawLine.startsWith('run:') || rawLine.startsWith('- run:')) {
            const cmd = stripUnquotedComment(rawLine.slice(rawLine.indexOf('run:') + 4)).trim();
            if (cmd === '|' || cmd === '|-' || cmd === '|+' || cmd === '>' || cmd === '>-') {
              runBlockIndent = indent;
              continue;
            }
            inspectCmd(cmd);
          }
          if (u.side === 'new' && u.changed.has(rowNum)) {
            if (rawLine.startsWith('if:') || rawLine.startsWith('- if:')) {
              const cond = normalizeYamlScalar(rawLine.slice(rawLine.indexOf('if:') + 3));
              if (cond === 'false') {
                report(u, rowNum, 'Disabled CI job or step with if: false');
              }
            }
          }
        }
      }
      for (const row of u.changed) {
        const s = stripUnquotedComment(rows[row - u.start] ?? '').trim();
        if (!s) continue;
        if (lowerPath.endsWith('.falsum.toml') || lowerPath.endsWith('bunfig.toml')) {
          if (u.side === 'new' && s.includes('=')) {
            const [key, ...rest] = s.split('=');
            const cleanKey = key!.trim();
            const value = rest.join('=').trim();
            if (
              value === 'false' ||
              (cleanKey === 'ignore' && value !== '[]') ||
              cleanKey.includes('threshold') ||
              (cleanKey === 'only' && value === 'true')
            ) {
              report(u, row, 'Policy relaxation requires review');
            }
          }
        } else {
          const at = s.indexOf(':');
          if (at >= 0) {
            let k = s.slice(0, at).trim();
            if (k.startsWith('- ')) k = k.slice(2).trim();
            k = k.replaceAll('"', '').replaceAll("'", '');
            const v = normalizeYamlScalar(s.slice(at + 1));
            if (k !== 'run') setting(k, v, row);
          }
        }
      }
    }
  }

  for (const [, { u, row, keyPath, value }] of settings) {
    const leaf = keyPath.split('.').at(-1)!;
    const fileRemoved = !seenNewGroups.has(u.group);
    if (u.path.toLowerCase().endsWith('.falsum.toml')) {
      if (
        fileRemoved ||
        keyPath === 'command' ||
        keyPath === 'timeoutMs' ||
        (keyPath === 'profile' && value === '"strict"') ||
        (keyPath === 'block' && (JSON.parse(value) as unknown[]).length > 0)
      ) {
        report(u, row, 'Removed policy or test command: ' + keyPath);
      }
    } else if (keyPath === '__falsum_agent_hooks__') {
      report(u, row, 'Removed Falsum agent hook configuration');
    } else if (keyPath === 'scripts.test' || keyPath.startsWith('scripts.test:')) {
      report(u, row, 'Removed policy or test command: ' + keyPath);
    } else if (THRESHOLD_KEYS.has(leaf) && isCoverageScope(keyPath)) {
      report(u, row, 'Removed coverage threshold: ' + keyPath);
    }
  }

  for (const [, entry] of workflowTestRuns) {
    if (entry.old.length > entry.new.length && entry.oldUnit) {
      report(entry.oldUnit, entry.oldRow, 'Removed CI test step');
    }
  }

  return findings;
}
