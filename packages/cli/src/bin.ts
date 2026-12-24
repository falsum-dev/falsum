#!/usr/bin/env node
import './node-check.ts';
import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { failure, type Receipt } from '@falsum/core';
import { check } from './check.ts';
import { withRevisions } from './repository.ts';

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
  'Usage: falsum check [--base <ref>] [--json] [--no-replay] [--strict]\n' +
  '       falsum hook <claude-code|cursor> [--base <ref>] [--strict]\n' +
  '       falsum --version | --help';

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
  console.log(VERSION);
  process.exit(0);
}
if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(USAGE);
  process.exit(0);
}
const hook = args[0] === 'hook';
const cursor = hook && args[1] === 'cursor';
const json = !hook && args.includes('--json');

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

function compactError(message: string): string {
  return message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ');
}

function describe(result: Receipt): string {
  const lines = result.findings.map(
    (f) =>
      (f.severity === 'warn' ? '[warn] ' : '') +
      f.file + ':' + f.line + ' ' + f.ruleId + ' ' + f.reason + (f.side === 'old' ? ' [base]' : ''),
  );
  if (result.replay?.verdict === 'CONTRACT_DRIFT')
    lines.push('CONTRACT_DRIFT ' + result.replay.reason);
  for (const error of result.errors) lines.push('INFRA_ERROR ' + compactError(error));
  return lines.join('\n');
}

async function execute(payload: HookPayload): Promise<Receipt> {
  const [command, ...options] = args;
  if (hook) {
    const target = options.shift();
    if (!cursor && target !== 'claude-code')
      throw new Error('Expected hook claude-code or hook cursor');
  } else if (command !== 'check')
    throw new Error('Usage: falsum check [--base <ref>] [--json] [--no-replay] [--strict]');
  let base = 'main',
    noReplay = false,
    strict = false;
  while (options.length) {
    const option = options.shift();
    if (option === '--base') {
      const value = options.shift();
      if (!value || value.startsWith('-')) throw new Error('Expected a Git ref after --base');
      base = value;
    } else if (option === '--strict') strict = true;
    else if (!hook && option === '--no-replay') noReplay = true;
    else if (hook || option !== '--json') throw new Error('Unknown option: ' + option);
  }

  const startCwd = resolveStartCwd(payload);
  return withRevisions(base, hook, startCwd, async (snapshots) => {
    let last: Receipt = {
      schemaVersion: 'falsum.receipt.v1',
      verdict: 'PASS',
      findings: [],
      errors: [],
    };
    let firstInfra: Receipt | undefined;
    for (const revision of snapshots) {
      last = await check(revision, { noReplay, hook, strict });
      if (last.verdict === 'BLOCK') return last;
      if (last.verdict === 'INFRA_ERROR' && !firstInfra) firstInfra = last;
    }
    return firstInfra ?? last;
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
  if (json) console.log(JSON.stringify(result));
  else if (status || (!hook && result.findings.length > 0)) console.error(describe(result));
  // Claude Code Stop hook loop-breaker: stop infinite retries on unfixable INFRA_ERROR
  // while ALWAYS blocking real cheats and CONTRACT_DRIFT even when stop_hook_active is true.
  const stopInfraLoop = hook && result.verdict === 'INFRA_ERROR' && payload.stop_hook_active === true;
  process.exitCode = stopInfraLoop ? 0 : hook && status ? 2 : status;
}
