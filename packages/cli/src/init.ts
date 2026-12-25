import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { git } from '@falsum/replay';

export interface InitOptions {
  cwd: string;
  version: string;
  claude: boolean;
  cursor: boolean;
  github: boolean;
  base?: string;
  dryRun: boolean;
  force: boolean;
}

export interface InitChange {
  file: string;
  status: 'created' | 'updated' | 'unchanged' | 'skipped';
  detail: string;
  preview?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveRepoRoot(startCwd: string): string {
  try {
    return git(startCwd, ['rev-parse', '--show-toplevel']).trimEnd();
  } catch {
    throw new Error('falsum init must be run inside a Git repository');
  }
}

const SAFE_GIT_REF = /^[A-Za-z0-9._/@~-]+$/;

export function validateInitBaseRef(ref: string): string {
  if (
    !ref ||
    ref.startsWith('-') ||
    ref.startsWith('~') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes('//') ||
    !SAFE_GIT_REF.test(ref)
  ) {
    throw new Error(
      `Invalid --base ref "${ref}" for falsum init (allowed characters: A-Za-z0-9._/@~-, no leading -/~/ or shell metacharacters)`,
    );
  }
  return ref;
}

function buildHookCommand(target: 'claude-code' | 'cursor', base?: string): string {
  const parts = ['npx', '-y', 'falsum', 'hook', target];
  if (base) parts.push('--base', validateInitBaseRef(base));
  return parts.join(' ');
}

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
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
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
  if (inBlockComment) throw new Error('Unterminated block comment');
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

function computeHookTimeoutSeconds(rootDir: string): number {
  const DEFAULT_HOOK_TIMEOUT_SEC = 180;
  const MAX_HOOK_TIMEOUT_SEC = 900;
  const tomlPath = join(rootDir, '.falsum.toml');
  if (!existsSync(tomlPath)) return DEFAULT_HOOK_TIMEOUT_SEC;
  try {
    const data = parseToml(readFileSync(tomlPath, 'utf8'));
    const timeoutMs = data.timeoutMs;
    if (
      typeof timeoutMs === 'number' &&
      Number.isSafeInteger(timeoutMs) &&
      timeoutMs > 0 &&
      timeoutMs <= 2147483647
    ) {
      return Math.min(MAX_HOOK_TIMEOUT_SEC, Math.max(DEFAULT_HOOK_TIMEOUT_SEC, Math.ceil(timeoutMs / 1000) + 60));
    }
  } catch {
    // ignore invalid local toml here; check command validates it fail-closed
  }
  return DEFAULT_HOOK_TIMEOUT_SEC;
}

function hasPinnedTomlCommand(rootDir: string): boolean {
  const tomlPath = join(rootDir, '.falsum.toml');
  if (!existsSync(tomlPath)) return false;
  try {
    const data = parseToml(readFileSync(tomlPath, 'utf8'));
    return (
      Array.isArray(data.command) &&
      data.command.length > 0 &&
      data.command.every((x) => typeof x === 'string' && x.length > 0)
    );
  } catch {
    return false;
  }
}

function sanitizeYamlNote(raw: string): string {
  return raw
    .replaceAll(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function isFalsumHookCommand(cmd: string, target: 'claude-code' | 'cursor'): boolean {
  const trimmed = cmd.trim();
  const pkgToken = '(?:@falsum/cli|falsum(?:-cli)?)(?:@[A-Za-z0-9._-]+)?';
  const pattern = new RegExp(
    `^(?:(?:npx\\s+(?:(?:-y|--yes)\\s+)?|npm\\s+exec\\s+(?:--\\s+)?|pnpm\\s+(?:dlx|exec)\\s+|yarn\\s+dlx\\s+|bun\\s+x\\s+|bunx\\s+)${pkgToken}|falsum(?:-cli)?(?:\\.cmd)?|node\\s+(?:--\\S+\\s+)*\\S*falsum\\S*)\\s+hook\\s+${target}(?:\\s|$)`,
    'i',
  );
  return pattern.test(trimmed);
}

function mergeClaudeSettings(
  existingRaw: string | undefined,
  command: string,
  timeoutSeconds: number,
  force: boolean,
): { status: 'created' | 'updated' | 'unchanged'; content: string; existingCommand?: string } {
  let root: Record<string, unknown> = {};
  if (existingRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = parseJsonc(existingRaw);
    } catch {
      throw new Error('Malformed JSON in .claude/settings.json — refusing to overwrite');
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Expected top-level JSON object in .claude/settings.json');
    }
    root = parsed;
  }

  if (root.hooks !== undefined && !isPlainObject(root.hooks)) {
    throw new Error('Expected "hooks" to be an object in .claude/settings.json');
  }
  const hooks: Record<string, unknown> = isPlainObject(root.hooks) ? { ...root.hooks } : {};

  if (hooks.Stop !== undefined && !Array.isArray(hooks.Stop)) {
    throw new Error('Expected "hooks.Stop" to be an array in .claude/settings.json');
  }
  const stopList: unknown[] = Array.isArray(hooks.Stop) ? [...hooks.Stop] : [];

  const desiredHook = {
    type: 'command',
    command,
    timeout: timeoutSeconds,
  };

  let existingUpdated = false;
  let alreadyPresent = false;
  let existingCommand: string | undefined;
  for (let i = 0; i < stopList.length; i += 1) {
    const entry = stopList[i];
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) continue;
    const inner = [...entry.hooks];
    for (let j = 0; j < inner.length; j += 1) {
      const h = inner[j];
      if (isPlainObject(h) && typeof h.command === 'string' && isFalsumHookCommand(h.command, 'claude-code')) {
        alreadyPresent = true;
        existingCommand ??= h.command;
        if (force && (h.command !== command || h.timeout !== timeoutSeconds || h.type !== 'command')) {
          inner[j] = { ...h, ...desiredHook };
          stopList[i] = { ...entry, hooks: inner };
          existingUpdated = true;
        }
      }
    }
  }

  if (alreadyPresent && !existingUpdated) {
    return {
      status: 'unchanged',
      content: existingRaw ?? '',
      ...(existingCommand ? { existingCommand } : {}),
    };
  }

  if (!alreadyPresent) {
    stopList.push({ hooks: [desiredHook] });
  }

  const next = {
    ...root,
    hooks: {
      ...hooks,
      Stop: stopList,
    },
  };
  return {
    status: existingRaw === undefined ? 'created' : 'updated',
    content: JSON.stringify(next, null, 2) + '\n',
  };
}

function mergeCursorHooks(
  existingRaw: string | undefined,
  command: string,
  timeoutSeconds: number,
  force: boolean,
): { status: 'created' | 'updated' | 'unchanged'; content: string; existingCommand?: string } {
  let root: Record<string, unknown> = { version: 1 };
  if (existingRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = parseJsonc(existingRaw);
    } catch {
      throw new Error('Malformed JSON in .cursor/hooks.json — refusing to overwrite');
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Expected top-level JSON object in .cursor/hooks.json');
    }
    root = parsed;
  }

  if (root.hooks !== undefined && !isPlainObject(root.hooks)) {
    throw new Error('Expected "hooks" to be an object in .cursor/hooks.json');
  }
  const hooks: Record<string, unknown> = isPlainObject(root.hooks) ? { ...root.hooks } : {};

  if (hooks.stop !== undefined && !Array.isArray(hooks.stop)) {
    throw new Error('Expected "hooks.stop" to be an array in .cursor/hooks.json');
  }
  const stopList: unknown[] = Array.isArray(hooks.stop) ? [...hooks.stop] : [];

  const desiredHook = {
    command,
    timeout: timeoutSeconds,
    failClosed: true,
  };

  let existingUpdated = false;
  let alreadyPresent = false;
  let existingCommand: string | undefined;
  for (let i = 0; i < stopList.length; i += 1) {
    const h = stopList[i];
    if (isPlainObject(h) && typeof h.command === 'string' && isFalsumHookCommand(h.command, 'cursor')) {
      alreadyPresent = true;
      existingCommand ??= h.command;
      if (force && (h.command !== command || h.timeout !== timeoutSeconds || h.failClosed !== true)) {
        stopList[i] = { ...h, ...desiredHook };
        existingUpdated = true;
      }
    }
  }

  if (alreadyPresent && !existingUpdated) {
    return {
      status: 'unchanged',
      content: existingRaw ?? '',
      ...(existingCommand ? { existingCommand } : {}),
    };
  }

  if (!alreadyPresent) {
    stopList.push(desiredHook);
  }

  const next = {
    ...root,
    version: typeof root.version === 'number' ? root.version : 1,
    hooks: {
      ...hooks,
      stop: stopList,
    },
  };
  return {
    status: existingRaw === undefined ? 'created' : 'updated',
    content: JSON.stringify(next, null, 2) + '\n',
  };
}

interface PackageMeta {
  packageManager?: string;
  devEnginePnpmVersioned: boolean;
  devEnginePmName?: string;
  hasTestScript: boolean;
}

function readPackageMeta(rootDir: string): PackageMeta {
  const pkgPath = join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) return { devEnginePnpmVersioned: false, hasTestScript: false };
  try {
    const raw = readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw.startsWith('\uFEFF') ? raw.slice(1) : raw) as Record<string, unknown>;
    const pm = typeof parsed.packageManager === 'string' ? parsed.packageManager.trim() : undefined;
    let devEnginePnpmVersioned = false;
    let devEnginePmName: string | undefined;
    if (isPlainObject(parsed.devEngines) && parsed.devEngines.packageManager !== undefined) {
      const rawDevPm = parsed.devEngines.packageManager;
      const entries = Array.isArray(rawDevPm) ? rawDevPm : [rawDevPm];
      for (const entry of entries) {
        if (!isPlainObject(entry)) continue;
        const name = typeof entry.name === 'string' ? entry.name.trim().toLowerCase() : '';
        const ver = typeof entry.version === 'string' ? entry.version.trim() : '';
        if (name && !devEnginePmName) devEnginePmName = name;
        if (name === 'pnpm' && ver.length > 0) devEnginePnpmVersioned = true;
      }
    }
    const hasTestScript =
      isPlainObject(parsed.scripts) &&
      typeof parsed.scripts.test === 'string' &&
      parsed.scripts.test.trim().length > 0;
    return {
      ...(pm ? { packageManager: pm } : {}),
      devEnginePnpmVersioned,
      ...(devEnginePmName ? { devEnginePmName } : {}),
      hasTestScript,
    };
  } catch {
    return { devEnginePnpmVersioned: false, hasTestScript: false };
  }
}

function buildGithubWorkflow(
  rootDir: string,
  version: string,
  base?: string,
): { content: string; notes: string[] } {
  const safeBase = base ? validateInitBaseRef(base) : undefined;
  const meta = readPackageMeta(rootDir);
  const notes: string[] = [];

  const pmField = meta.packageManager ?? '';
  const atIdx = pmField.indexOf('@');
  const pmPrefix = atIdx > 0 ? pmField.slice(0, atIdx).toLowerCase() : '';
  const pmVersion = atIdx > 0 ? pmField.slice(atIdx + 1).trim() : '';
  const knownPmField = ['bun', 'pnpm', 'yarn', 'npm'].includes(pmPrefix) ? pmPrefix : '';
  const knownDevEnginePm =
    meta.devEnginePmName && ['bun', 'pnpm', 'yarn', 'npm'].includes(meta.devEnginePmName)
      ? meta.devEnginePmName
      : '';
  const unsupportedPmField = pmField && !knownPmField ? sanitizeYamlNote(pmField) : '';

  const hasBunLock = existsSync(join(rootDir, 'bun.lock')) || existsSync(join(rootDir, 'bun.lockb'));
  const hasPnpmLock = existsSync(join(rootDir, 'pnpm-lock.yaml'));
  const hasYarnLock = existsSync(join(rootDir, 'yarn.lock'));
  const hasNpmLock =
    existsSync(join(rootDir, 'package-lock.json')) || existsSync(join(rootDir, 'npm-shrinkwrap.json'));

  const pm = hasBunLock
    ? 'bun'
    : hasPnpmLock
      ? 'pnpm'
      : hasYarnLock
        ? 'yarn'
        : hasNpmLock
          ? 'npm'
          : knownPmField || knownDevEnginePm || 'npm';

  const hasYarnBerry =
    existsSync(join(rootDir, '.yarnrc.yml')) ||
    existsSync(join(rootDir, '.yarn', 'releases')) ||
    /^yarn@[2-9]\d*\./i.test(pmField);

  const setupSteps: string[] = [];
  if (unsupportedPmField) {
    setupSteps.push(
      `      # Note: package.json declares unsupported packageManager ${JSON.stringify(unsupportedPmField)}; review install & .falsum.toml command.`,
    );
    notes.push(
      `unsupported packageManager ${JSON.stringify(unsupportedPmField)} — verify CI install step and set command in .falsum.toml`,
    );
  }

  if (pm === 'bun') {
    setupSteps.push(
      '      - uses: oven-sh/setup-bun@v2',
      hasBunLock ? '      - run: bun install --frozen-lockfile' : '      - run: bun install',
    );
  } else if (pm === 'pnpm') {
    setupSteps.push('      - uses: pnpm/action-setup@v6');
    const pnpmPinned = (pmPrefix === 'pnpm' && pmVersion.length > 0) || meta.devEnginePnpmVersioned;
    if (!pnpmPinned) {
      setupSteps.push('        with:', '          version: 10');
    }
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      ...(hasPnpmLock ? ["          cache: 'pnpm'"] : ['          package-manager-cache: false']),
      hasPnpmLock ? '      - run: pnpm install --frozen-lockfile' : '      - run: pnpm install',
    );
  } else if (pm === 'yarn') {
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      '          package-manager-cache: false',
      '      - run: corepack enable',
      hasYarnBerry
        ? hasYarnLock
          ? '      - run: yarn install --immutable'
          : '      - run: yarn install'
        : hasYarnLock
          ? '      - run: yarn install --frozen-lockfile'
          : '      - run: yarn install',
    );
  } else if (hasNpmLock) {
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      "          cache: 'npm'",
      '      - run: npm ci',
    );
  } else {
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      '          package-manager-cache: false',
      '      - run: npm install',
    );
  }

  if (!meta.hasTestScript && pm !== 'bun' && !hasPinnedTomlCommand(rootDir)) {
    notes.push('no root package.json "test" script found — set command = [...] in .falsum.toml for Base-Test Replay');
  }

  const actionStep = safeBase
    ? [`      - uses: falsum-dev/falsum@v${version}`, '        with:', `          base: ${JSON.stringify(safeBase)}`]
    : [`      - uses: falsum-dev/falsum@v${version}`];

  return {
    content: [
      'name: Falsum Test Integrity',
      '',
      'on:',
      '  pull_request:',
      '',
      'permissions:',
      '  contents: read',
      '',
      'jobs:',
      '  falsum:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 15',
      '    steps:',
      '      - uses: actions/checkout@v7',
      '        with:',
      '          fetch-depth: 0',
      '',
      ...setupSteps,
      '',
      ...actionStep,
      '',
    ].join('\n'),
    notes,
  };
}

export function runInit(options: InitOptions): InitChange[] {
  const rootDir = resolveRepoRoot(options.cwd);
  const timeoutSeconds = computeHookTimeoutSeconds(rootDir);
  const changes: InitChange[] = [];

  if (options.claude) {
    const rel = '.claude/settings.json';
    const full = join(rootDir, rel);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : undefined;
    const command = buildHookCommand('claude-code', options.base);
    const merged = mergeClaudeSettings(existing, command, timeoutSeconds, options.force);
    if (merged.status !== 'unchanged' && !options.dryRun) {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, merged.content, 'utf8');
    }
    const unchangedDetail =
      merged.existingCommand && merged.existingCommand !== command
        ? `already configured with "${merged.existingCommand}" (pass --force to update)`
        : 'Claude Code Stop hook already configured';
    changes.push({
      file: rel,
      status: merged.status,
      detail:
        merged.status === 'unchanged'
          ? unchangedDetail
          : `${options.dryRun ? 'would ' : ''}${merged.status === 'created' ? 'create' : 'merge'} Claude Code Stop hook`,
      ...(options.dryRun && merged.status !== 'unchanged' ? { preview: merged.content } : {}),
    });
  }

  if (options.cursor) {
    const rel = '.cursor/hooks.json';
    const full = join(rootDir, rel);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : undefined;
    const command = buildHookCommand('cursor', options.base);
    const merged = mergeCursorHooks(existing, command, timeoutSeconds, options.force);
    if (merged.status !== 'unchanged' && !options.dryRun) {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, merged.content, 'utf8');
    }
    const unchangedDetail =
      merged.existingCommand && merged.existingCommand !== command
        ? `already configured with "${merged.existingCommand}" (pass --force to update)`
        : 'Cursor stop hook already configured';
    changes.push({
      file: rel,
      status: merged.status,
      detail:
        merged.status === 'unchanged'
          ? unchangedDetail
          : `${options.dryRun ? 'would ' : ''}${merged.status === 'created' ? 'create' : 'merge'} Cursor stop hook`,
      ...(options.dryRun && merged.status !== 'unchanged' ? { preview: merged.content } : {}),
    });
  }

  if (options.github) {
    const rel = '.github/workflows/falsum.yml';
    const full = join(rootDir, rel);
    const exists = existsSync(full);
    if (exists && !options.force) {
      changes.push({
        file: rel,
        status: 'skipped',
        detail: 'already exists (pass --force to overwrite)',
      });
    } else {
      const { content, notes } = buildGithubWorkflow(rootDir, options.version, options.base);
      const status = exists ? 'updated' : 'created';
      if (!options.dryRun) {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      }
      const noteSuffix = notes.length ? ` (note: ${notes.join('; ')})` : '';
      changes.push({
        file: rel,
        status,
        detail: `${options.dryRun ? 'would ' : ''}${status === 'created' ? 'create' : 'overwrite'} GitHub Actions workflow${noteSuffix}`,
        ...(options.dryRun ? { preview: content } : {}),
      });
    }
  }

  return changes;
}
