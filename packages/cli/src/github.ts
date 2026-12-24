import { appendFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Receipt } from '@falsum/core';

const MAX_ANNOTATIONS_PER_KIND = 10;
const MAX_SUMMARY_ROWS = 50;
const MAX_SUMMARY_BYTES = 64 * 1024;

function stripControlChars(raw: string): string {
  return raw.replaceAll(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

export function compactSingleLine(raw: string): string {
  return stripControlChars(raw)
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ');
}

export function escapeWorkflowData(value: string): string {
  return stripControlChars(value)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

export function escapeWorkflowProperty(value: string): string {
  return escapeWorkflowData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

function safeAnnotationFile(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = stripControlChars(raw).trim();
  if (!clean || /[\r\n]/.test(clean)) return undefined;
  if (isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean)) return undefined;
  const norm = clean.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!norm || norm.split('/').includes('..')) return undefined;
  return norm;
}

export function escapeHtmlCode(raw: string): string {
  return stripControlChars(raw)
    .replaceAll(/\r\n|\r|\n/g, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;')
    .replaceAll('`', '&#96;')
    .replaceAll('\\', '&#92;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
    .replaceAll('*', '&#42;')
    .replaceAll('_', '&#95;')
    .replaceAll('~', '&#126;')
    .replaceAll('://', '&#58;//')
    .replaceAll(/\bwww\./gi, 'www&#46;')
    .replaceAll('@', '&#64;');
}

export function escapeMdCell(raw: string): string {
  return escapeHtmlCode(raw);
}

interface AnnotationItem {
  file?: string;
  line?: number;
  title: string;
  message: string;
}

function renderAnnotation(kind: 'error' | 'warning', item: AnnotationItem): string {
  const props: string[] = [];
  const file = safeAnnotationFile(item.file);
  if (file) {
    props.push('file=' + escapeWorkflowProperty(file));
    if (item.line !== undefined && Number.isSafeInteger(item.line) && item.line >= 1) {
      props.push('line=' + String(item.line));
    }
  }
  props.push('title=' + escapeWorkflowProperty(item.title));
  return `::${kind} ${props.join(',')}::${escapeWorkflowData(item.message)}`;
}

function emitCapped(kind: 'error' | 'warning', items: AnnotationItem[]): string[] {
  if (items.length <= MAX_ANNOTATIONS_PER_KIND) {
    return items.map((item) => renderAnnotation(kind, item));
  }
  const head = items.slice(0, MAX_ANNOTATIONS_PER_KIND - 1);
  const omitted = items.length - head.length;
  return [
    ...head.map((item) => renderAnnotation(kind, item)),
    renderAnnotation(kind, {
      title: `Falsum: Additional ${kind}s`,
      message: `${omitted} additional ${kind}(s) omitted; inspect full log or run with --format json.`,
    }),
  ];
}

export function formatGitHubAnnotations(result: Receipt): string {
  const errors: AnnotationItem[] = [];
  const warnings: AnnotationItem[] = [];

  for (const f of result.findings) {
    const item: AnnotationItem = {
      file: f.file,
      line: f.line,
      title: 'Falsum: ' + f.ruleId,
      message: f.reason + (f.side === 'old' ? ' [base]' : ''),
    };
    if (f.severity === 'block') errors.push(item);
    else warnings.push(item);
  }

  if (result.replay?.verdict === 'CONTRACT_DRIFT') {
    const isOverride = result.verdict === 'PASS';
    const item: AnnotationItem = {
      ...(result.replay.failure?.file ? { file: result.replay.failure.file } : {}),
      ...(result.replay.failure?.line !== undefined ? { line: result.replay.failure.line } : {}),
      title: isOverride ? 'Falsum: CONTRACT_DRIFT (override)' : 'Falsum: CONTRACT_DRIFT',
      message: isOverride
        ? 'Allowed via FALSUM_ALLOW_CONTRACT_DRIFT=1: ' + result.replay.reason
        : result.replay.reason,
    };
    if (isOverride) warnings.push(item);
    else errors.push(item);
  }

  for (const err of result.errors) {
    const withHint =
      result.replay?.verdict === 'INFRA_ERROR' &&
      result.replay.hint &&
      err === result.replay.reason
        ? `${compactSingleLine(err)} — Hint: ${compactSingleLine(result.replay.hint)}`
        : compactSingleLine(err);
    errors.push({
      title: 'Falsum: INFRA_ERROR',
      message: withHint,
    });
  }

  const lines = [...emitCapped('error', errors), ...emitCapped('warning', warnings)];
  if (!lines.length && result.verdict === 'PASS') {
    const replayText = result.replay ? `Base-Test Replay: ${result.replay.verdict}` : 'Replay: off';
    lines.push(`Falsum PASS (0 static blockers; ${replayText})`);
  }
  return lines.join('\n');
}

export function formatGitHubSummary(result: Receipt, version: string): string {
  const blockers = result.findings.filter((f) => f.severity === 'block').length;
  const warns = result.findings.filter((f) => f.severity === 'warn').length;
  const replayStatus = result.replay
    ? `<code>${escapeHtmlCode(result.replay.verdict)}</code> — ${escapeMdCell(result.replay.reason)}`
    : 'Disabled (<code>--no-replay</code> or policy)';

  const lines: string[] = [
    `### Falsum Test Integrity — <code>${escapeHtmlCode(result.verdict)}</code>`,
    '',
    `- **Static AST & Config Gate:** ${blockers} blocking, ${warns} advisory`,
    `- **Base-Test Replay:** ${replayStatus}`,
    ...(result.replay?.hint ? [`- **Hint:** ${escapeMdCell(result.replay.hint)}`] : []),
  ];

  const rows: string[] = [];
  for (const f of result.findings) {
    const sev = f.severity === 'block' ? '**BLOCK**' : 'warn';
    const loc = `${f.file}:${f.line}${f.side === 'old' ? ' [base]' : ''}`;
    rows.push(
      `| ${sev} | <code>${escapeHtmlCode(f.ruleId)}</code> | <code>${escapeHtmlCode(loc)}</code> | ${escapeMdCell(f.reason)} |`,
    );
  }
  if (result.replay?.verdict === 'CONTRACT_DRIFT') {
    const isOverride = result.verdict === 'PASS';
    const loc = result.replay.failure?.file
      ? result.replay.failure.line
        ? `${result.replay.failure.file}:${result.replay.failure.line}`
        : result.replay.failure.file
      : 'merge-base suite';
    rows.push(
      `| ${isOverride ? 'override' : '**BLOCK**'} | <code>CONTRACT_DRIFT</code> | <code>${escapeHtmlCode(loc)}</code> | ${escapeMdCell(result.replay.reason)} |`,
    );
  }
  for (const err of result.errors) {
    rows.push(
      `| **INFRA** | <code>INFRA_ERROR</code> | — | ${escapeMdCell(compactSingleLine(err))} |`,
    );
  }

  if (rows.length) {
    lines.push('', '| Severity | Rule | Location | Detail |', '| :--- | :--- | :--- | :--- |');
    const capped = rows.slice(0, MAX_SUMMARY_ROWS);
    lines.push(...capped);
    if (rows.length > MAX_SUMMARY_ROWS) {
      lines.push(
        '',
        `_...and ${rows.length - MAX_SUMMARY_ROWS} additional item(s) omitted. Run with <code>--format json</code> for the full receipt._`,
      );
    }
  }

  lines.push('', `<sub>falsum v${escapeHtmlCode(version)}</sub>`, '');

  let text = lines.join('\n');
  if (Buffer.byteLength(text, 'utf8') > MAX_SUMMARY_BYTES) {
    const suffix = '\n\n_Summary truncated to 64 KiB._\n';
    const limit = MAX_SUMMARY_BYTES - Buffer.byteLength(suffix, 'utf8');
    let out = '';
    for (const line of lines) {
      const candidate = out ? out + '\n' + line : line;
      if (Buffer.byteLength(candidate, 'utf8') > limit) break;
      out = candidate;
    }
    text = out + suffix;
  }
  return text;
}

export function writeGitHubStepSummary(
  result: Receipt,
  version: string,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
): void {
  if (!summaryPath) return;
  try {
    appendFileSync(summaryPath, formatGitHubSummary(result, version), 'utf8');
  } catch {
    // Never fail or alter the gate verdict if the summary file cannot be written.
  }
}
