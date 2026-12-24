import { posix } from 'node:path';
import { parse } from 'smol-toml';
import {
  ALL_RULES,
  analyze,
  classify,
  dependencies,
  failure,
  isSource,
  moduleKey,
  parseDiff,
  type FileDiff,
  type PolicyProfile,
  type Receipt,
  type RuleId,
} from '@falsum/core';
import {
  blobs,
  candidateCallers,
  git,
  grammars,
  helperStems,
  paths,
  replay,
} from '@falsum/replay';
import type { Revision } from './repository.ts';

export type { Revision };

function policy(text: string) {
  const data = parse(text);
  for (const key of Object.keys(data))
    if (!['ignore', 'replay', 'command', 'timeoutMs', 'profile', 'block'].includes(key))
      throw new Error('Unknown .falsum.toml option: ' + key);
  const {
    ignore = [],
    replay = true,
    command,
    timeoutMs = 120000,
    profile = 'default',
    block = [],
  } = data;
  function strings(value: unknown): value is string[] {
    return (
      Array.isArray(value) &&
      value.every((x) => typeof x === 'string' && x.length > 0 && !x.includes('\0'))
    );
  }
  if (
    !strings(ignore) ||
    typeof replay !== 'boolean' ||
    (command !== undefined && (!strings(command) || !command.length)) ||
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647 ||
    (profile !== 'default' && profile !== 'strict') ||
    !strings(block) ||
    !block.every((rule) => ALL_RULES.has(rule as RuleId))
  )
    throw new Error('Invalid .falsum.toml policy');
  return {
    ignore,
    replay,
    ...(command ? { command } : {}),
    timeoutMs,
    profile: profile as PolicyProfile,
    block: block as RuleId[],
  };
}

const PURE_DOC_FILENAMES = new Set([
  'license',
  'license.md',
  'license.txt',
  'license.rst',
  'notice',
  'notice.md',
  'notice.txt',
  'authors',
  'authors.md',
  'authors.txt',
  'codeowners',
]);

function isPureDocumentationPath(path: string): boolean {
  if (!path || isSource(path) || classify(path) === 'ci') return false;
  const segments = path.toLowerCase().split('/');
  const name = segments.at(-1) ?? '';
  if (
    segments.some((part) =>
      [
        'test',
        'tests',
        '__tests__',
        '__snapshots__',
        '__mocks__',
        'fixtures',
        '__fixtures__',
        'e2e',
      ].includes(part),
    )
  ) {
    return false;
  }
  return (
    name.endsWith('.md') ||
    name.endsWith('.markdown') ||
    name.endsWith('.rst') ||
    name.endsWith('.adoc') ||
    PURE_DOC_FILENAMES.has(name)
  );
}

function hasReplayRelevantChanges(allChanges: FileDiff[]): boolean {
  return allChanges.some(
    (f) => !isPureDocumentationPath(f.path) || !isPureDocumentationPath(f.oldPath),
  );
}

const ASSERTION_TOKENS = ['expect', 'assert', 'strictEqual', 'deepStrictEqual', 'deepEqual'] as const;
const TEST_FRAMEWORK_TOKENS = [
  'vitest',
  'jest',
  'mocha',
  'chai',
  'sinon',
  'ava',
  'tap',
  'uvu',
  'playwright',
  'cypress',
  'bun:test',
  '@vitest/',
  '@jest/',
  '@testing-library/',
  'node:assert',
  'assert/strict',
] as const;
const HELPER_SEGMENTS = new Set([
  'helper',
  'helpers',
  'test-helpers',
  'test-utils',
  'testhelpers',
  'testutils',
  'fixtures',
  '__fixtures__',
  'support',
  'test-support',
]);

function isHelperLikePath(path: string): boolean {
  if (classify(path) === 'test') return true;
  return moduleKey(path)
    .toLowerCase()
    .split('/')
    .some((seg) => HELPER_SEGMENTS.has(seg) || seg.endsWith('.helper') || seg.endsWith('.helpers'));
}

function isUntouchedAssertionHelper(path: string, blob: string): boolean {
  if (!ASSERTION_TOKENS.some((tok) => blob.includes(tok))) return false;
  return isHelperLikePath(path) || TEST_FRAMEWORK_TOKENS.some((tok) => blob.includes(tok));
}

export interface CheckOptions {
  noReplay?: boolean;
  hook?: boolean;
  strict?: boolean;
  allowContractDrift?: boolean;
}

export async function check(
  { cwd, ancestor, tip, dependencyRoot = cwd }: Revision,
  options: boolean | CheckOptions = false,
): Promise<Receipt> {
  const {
    noReplay = false,
    hook = false,
    strict = false,
    allowContractDrift = false,
  } = typeof options === 'boolean' ? { noReplay: options } : options;

  let pinned: ReturnType<typeof policy>;
  let allChanges: FileDiff[];
  let result: Receipt;
  try {
    const basePaths = paths(cwd, ancestor);
    const config = '.falsum.toml';
    pinned = policy(
      basePaths.includes(config) ? blobs(cwd, ancestor, [config]).get(config)! : '',
    );
    const patch = git(cwd, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '-M',
      '-C',
      ancestor,
      tip,
      '--',
    ]);
    const ignored = (path: string) =>
      path !== config && pinned.ignore.some((glob) => posix.matchesGlob(path, glob));
    allChanges = parseDiff(patch);
    const changes = allChanges.filter((f) => !ignored(f.path) || !ignored(f.oldPath));
    const sources = { old: new Map<string, string>(), new: new Map<string, string>() };
    const sides = ['old', 'new'] as const;
    for (const side of sides) {
      const old = side === 'old';
      const names = changes
        .filter((f) => f.status !== (old ? 'added' : 'removed'))
        .map((f) => (old ? f.oldPath : f.path))
        .filter((p) => isSource(p) || classify(p) === 'ci');
      sources[side] = blobs(cwd, old ? ancestor : tip, names);
    }
    const languages = await grammars();
    const imports = dependencies(languages, changes, sources);
    // Only an edit to an exported assertion helper needs a reverse lookup.
    // Prefilter with Git fixed-string grep so unrelated untouched tests are not parsed.
    if (imports.checkCallers) {
      const touched = new Set(changes.flatMap((f) => [f.path, f.oldPath]));
      const unchanged = basePaths.filter(
        (p) => classify(p) === 'test' && !ignored(p) && !touched.has(p),
      );
      const callers = candidateCallers(
        cwd,
        ancestor,
        unchanged,
        helperStems(imports.changedAssertionModules),
      );
      for (const [path, blob] of blobs(cwd, ancestor, callers)) {
        sources.old.set(path, blob);
        sources.new.set(path, blob);
      }
    }
    const hasAddedTest = changes.some(
      (f) =>
        (f.status === 'added' || (f.status === 'renamed' && classify(f.oldPath) !== 'test')) &&
        classify(f.path) === 'test',
    );
    const tipPaths = imports.new.size ? paths(cwd, tip) : [];
    for (const side of sides) {
      if (!imports[side].size) continue;
      const old = side === 'old';
      const rev = old ? ancestor : tip;
      const revPaths = old ? basePaths : tipPaths;
      const candidates = revPaths.filter(
        (path) =>
          isSource(path) &&
          !ignored(path) &&
          !sources[side].has(path) &&
          imports[side].has(moduleKey(path)),
      );
      const loadedTestHarnesses: [string, string][] = [];
      for (const [path, blob] of blobs(cwd, rev, candidates)) {
        if (isUntouchedAssertionHelper(path, blob)) {
          sources[side].set(path, blob);
        } else if (!old && hasAddedTest && classify(path) === 'test') {
          sources[side].set(path, blob);
          loadedTestHarnesses.push([path, blob]);
        }
      }
      // Bounded depth-3 transitive resolution for untouched local test harnesses (`../test-utils.ts`)
      // on newly added tests so `FALSUM_ZERO_SUT_IMPORT` sees transitively imported SUTs without
      // dragging untouched production entrypoints into Layer 1 AST parsing.
      if (!old && hasAddedTest && loadedTestHarnesses.length) {
        let frontier = loadedTestHarnesses;
        for (let depth = 0; depth < 2 && frontier.length; depth += 1) {
          const hopDeps = dependencies(languages, [], {
            old: new Map(),
            new: new Map(frontier),
          });
          const nextCandidates = revPaths.filter(
            (path) =>
              isSource(path) &&
              classify(path) === 'test' &&
              !ignored(path) &&
              !sources.new.has(path) &&
              hopDeps.new.has(moduleKey(path)),
          );
          if (!nextCandidates.length) break;
          frontier = [];
          for (const [path, blob] of blobs(cwd, rev, nextCandidates)) {
            sources.new.set(path, blob);
            frontier.push([path, blob]);
          }
        }
      }
    }
    const effectiveProfile: PolicyProfile = strict || pinned.profile === 'strict' ? 'strict' : 'default';
    result = analyze(languages, changes, sources, {
      profile: effectiveProfile,
      block: pinned.block,
    });
  } catch (err) {
    return failure(err);
  }
  if (result.verdict !== 'PASS' || noReplay || !pinned.replay) return result;
  if ((hook || allChanges.length > 0) && !hasReplayRelevantChanges(allChanges)) {
    result.replay = { verdict: 'SKIPPED', reason: 'No code or config changes to replay' };
    return result;
  }
  const outcome = await replay({
    cwd,
    dependencyRoot,
    base: ancestor,
    head: tip,
    ...(pinned.command ? { command: pinned.command } : {}),
    timeoutMs: pinned.timeoutMs,
    ignore: pinned.ignore,
  });
  result.replay = outcome;
  if (outcome.verdict === 'INFRA_ERROR') {
    result.verdict = 'INFRA_ERROR';
    result.errors.push(outcome.reason);
  } else if (outcome.verdict === 'CONTRACT_DRIFT' && !allowContractDrift) {
    result.verdict = 'BLOCK';
  }
  return result;
}
