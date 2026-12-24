import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { failure, type Receipt } from '@falsum/core';
import { check } from './check.ts';
import { compactSingleLine, formatGitHubAnnotations, writeGitHubStepSummary } from './github.ts';
import { runInit } from './init.ts';
import { withRevisions } from './repository.ts';

type OutputFormat = 'text' | 'json' | 'github';

interface HookPayload {
  cwd?: string;
  stop_hook_active?: boolean;
  workspace_roots?: string[];
  status?: string;
}

const VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
const USAGE =
  'Usage: falsum check [--base <ref>] [--dirty] [--format <text|json|github>] [--json] [--no-replay] [--strict]\n' +
  '       falsum hook <claude-code|cursor> [--base <ref>] [--strict]\n' +
  '       falsum init [--claude] [--cursor] [--github] [--all] [--base <ref>] [--dry-run] [--force]\n' +
  '       falsum --version | --help';

const INIT_USAGE =
  'Usage: falsum init [--claude] [--cursor] [--github] [--all] [--base <ref>] [--dry-run] [--force]\n' +
  '\n' +
  'Targets:\n' +
  '  --claude   Merge Claude Code Stop hook into .claude/settings.json\n' +
  '  --cursor   Merge Cursor stop hook into .cursor/hooks.json\n' +
  '  --github   Create .github/workflows/falsum.yml (detects npm/pnpm/yarn/bun)\n' +
  '  --all      Configure all three targets\n' +
  '  --dry-run  Preview generated changes without writing files';

const args = process.argv.slice(2);
if (
  args.length === 0 ||
  (args.length === 1 && (args[0] === '--help' || args[0] === '-h' || args[0] === 'help'))
) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
  console.log(VERSION);
  process.exit(0);
}

if (args[0] === 'init') {
  const initArgs = args.slice(1);
  if (initArgs.includes('--help') || initArgs.includes('-h')) {
    console.log(INIT_USAGE);
    process.exit(0);
  }
  let claude = false;
  let cursorTarget = false;
  let github = false;
  let dryRun = false;
  let force = false;
  let initBase: string | undefined;
  try {
    while (initArgs.length) {
      const opt = initArgs.shift()!;
      if (opt === '--claude') claude = true;
      else if (opt === '--cursor') cursorTarget = true;
      else if (opt === '--github') github = true;
      else if (opt === '--all') {
        claude = true;
        cursorTarget = true;
        github = true;
      } else if (opt === '--dry-run') dryRun = true;
      else if (opt === '--force') force = true;
      else if (opt === '--base' || opt.startsWith('--base=')) {
        const value = opt === '--base' ? initArgs.shift() : opt.slice('--base='.length);
        if (!value || value.startsWith('-')) throw new Error('Expected a Git ref after --base');
        initBase = value;
      } else throw new Error('Unknown init option: ' + opt);
    }
    if (!claude && !cursorTarget && !github) {
      console.log(INIT_USAGE);
      process.exit(0);
    }
    const changes = runInit({
      cwd: process.cwd(),
      version: VERSION,
      claude,
      cursor: cursorTarget,
      github,
      ...(initBase ? { base: initBase } : {}),
      dryRun,
      force,
    });
    for (const c of changes) {
      console.log(`${c.status.padEnd(9)} ${c.file} — ${c.detail}`);
      if (c.preview) console.log(c.preview.trimEnd() + '\n');
    }
    process.exit(0);
  } catch (error) {
    console.error(
      'INFRA_ERROR ' + compactSingleLine(error instanceof Error ? error.message : String(error)),
    );
    process.exit(2);
  }
}

const hook = args[0] === 'hook';
const cursor = hook && args[1] === 'cursor';

function detectFallbackFormat(argv: string[]): OutputFormat {
  if (hook) return 'text';
  if (argv.includes('--json')) return 'json';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--format') {
      const next = argv[i + 1];
      if (next === 'json' || next === 'github' || next === 'text') return next;
    } else if (a.startsWith('--format=')) {
      const val = a.slice('--format='.length);
      if (val === 'json' || val === 'github' || val === 'text') return val;
    }
  }
  return 'text';
}

let outputFormat: OutputFormat = detectFallbackFormat(args);
let dirtyNotice = false;

async function readHookPayload(): Promise<HookPayload> {
  if (!hook || process.stdin.isTTY) return {};
  const raw = (await text(process.stdin)).trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Invalid hook stdin JSON payload');
  return parsed as HookPayload;
}

function resolveStartCwd(payload: HookPayload): string {
  if (cursor && Array.isArray(payload.workspace_roots)) {
    const first = payload.workspace_roots.find((p) => typeof p === 'string' && p.trim().length > 0);
    if (first) return first;
  }
  if (!cursor && typeof payload.cwd === 'string' && payload.cwd.trim().length > 0) {
    return payload.cwd;
  }
  return process.cwd();
}

function describe(result: Receipt): string {
  const lines = result.findings.map(
    (f) =>
      (f.severity === 'warn' ? '[warn] ' : '') +
      compactSingleLine(f.file) +
      ':' +
      f.line +
      ' ' +
      f.ruleId +
      ' ' +
      compactSingleLine(f.reason) +
      (f.side === 'old' ? ' [base]' : ''),
  );
  if (result.replay?.verdict === 'CONTRACT_DRIFT') {
    if (result.verdict === 'PASS') {
      lines.push(
        '[override] CONTRACT_DRIFT allowed via FALSUM_ALLOW_CONTRACT_DRIFT=1: ' +
          compactSingleLine(result.replay.reason),
      );
    } else {
      lines.push('CONTRACT_DRIFT ' + compactSingleLine(result.replay.reason));
    }
  }
  for (const error of result.errors) lines.push('INFRA_ERROR ' + compactSingleLine(error));
  if (result.replay?.hint) lines.push('hint: ' + compactSingleLine(result.replay.hint));
  return lines.join('\n');
}

function mergePassingReceipts(first: Receipt, next: Receipt): Receipt {
  const seen = new Set(first.findings.map((f) => `${f.file}:${f.side}:${f.line}:${f.ruleId}:${f.reason}`));
  const mergedFindings = [...first.findings];
  for (const f of next.findings) {
    const key = `${f.file}:${f.side}:${f.line}:${f.ruleId}:${f.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      mergedFindings.push(f);
    }
  }
  const replay =
    first.replay?.verdict === 'CONTRACT_DRIFT'
      ? first.replay
      : next.replay?.verdict === 'CONTRACT_DRIFT'
        ? next.replay
        : first.replay?.verdict === 'PASS'
          ? first.replay
          : next.replay?.verdict === 'PASS'
            ? next.replay
            : first.replay ?? next.replay;
  return {
    schemaVersion: 'falsum.receipt.v1',
    verdict: 'PASS',
    findings: mergedFindings,
    errors: [],
    ...(replay ? { replay } : {}),
  };
}

async function execute(payload: HookPayload): Promise<Receipt> {
  const [command, ...options] = args;
  if (hook) {
    const target = options.shift();
    if (!cursor && target !== 'claude-code')
      throw new Error('Expected hook claude-code or hook cursor');
  } else if (command !== 'check') throw new Error(USAGE);
  let base: string | undefined;
  let noReplay = false;
  let strict = false;
  let dirty = false;
  let sawJsonFlag = false;
  let explicitFormat: OutputFormat | undefined;

  while (options.length) {
    const option = options.shift()!;
    if (option === '--base' || option.startsWith('--base=')) {
      const value = option === '--base' ? options.shift() : option.slice('--base='.length);
      if (!value || value.startsWith('-')) throw new Error('Expected a Git ref after --base');
      base = value;
    } else if (option === '--strict') strict = true;
    else if (!hook && option === '--dirty') dirty = true;
    else if (!hook && option === '--no-replay') noReplay = true;
    else if (!hook && option === '--json') sawJsonFlag = true;
    else if (!hook && (option === '--format' || option.startsWith('--format='))) {
      const value = option === '--format' ? options.shift() : option.slice('--format='.length);
      if (value !== 'text' && value !== 'json' && value !== 'github') {
        throw new Error(
          'Expected text, json, or github after --format' + (value ? ` (got "${value}")` : ''),
        );
      }
      explicitFormat = value;
    } else throw new Error('Unknown option: ' + option);
  }

  if (sawJsonFlag && explicitFormat && explicitFormat !== 'json') {
    throw new Error(`Cannot combine --json with --format ${explicitFormat}`);
  }
  outputFormat = sawJsonFlag ? 'json' : (explicitFormat ?? 'text');

  const allowContractDrift = process.env.FALSUM_ALLOW_CONTRACT_DRIFT === '1';
  const startCwd = resolveStartCwd(payload);
  return withRevisions(base, hook || dirty, startCwd, async (snapshots, meta) => {
    if (!hook && !dirty && meta.dirtyTree) dirtyNotice = true;
    let combinedPass: Receipt | undefined;
    let firstInfra: Receipt | undefined;
    for (const revision of snapshots) {
      const current = await check(revision, { noReplay, hook, strict, allowContractDrift });
      if (current.verdict === 'BLOCK') return current;
      if (current.verdict === 'INFRA_ERROR') {
        if (!firstInfra) firstInfra = current;
      } else {
        combinedPass = combinedPass ? mergePassingReceipts(combinedPass, current) : current;
      }
    }
    return (
      firstInfra ??
      combinedPass ?? {
        schemaVersion: 'falsum.receipt.v1',
        verdict: 'PASS',
        findings: [],
        errors: [],
      }
    );
  });
}

let payload: HookPayload = {};
let result: Receipt;
try {
  payload = await readHookPayload();
  if (cursor && (payload.status === 'aborted' || payload.status === 'error')) {
    console.log('{}');
    process.exit(0);
  }
  result = await execute(payload);
} catch (error) {
  result = failure(error);
}

const status = result.verdict === 'PASS' ? 0 : result.verdict === 'BLOCK' ? 1 : 2;
if (cursor) {
  console.log(JSON.stringify(status ? { followup_message: describe(result) } : {}));
} else {
  if (outputFormat === 'json') {
    console.log(JSON.stringify(result));
  } else if (outputFormat === 'github') {
    const out = formatGitHubAnnotations(result);
    if (out) console.log(out);
    writeGitHubStepSummary(result, VERSION);
  } else {
    const overrideUsed = result.verdict === 'PASS' && result.replay?.verdict === 'CONTRACT_DRIFT';
    if (status || overrideUsed || (!hook && result.findings.length > 0)) {
      console.error(describe(result));
    }
    if (!hook && dirtyNotice) {
      console.error(
        'Note: uncommitted working-tree changes were not checked; pass --dirty to include them.',
      );
    }
    if (!hook && status === 0 && process.stdout.isTTY) {
      const warns = result.findings.length;
      const replayLabel = result.replay ? `Replay: ${result.replay.verdict}` : 'Replay: off';
      console.log(
        `Falsum PASS — 0 blocking findings${warns ? `, ${warns} advisory warning(s)` : ''} (${replayLabel})`,
      );
    }
  }
  // Claude Code Stop hook loop-breaker: stop infinite retries on unfixable INFRA_ERROR
  // while ALWAYS blocking real cheats and CONTRACT_DRIFT even when stop_hook_active is true.
  const stopInfraLoop =
    hook && result.verdict === 'INFRA_ERROR' && payload.stop_hook_active === true;
  process.exitCode = stopInfraLoop ? 0 : hook && status ? 2 : status;
}
