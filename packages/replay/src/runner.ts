import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { ReplayFailure } from '@falsum/core';
import { cleanGitEnv } from './git.ts';

export interface Result {
  verdict: 'PASS' | 'CONTRACT_DRIFT' | 'INFRA_ERROR' | 'SKIPPED';
  reason: string;
  command?: string[];
  hint?: string;
  failure?: ReplayFailure;
}

export function infra(reason: unknown, extra?: { command?: string[]; hint?: string }): Result {
  return {
    verdict: 'INFRA_ERROR',
    reason: reason instanceof Error ? reason.message : String(reason),
    ...(extra?.command ? { command: extra.command } : {}),
    ...(extra?.hint ? { hint: extra.hint } : {}),
  };
}

const win = process.platform === 'win32';

function terminate(pid: number) {
  try {
    if (win)
      execFileSync(
        join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true, timeout: 2000 },
      );
    else process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
}

function isRegularFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

// Resolve the target of npm, pnpm and Corepack shims. No command interpreter
// ever receives user-supplied argv. Unknown batch programs fail closed.
function shimTarget(path: string): string {
  const content = readFileSync(path, 'utf8');
  const vars = new Map<string, string>();
  for (const [, varName, rawVal] of content.matchAll(
    /^\s*SET\s+"?([A-Za-z0-9_]+)=(?:%~dp0|%dp0%)([^"\r\n]+)"?/gim,
  )) {
    const candidate = resolve(dirname(path), rawVal!.replace(/^[\\/]+/, ''));
    vars.set(varName!.toUpperCase(), candidate);
  }
  for (const [, tail] of content.matchAll(/"(?:%~dp0|%dp0%)([^"%\r\n]+)"\s+%\*/gi)) {
    const script = resolve(dirname(path), tail!.replace(/^[\\/]+/, ''));
    if (isRegularFile(script) && !/\.(?:exe|cmd|bat|ps1)$/i.test(script)) return script;
  }
  for (const [, varRef] of content.matchAll(/"%([A-Za-z0-9_]+)%"\s+%\*/gi)) {
    const script = vars.get(varRef!.toUpperCase());
    if (script && isRegularFile(script) && !/\.(?:exe|cmd|bat|ps1)$/i.test(script)) return script;
  }
  throw new Error('Cannot resolve JS entry point from ' + path);
}

function resolveCommand(cwd: string, exe: string, args: string[]) {
  const name = basename(exe).replace(/\.(?:cmd|exe)$/i, '');
  const lowerName = name.toLowerCase();
  const bare =
    name === exe ||
    exe.toLowerCase() === lowerName + '.cmd' ||
    exe.toLowerCase() === lowerName + '.exe';
  const js = (script: string) => ({ file: process.execPath, args: [script, ...args] });
  if (bare && (lowerName === 'npm' || lowerName === 'npx')) {
    const bundled = join(
      dirname(process.execPath),
      win ? 'node_modules' : '../lib/node_modules',
      'npm/bin/' + lowerName + '-cli.js',
    );
    if (isRegularFile(bundled)) return js(bundled);
  }
  if (!bare) {
    const path = resolve(cwd, exe);
    if (win && /\.cmd$/i.test(path)) return js(shimTarget(path));
    if (win && isRegularFile(path + '.cmd')) return js(shimTarget(path + '.cmd'));
    return { file: path, args };
  }
  const directories = [
    join(cwd, 'node_modules', '.bin'),
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .map((d) => (win ? d.replace(/^"+|"+$/g, '') : d))
      .filter(Boolean),
  ];
  for (const dir of directories) {
    const path = resolve(cwd, dir, name);
    if (!win && isRegularFile(path)) return { file: path, args };
    if (win && isRegularFile(path + '.exe')) return { file: path + '.exe', args };
    if (win && isRegularFile(path + '.cmd')) return js(shimTarget(path + '.cmd'));
  }
  return { file: exe, args };
}

// Strip monorepo task-runner line prefixes (`@scope/pkg:test: ` from turbo,
// `packages/core test: ` from pnpm -r) while preserving post-prefix indentation
// so TAP/Node spec indentation checks keep working and `<file>:<line>:<col>:`
// or ISO timestamps are never mangled.
function stripMonorepoTaskPrefix(rawNoAnsi: string): string {
  // Monorepo task prefixes (`@scope/pkg:test: `, `packages/core test: `) always begin at column 0;
  // never trim leading indentation first so indented TAP YAML / Node spec lines stay untouched.
  const turbo = rawNoAnsi.match(
    /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+:[A-Za-z][A-Za-z0-9._-]*(?::[A-Za-z][A-Za-z0-9._-]*)?:\s(.*)$/,
  );
  if (turbo) {
    const head = rawNoAnsi.slice(0, rawNoAnsi.indexOf(':'));
    if (
      !/^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|FAIL|PASS|Tests?|Test|http|https|file|node)$/i.test(
        head,
      )
    ) {
      return turbo[1]!;
    }
  }
  const pnpmR = rawNoAnsi.match(
    /^(?:(?:packages|apps|libs|modules|workspaces)\/[A-Za-z0-9._/-]+|\.)\s+[A-Za-z][A-Za-z0-9._:-]*:\s(.*)$/,
  );
  if (pnpmR) return pnpmR[1]!;
  return rawNoAnsi;
}

function cleanText(raw: string, maxLen: number): string {
  const collapsed = raw
    .replaceAll(/[\x00-\x1f\x7f]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
  return collapsed.length > maxLen ? collapsed.slice(0, maxLen - 1) + '…' : collapsed;
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replaceAll("''", "'");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1);
  }
  return s;
}

function relativizePath(rawPath: string, worktreeCwd: string): string | undefined {
  let clean = unquoteYaml(rawPath).trim();
  if (!clean || /[\x00-\x1f\x7f]/.test(clean)) return undefined;
  if (clean.startsWith('file://')) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      return undefined;
    }
  }
  if (
    clean.startsWith('node:') ||
    clean.startsWith('internal/') ||
    clean === '[eval]' ||
    clean.includes('node_modules/') ||
    clean.includes('node_modules\\')
  ) {
    return undefined;
  }
  const isAbs = isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean);
  if (isAbs) {
    let normPath = clean.replaceAll(/\\+/g, '/').replaceAll(/\/+/g, '/');
    let normCwd = worktreeCwd.replaceAll(/\\+/g, '/').replaceAll(/\/+/g, '/').replace(/\/+$/, '');
    if (win) {
      if (!normPath.toLowerCase().startsWith(normCwd.toLowerCase() + '/')) return undefined;
      normPath = normPath.slice(normCwd.length + 1);
    } else {
      const rel = relative(normCwd, normPath).replaceAll(/\\+/g, '/').replaceAll(/\/+/g, '/');
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
      normPath = rel;
    }
    if (
      !normPath ||
      normPath.startsWith('..') ||
      normPath.startsWith('node_modules/') ||
      normPath.includes('falsum-replay-')
    )
      return undefined;
    return normPath;
  }
  const rel = clean.replaceAll(/\\+/g, '/').replaceAll(/\/+/g, '/').replace(/^\.\//, '');
  if (
    !rel ||
    rel.startsWith('..') ||
    rel.startsWith('node_modules/') ||
    rel.includes('falsum-replay-')
  )
    return undefined;
  return rel;
}

function extractLocation(
  raw: string,
  worktreeCwd: string,
): { file: string; line?: number } | undefined {
  const candidates: Array<[string, string]> = [];
  // 1. Parenthesized stack frame: `at fn (C:\Users\John Doe\...\a.test.js:4:1)` or `(file:///.../a.test.js:4:1)`
  const paren = raw.match(/\(([^()\r\n]+?):(\d+)(?::\d+)?\)/);
  if (paren) candidates.push([paren[1]!, paren[2]!]);
  // 2. Explicit file URL or Windows drive path (may contain spaces)
  const abs = raw.match(/((?:file:\/\/\/|[A-Za-z]:[\\/])[^()\r\n'"]+?):(\d+)(?::\d+)?(?:['"\s)]|$)/);
  if (abs) candidates.push([abs[1]!, abs[2]!]);
  // 3. POSIX absolute path (may contain spaces if full line/location)
  const posixAbs = raw.match(/(?:^|[\s'(])(\/[^()\r\n'"]+?):(\d+)(?::\d+)?(?:['"\s)]|$)/);
  if (posixAbs) candidates.push([posixAbs[1]!, posixAbs[2]!]);
  // 4. Relative path token without spaces (only when raw does not look like an unstripped absolute temp path)
  if (!raw.includes('falsum-replay-')) {
    const rel = raw.match(/(?:^|[\s'(])([^()\s'":]+):(\d+)(?::\d+)?(?:['"\s)]|$)/);
    if (rel) candidates.push([rel[1]!, rel[2]!]);
  }
  for (const [pathPart, lineStr] of candidates) {
    const file = relativizePath(pathPart, worktreeCwd);
    if (!file) continue;
    const line = Number(lineStr);
    return Number.isSafeInteger(line) && line >= 1 ? { file, line } : { file };
  }
  return undefined;
}

function buildFailure(raw: {
  test?: string;
  file?: string;
  line?: number;
  expected?: string;
  actual?: string;
  message?: string;
}): ReplayFailure | undefined {
  const out: ReplayFailure = {};
  if (raw.test) out.test = cleanText(raw.test, 160);
  if (raw.file) out.file = raw.file;
  if (raw.line !== undefined && Number.isSafeInteger(raw.line) && raw.line >= 1) out.line = raw.line;
  if (raw.expected !== undefined && raw.expected.trim()) out.expected = cleanText(raw.expected, 80);
  if (raw.actual !== undefined && raw.actual.trim()) out.actual = cleanText(raw.actual, 80);
  if (raw.message) out.message = cleanText(raw.message, 200);
  return Object.keys(out).length ? out : undefined;
}

function formatFailureReason(detail: ReplayFailure | undefined, fallback: string): string {
  if (!detail) return 'Base test failed: ' + fallback;
  const parts: string[] = [];
  if (detail.file) {
    parts.push(detail.line ? `${detail.file}:${detail.line}` : detail.file);
  }
  if (detail.test) parts.push(`"${detail.test}"`);
  if (detail.expected !== undefined && detail.actual !== undefined) {
    parts.push(`(expected ${detail.expected}, actual ${detail.actual})`);
  } else if (detail.message) {
    parts.push(parts.length ? '— ' + detail.message : detail.message);
  }
  if (!parts.length) return 'Base test failed: ' + fallback;
  return 'Base test failed: ' + parts.join(' ');
}

interface TapBlockState {
  test?: string;
  locFile?: string;
  locLine?: number;
  stackFile?: string;
  stackLine?: number;
  expected?: string;
  actual?: string;
  message?: string;
  errorName?: string;
  isLeaf: boolean;
  isSubtestWrapper: boolean;
  hasTestCodeFailure: boolean;
  hasExitCode: boolean;
  hasStack: boolean;
  hasHardFault: boolean;
  hasModuleErrorCode: boolean;
}

// Extract evidence incrementally. Only the diagnostic tail is bounded, so a
// verbose passing test cannot evict the first assertion failure.
class Report {
  passed = false;
  failed = false;
  explicitSummaryFailed = false;
  explicitZeroFail = false;
  empty = false;
  fault = false;
  moduleResolutionFault = false;
  hasAssertionFailure = false;
  hasUserCodeTestFailure = false;
  failure = '';
  detail: ReplayFailure | undefined = undefined;
  private readonly worktreeCwd: string;
  private sawTap = false;
  private sawSpecFailSummary = false;
  private awaitingTapYaml = false;
  private pendingTapIndent = 0;
  private inTapYaml = false;
  private tapYamlIndent = 0;
  private tapBlockKey = '';
  private pendingTapTest = '';
  private tapBlock: TapBlockState | undefined;
  private inSpecFailureSummary = false;
  private specHasEntryHeader = false;
  private specLocked = false;
  private specSeenStack = false;
  private specInErrorProps = false;
  private specBlock: {
    test?: string;
    locFile?: string;
    locLine?: number;
    stackFile?: string;
    stackLine?: number;
    expected?: string;
    actual?: string;
    message?: string;
  } = {};
  private currentJestFile = '';
  private inJestFailure = false;
  private jestLocked = false;
  private inVitestFailure = false;
  private vitestLocked = false;
  private inVitestDiff = false;
  private inBunFailure = false;
  private bunLocked = false;

  constructor(cwd: string) {
    try {
      this.worktreeCwd = realpathSync(cwd);
    } catch {
      this.worktreeCwd = resolve(cwd);
    }
  }

  private commitTapBlock() {
    const b = this.tapBlock;
    this.tapBlock = undefined;
    if (!b || b.isSubtestWrapper) return;
    if (b.hasHardFault) {
      this.fault = true;
      return;
    }
    if (b.hasModuleErrorCode && !b.stackFile) {
      this.moduleResolutionFault = true;
      return;
    }
    if (!b.isLeaf && !b.hasExitCode && b.hasTestCodeFailure && b.hasStack && (b.message || b.errorName)) {
      b.isLeaf = true;
      const fallbackMsg =
        b.message && b.errorName && !b.message.startsWith(b.errorName)
          ? `${b.errorName}: ${b.message}`
          : b.message ?? b.errorName ?? '';
      if (fallbackMsg) this.failure ||= fallbackMsg.slice(0, 240);
    }
    if (b.isLeaf && b.stackFile) {
      this.hasUserCodeTestFailure = true;
    }
    if (this.detail) return;
    if (!b.isLeaf && b.expected === undefined && b.actual === undefined && !b.message) return;
    const file = b.stackFile ?? b.locFile;
    const line = b.stackFile ? b.stackLine : b.locLine;
    const msg =
      b.message && b.errorName && !b.message.startsWith(b.errorName)
        ? `${b.errorName}: ${b.message}`
        : b.message ?? b.errorName;
    const built = buildFailure({
      ...(b.test ? { test: b.test } : {}),
      ...(file ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(b.expected !== undefined ? { expected: b.expected } : {}),
      ...(b.actual !== undefined ? { actual: b.actual } : {}),
      ...(msg ? { message: msg } : {}),
    });
    if (built) this.detail = built;
  }

  finalize() {
    this.commitTapBlock();
    if (!this.detail && (this.specBlock.test || this.specBlock.message || this.specBlock.expected)) {
      const file = this.specBlock.stackFile ?? this.specBlock.locFile;
      const line = this.specBlock.stackFile ? this.specBlock.stackLine : this.specBlock.locLine;
      const built = buildFailure({
        ...(this.specBlock.test ? { test: this.specBlock.test } : {}),
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(this.specBlock.expected !== undefined ? { expected: this.specBlock.expected } : {}),
        ...(this.specBlock.actual !== undefined ? { actual: this.specBlock.actual } : {}),
        ...(this.specBlock.message ? { message: this.specBlock.message } : {}),
      });
      if (built) this.detail = built;
    }
  }

  tailLines: string[] = [];

  get tail(): string {
    const nonNoise = this.tailLines.filter((l) => !/^npm warn\b/i.test(l));
    const source = nonNoise.length ? nonNoise : this.tailLines;
    const chosen: string[] = [];
    let len = 0;
    for (let i = source.length - 1; i >= 0; i -= 1) {
      const rawLine = source[i]!;
      const clipped = rawLine.length > 300 ? rawLine.slice(0, 299) + '…' : rawLine;
      const add = chosen.length ? clipped.length + 1 : clipped.length;
      if (chosen.length && len + add > 900) break;
      chosen.push(clipped);
      len += add;
      if (chosen.length >= 20) break;
    }
    return chosen.reverse().join('\n');
  }

  line(raw: string, stream: 'stdout' | 'stderr' = 'stdout') {
    const rawNoAnsi = raw.replaceAll(/\x1b\[[0-9;]*m/g, '').replaceAll('\r', ' ');
    const rawTrimmed = rawNoAnsi.trim();
    if (rawTrimmed) {
      this.tailLines.push(rawTrimmed);
      if (this.tailLines.length > 40) this.tailLines.shift();
    }
    const noAnsi = stripMonorepoTaskPrefix(rawNoAnsi);
    const s = noAnsi.trim();

    // Track structured TAP YAML diagnostic blocks (`not ok N` -> `  ---` ... `  ...`)
    // strictly on stdout after a real TAP header (`TAP version N`) and scoped by exact
    // YAML indentation so stderr warnings, multiline `error: |-` bodies, or `console.log`
    // in non-TAP runners cannot prematurely close blocks or spoof faults.
    if (stream === 'stdout' && this.inTapYaml) {
      const indent = noAnsi.length - noAnsi.trimStart().length;
      if (indent === this.tapYamlIndent && s === '...') {
        this.inTapYaml = false;
        this.tapBlockKey = '';
        this.commitTapBlock();
        return;
      }
      if (/^\s+/.test(noAnsi) && indent >= this.tapYamlIndent) {
        if (indent === this.tapYamlIndent) {
          this.tapBlockKey = '';
          if (
            /^failureType: ['"](?:testTimeoutFailure|hookFailed|uncaughtException|cancelledByParent|unhandledRejection)/.test(
              s,
            )
          ) {
            if (this.tapBlock) this.tapBlock.hasHardFault = true;
            else this.fault = true;
          } else if (
            /^code: ['"](?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED)/.test(
              s,
            )
          ) {
            if (this.tapBlock) this.tapBlock.hasModuleErrorCode = true;
            else this.moduleResolutionFault = true;
          }
          if (
            /^(?:code: ['"]ERR_ASSERTION|name: ['"](?:[A-Z]\w*Error|Error)|(?:Error:\s+)?expect\((?:received|locator)\))/.test(
              s,
            )
          ) {
            this.failure ||= s.slice(0, 240);
            if (/^(?:code: ['"]ERR_ASSERTION|(?:Error:\s+)?expect\((?:received|locator)\))/.test(s)) {
              this.hasAssertionFailure = true;
            }
            if (this.tapBlock) this.tapBlock.isLeaf = true;
          }
          if (this.tapBlock) {
            if (/^failureType:\s*['"]subtestsFailed['"]/.test(s)) {
              this.tapBlock.isSubtestWrapper = true;
            } else if (/^failureType:\s*['"]testCodeFailure['"]/.test(s)) {
              this.tapBlock.hasTestCodeFailure = true;
            } else if (/^exitCode:\s*\d+/.test(s)) {
              this.tapBlock.hasExitCode = true;
            } else if (/^name:\s*(.+)$/.test(s)) {
              const nm = unquoteYaml(s.replace(/^name:\s*/, ''));
              if (nm) this.tapBlock.errorName = nm;
            } else if (/^expected:\s*(.+)$/.test(s)) {
              const val = s.replace(/^expected:\s*/, '');
              if (val === '|-' || val === '|' || val === '>') this.tapBlockKey = 'expected';
              else this.tapBlock.expected = unquoteYaml(val);
            } else if (/^actual:\s*(.+)$/.test(s)) {
              const val = s.replace(/^actual:\s*/, '');
              if (val === '|-' || val === '|' || val === '>') this.tapBlockKey = 'actual';
              else this.tapBlock.actual = unquoteYaml(val);
            } else if (/^location:\s*(.+)$/.test(s)) {
              const loc = extractLocation(unquoteYaml(s.replace(/^location:\s*/, '')), this.worktreeCwd);
              if (loc) {
                this.tapBlock.locFile = loc.file;
                if (loc.line !== undefined) this.tapBlock.locLine = loc.line;
              }
            } else if (/^error:\s*(.+)$/.test(s)) {
              const val = s.replace(/^error:\s*/, '');
              if (val === '|-' || val === '|' || val === '>') this.tapBlockKey = 'error';
              else this.tapBlock.message ||= unquoteYaml(val);
            } else if (/^stack:\s*(?:\|-|\||>)/.test(s)) {
              this.tapBlockKey = 'stack';
              this.tapBlock.hasStack = true;
            }
          }
        } else if (indent > this.tapYamlIndent && this.tapBlock && s) {
          // Inside a YAML block scalar (`error: |-`, `stack: |-`, etc.): NEVER set `this.fault`.
          if (this.tapBlockKey === 'error' && !this.tapBlock.message) {
            this.tapBlock.message = s;
          } else if (this.tapBlockKey === 'expected' && this.tapBlock.expected === undefined) {
            this.tapBlock.expected = s;
          } else if (this.tapBlockKey === 'actual' && this.tapBlock.actual === undefined) {
            this.tapBlock.actual = s;
          } else if (this.tapBlockKey === 'stack' && !this.tapBlock.stackFile) {
            const loc = extractLocation(s, this.worktreeCwd);
            if (loc) {
              this.tapBlock.stackFile = loc.file;
              if (loc.line !== undefined) this.tapBlock.stackLine = loc.line;
            }
          }
        }
        return;
      }
      this.inTapYaml = false;
      this.tapBlockKey = '';
      this.commitTapBlock();
    }

    if (stream === 'stdout' && this.awaitingTapYaml) {
      const mDash = noAnsi.match(/^(\s+)---$/);
      if (mDash && mDash[1]!.length > this.pendingTapIndent) {
        this.inTapYaml = true;
        this.tapYamlIndent = mDash[1]!.length;
        this.tapBlockKey = '';
        this.tapBlock = {
          ...(this.pendingTapTest ? { test: this.pendingTapTest } : {}),
          isLeaf: false,
          isSubtestWrapper: false,
          hasTestCodeFailure: false,
          hasExitCode: false,
          hasStack: false,
          hasHardFault: false,
          hasModuleErrorCode: false,
        };
        this.awaitingTapYaml = false;
        return;
      }
      if (s.length > 0) this.awaitingTapYaml = false;
    }

    if (stream === 'stdout' && /^TAP version \d+$/.test(noAnsi.trimEnd())) {
      this.sawTap = true;
    }

    if (stream === 'stdout' && /^✖ failing tests:$/.test(s) && !this.sawTap && this.sawSpecFailSummary) {
      this.inSpecFailureSummary = true;
      this.specHasEntryHeader = false;
      this.failed = true;
      this.explicitSummaryFailed = true;
      return;
    }

    if (
      /^(?:#|ℹ) pass [1-9]\d*$|^[1-9]\d* pass$|^(?:Tests?:?\s+)?(?:.*[,|]\s*)?[1-9]\d* (?:passed|passing)\b/i.test(
        s,
      )
    )
      this.passed = true;
    if (
      /^(?:#|ℹ) fail 0$|^0 fail$|^Tests\s+(?!.*\bfailed\b).*\b\d+ passed\b.*\(\d+\)$|^Tests:\s+(?!.*\bfailed\b).*\b\d+ passed,\s*\d+ total$/.test(
        s,
      )
    )
      this.explicitZeroFail = true;
    if (stream === 'stdout' && /^ℹ fail [1-9]\d*$/.test(s)) this.sawSpecFailSummary = true;
    if (
      /^(?:#|ℹ) fail [1-9]\d*$|^[1-9]\d* fail$|^Tests?:?\s+[1-9]\d* failed|^[1-9]\d* failing\b/i.test(
        s,
      )
    ) {
      this.failed = true;
      this.explicitSummaryFailed = true;
    }
    if (
      /^1\.\.0$|^(?:#|ℹ) (tests|pass) 0$|^Ran 0 tests\b|^No test (files|suites) found|^No tests (found|were run)/i.test(
        s,
      )
    )
      this.empty = true;

    const tapFail =
      stream === 'stdout' && this.sawTap
        ? noAnsi.match(/^( {0,64})not ok \d+(?:\s*-\s*(.+))?$/)
        : null;
    if (tapFail) {
      this.failed = true;
      this.explicitSummaryFailed = true;
      this.awaitingTapYaml = true;
      this.pendingTapIndent = tapFail[1]!.length;
      this.pendingTapTest = tapFail[2]?.trim() ?? '';
    } else {
      const bunFail = s.match(/^\(fail\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?$/);
      if (bunFail) {
        this.failed = true;
        this.explicitSummaryFailed = true;
        if (this.inBunFailure) {
          this.bunLocked = true;
          this.inBunFailure = false;
        } else if (!this.bunLocked && !this.detail) {
          this.inBunFailure = true;
          this.detail = buildFailure({ test: bunFail[1]! });
        }
      } else if (/^(?:✖ |FAIL\s|× |❯ )/.test(s)) {
        this.failed = true;
      }
    }

    // Node spec reporter structured failure summary (`✖ failing tests:`)
    if (this.inSpecFailureSummary && stream === 'stdout') {
      if (/^\s+/.test(noAnsi)) {
        if (/^at\s+/.test(s)) {
          this.specSeenStack = true;
          if (s.endsWith('{')) this.specInErrorProps = true;
        } else if (this.specSeenStack && s === '{') {
          this.specInErrorProps = true;
        } else if (this.specInErrorProps && s === '}') {
          this.specInErrorProps = false;
        }
        if (
          (this.specInErrorProps &&
            !this.specBlock.stackFile &&
            /^code:\s*['"](?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED)['"]/.test(
              s,
            )) ||
          (!this.specSeenStack &&
            !this.specHasEntryHeader &&
            /^Error\s+\[(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED)\]:/.test(
              s,
            ))
        ) {
          this.moduleResolutionFault = true;
        }
        if (this.specHasEntryHeader) {
          if (/^at\s+/.test(s)) {
            const loc = extractLocation(s, this.worktreeCwd);
            if (loc) {
              this.hasUserCodeTestFailure = true;
              if (!this.specLocked && !this.specBlock.stackFile) {
                this.specBlock.stackFile = loc.file;
                if (loc.line !== undefined) this.specBlock.stackLine = loc.line;
              }
            }
          }
          const mExp = s.match(/^expected:\s*(.+?),?$/);
          if (mExp) {
            this.hasAssertionFailure = true;
            if (!this.specLocked && this.specBlock.expected === undefined) {
              this.specBlock.expected = unquoteYaml(mExp[1]!);
            }
          }
          const mAct = s.match(/^actual:\s*(.+?),?$/);
          if (!this.specLocked && mAct && this.specBlock.actual === undefined) {
            this.specBlock.actual = unquoteYaml(mAct[1]!);
          }
          if (
            /^(?!Error\s+\[(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\])(?:[A-Z]\w*Error|Error)(?:\s+\[.*?\])?:/.test(
              s,
            )
          ) {
            this.failure ||= s.slice(0, 240);
            if (/^AssertionError\b/.test(s)) this.hasAssertionFailure = true;
            if (!this.specLocked && !this.specBlock.message) this.specBlock.message = s;
          }
        }
      } else {
        this.specSeenStack = false;
        this.specInErrorProps = false;
        const mTestAt = s.match(/^test at (.+?):(\d+):(\d+)$/);
        if (mTestAt) {
          this.specHasEntryHeader = true;
          if (this.specBlock.test || this.specBlock.message) {
            this.specLocked = true;
          } else {
            const loc = extractLocation(`${mTestAt[1]}:${mTestAt[2]}:${mTestAt[3]}`, this.worktreeCwd);
            if (loc) {
              this.specBlock.locFile = loc.file;
              if (loc.line !== undefined) this.specBlock.locLine = loc.line;
            }
          }
        } else {
          const mSpecName = s.match(/^✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/);
          if (mSpecName) {
            this.specHasEntryHeader = true;
            if (!this.specLocked) {
              if (this.specBlock.test) this.specLocked = true;
              else this.specBlock.test = mSpecName[1]!.trim();
            }
          }
        }
      }
    }

    // Vitest & Jest failure structure (`CI=1 NO_COLOR=1`)
    const vitestFail = s.match(/^FAIL\s+(.+?)\s+>\s+(.+)$/);
    if (vitestFail) {
      if (this.inVitestFailure) {
        this.vitestLocked = true;
        this.inVitestDiff = false;
      } else if (!this.vitestLocked && !this.detail) {
        this.inVitestFailure = true;
        this.inVitestDiff = false;
        const f = relativizePath(vitestFail[1]!, this.worktreeCwd);
        this.detail = buildFailure({
          ...(f ? { file: f } : {}),
          test: vitestFail[2]!,
        });
      }
    } else {
      const jestFile = s.match(/^FAIL\s+([^\s\[].*?)(?:\s+\[\s*.+\s*\])?$/);
      if (jestFile && !s.includes(' > ')) {
        const f = relativizePath(jestFile[1]!, this.worktreeCwd);
        if (f) this.currentJestFile = f;
      }
    }

    if (this.inVitestFailure && this.detail) {
      const vitestAssertion = s.match(/^AssertionError:\s*(.+)$/);
      if (vitestAssertion) {
        this.hasAssertionFailure = true;
        this.failure ||= s.slice(0, 240);
        if (!this.vitestLocked) {
          this.detail.message ||= cleanText(vitestAssertion[1]!, 200);
          const eq = vitestAssertion[1]!.match(
            /^expected (.+?) to (?:deeply |strictly )?(?:equal|be) (.+?)(?:\s*\/\/.*)?$/,
          );
          if (eq && this.detail.expected === undefined && this.detail.actual === undefined) {
            this.detail.actual = cleanText(eq[1]!, 80);
            this.detail.expected = cleanText(eq[2]!, 80);
          }
        }
      } else {
        const vitestErr = s.match(/^((?:[A-Z]\w*Error|Error)):\s*(.+)$/);
        if (
          vitestErr &&
          !/^(?:Failed to resolve import|Cannot find module|Cannot find package)\b/.test(vitestErr[2]!)
        ) {
          this.failure ||= s.slice(0, 240);
          if (!this.vitestLocked) this.detail.message ||= cleanText(s, 200);
        }
      }
      if (!this.vitestLocked) {
        if (/^- Expected\b/.test(s) || /^\+ Received\b/.test(s)) {
          this.inVitestDiff = true;
        } else if (this.inVitestDiff) {
          if (s.startsWith('- ') && this.detail.expected === undefined) {
            this.detail.expected = cleanText(s.slice(2), 80);
          } else if (s.startsWith('+ ') && this.detail.actual === undefined) {
            this.detail.actual = cleanText(s.slice(2), 80);
          }
        }
      }
      const vitestLoc = s.match(/^❯\s+(.+)$/);
      if (vitestLoc) {
        const loc = extractLocation(vitestLoc[1]!, this.worktreeCwd);
        if (loc) {
          this.hasUserCodeTestFailure = true;
          if (!this.vitestLocked && this.detail.line === undefined) {
            this.detail.file = loc.file;
            if (loc.line !== undefined) this.detail.line = loc.line;
          }
        }
      }
      if (/^Test Files\s+/.test(s)) {
        this.inVitestFailure = false;
        this.inVitestDiff = false;
        this.vitestLocked = true;
      }
    }

    const jestBullet = s.match(/^●\s+(.+)$/);
    if (jestBullet) {
      if (/^Test suite failed to run$/i.test(jestBullet[1]!.trim())) {
        this.moduleResolutionFault = true;
        this.inJestFailure = false;
      } else if (this.inJestFailure) {
        this.jestLocked = true;
        this.inJestFailure = false;
      } else if (!this.jestLocked && !this.detail) {
        this.inJestFailure = true;
        this.detail = buildFailure({
          ...(this.currentJestFile ? { file: this.currentJestFile } : {}),
          test: jestBullet[1]!,
        });
      }
    } else if (/^Test Suites:/.test(s)) {
      this.inJestFailure = false;
      this.jestLocked = true;
    }

    if ((this.inJestFailure || this.inBunFailure) && this.detail) {
      const mExp = s.match(/^Expected(?:\s+\w+)?:\s*(.+)$/);
      if (mExp && this.detail.expected === undefined) {
        this.detail.expected = cleanText(mExp[1]!, 80);
        this.hasAssertionFailure = true;
      }
      const mRec = s.match(/^Received(?:\s+\w+)?:\s*(.+)$/);
      if (mRec && this.detail.actual === undefined) this.detail.actual = cleanText(mRec[1]!, 80);
      if (!this.detail.line && /^at\s+/.test(s)) {
        const loc = extractLocation(s, this.worktreeCwd);
        if (loc) {
          this.detail.file = loc.file;
          if (loc.line !== undefined) this.detail.line = loc.line;
          this.hasUserCodeTestFailure = true;
        }
      }
      if (!this.detail.message && /^(?:(?:Error|error):\s+)?expect\(received\)/.test(s)) {
        this.detail.message = cleanText(s, 200);
        this.hasAssertionFailure = true;
      }
      if (this.inJestFailure && !this.detail.message) {
        const jestErr = s.match(/^((?:[A-Z]\w*Error|Error)):\s*(.+)$/);
        if (
          jestErr &&
          !/^(?:Failed to resolve import|Cannot find module|Cannot find package)\b/.test(jestErr[2]!)
        ) {
          this.failure ||= s.slice(0, 240);
          this.detail.message = cleanText(s, 200);
        }
      }
      if (this.inBunFailure && /^error:\s+(.+)$/.test(s)) {
        const bunErr = s.match(/^error:\s+(.+)$/)!;
        this.failure ||= s.slice(0, 240);
        this.detail.message ||= cleanText(bunErr[1]!, 200);
      }
    }

    // Detect missing-dependency / bundler resolution faults outside leaf test execution
    // (e.g. Vitest/Jest/CJS when lockfile changed and workspace node_modules were not linked).
    // classifyExit fails closed to INFRA_ERROR unless a real assertion or user-code test failed.
    const inActiveTestFailure =
      (this.inSpecFailureSummary && this.specHasEntryHeader) ||
      this.inVitestFailure ||
      this.inJestFailure ||
      this.inBunFailure;
    const isModuleResolutionLine =
      /^(?:(?:Error|TypeError|error):\s+)?(?:Failed to resolve import|Cannot find module|Cannot find package)\b|^Test suite failed to run$|^(?:Error|TypeError)\s+\[(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED)\]:/.test(
        s,
      );
    if (isModuleResolutionLine && !inActiveTestFailure) {
      this.moduleResolutionFault = true;
      return;
    }

    if (
      /^(?:(?:Error|error):\s+)?expect\((?:received|locator)\)|^(?:# )?SyntaxError: .*does not provide an export named/.test(
        s,
      )
    ) {
      this.failure ||= s.slice(0, 240);
      if (/expect\((?:received|locator)\)/.test(s)) this.hasAssertionFailure = true;
    } else if (
      (this.failed || this.inSpecFailureSummary) &&
      /^(?!SyntaxError\b)(?!Error\s+\[(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\])(?:[A-Z]\w*Error|Error)(?:\s+\[.*?\])?:/.test(
        s,
      )
    ) {
      this.failure ||= s.slice(0, 240);
      if (/^AssertionError\b/.test(s)) this.hasAssertionFailure = true;
    }
  }
}

function classifyExit(code: number | null, signal: NodeJS.Signals | null, report: Report): Result {
  report.finalize();
  if (signal || code === null) return infra('Runner terminated by ' + String(signal));
  if (code === 0) {
    const failedOnZero = report.explicitSummaryFailed || (report.failed && !report.explicitZeroFail);
    if (report.empty || !report.passed || report.fault || failedOnZero)
      return infra('No clean passing base test report');
    return { verdict: 'PASS', reason: 'Base tests passed' };
  }
  const unresolvedInfra =
    report.moduleResolutionFault && !report.hasAssertionFailure && !report.hasUserCodeTestFailure;
  if (code === 1 && report.failed && report.failure && !report.fault && !unresolvedInfra) {
    return {
      verdict: 'CONTRACT_DRIFT',
      reason: formatFailureReason(report.detail, report.failure),
      ...(report.detail ? { failure: report.detail } : {}),
    };
  }
  return infra('Runner exited ' + code + ': ' + report.tail.trim());
}

function capture(stream: Readable, report: Report, source: 'stdout' | 'stderr') {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  stream.on('data', (chunk: Buffer) => {
    const lines = (buffer + decoder.write(chunk)).split(/\r\n|\r|\n/);
    buffer = lines.pop()!.slice(0, 8192);
    for (const line of lines) report.line(line.slice(0, 8192), source);
  });
  stream.on('end', () => report.line(buffer + decoder.end(), source));
}

export async function run(
  cwd: string,
  command: readonly string[],
  timeoutMs: number,
): Promise<Result> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    return infra('Invalid timeout');
  const [exe, ...args] = command;
  if (!exe) return infra('Empty test command');
  if (
    (exe === process.execPath || exe === 'node') &&
    args.includes('--test') &&
    !args.some((s) => s.startsWith('--test-reporter'))
  ) {
    args.splice(args.indexOf('--test') + 1, 0, '--test-reporter=tap');
  }
  const resolved = resolveCommand(cwd, exe, args);
  const env = { ...cleanGitEnv(), CI: '1', NO_COLOR: '1' };
  Reflect.deleteProperty(env, 'NODE_TEST_CONTEXT');
  return new Promise<Result>((finish) => {
    const child = spawn(resolved.file, resolved.args, {
      cwd,
      env,
      detached: !win,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const report = new Report(cwd);
    capture(child.stdout, report, 'stdout');
    capture(child.stderr, report, 'stderr');
    const timeout = infra('Runner timeout after ' + timeoutMs + 'ms', {
      command: [...command],
      hint: 'Increase timeoutMs in .falsum.toml (default 120000ms) or point command to unit tests only.',
    });
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(timeout);
      }, 2000);
      if (child.pid) terminate(child.pid);
    }, timeoutMs);
    child.once('error', (error) => {
      if (!grace) {
        clearTimeout(timer);
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        finish(
          infra(error, {
            command: [...command],
            ...(code === 'ENOENT'
              ? {
                  hint: `Test runner binary "${exe}" was not found on PATH. Install "${exe}" or set command = [...] in .falsum.toml.`,
                }
              : {}),
          }),
        );
      }
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(grace);
      if (grace) {
        finish(timeout);
        return;
      }
      const res = classifyExit(code, signal, report);
      finish({ ...res, command: [...command] });
    });
  });
}
