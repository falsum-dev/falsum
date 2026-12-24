import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

function isFalsumHookCommand(cmd: string, target: 'claude-code' | 'cursor'): boolean {
  const trimmed = cmd.trim();
  const pkgToken = '(?:@falsum/cli|falsum)(?:@[A-Za-z0-9._-]+)?';
  const pattern = new RegExp(
    `^(?:(?:npx\\s+(?:(?:-y|--yes)\\s+)?|pnpm\\s+dlx\\s+|bunx\\s+)${pkgToken}|falsum(?:-cli)?(?:\\.cmd)?|node\\s+(?:--\\S+\\s+)*\\S*falsum\\S*)\\s+hook\\s+${target}(?:\\s|$)`,
    'i',
  );
  return pattern.test(trimmed);
}

function mergeClaudeSettings(
  existingRaw: string | undefined,
  command: string,
  force: boolean,
): { status: 'created' | 'updated' | 'unchanged'; content: string; existingCommand?: string } {
  let root: Record<string, unknown> = {};
  if (existingRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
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
    timeout: 120,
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
        if (force && (h.command !== command || h.timeout !== 120 || h.type !== 'command')) {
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
  force: boolean,
): { status: 'created' | 'updated' | 'unchanged'; content: string; existingCommand?: string } {
  let root: Record<string, unknown> = { version: 1 };
  if (existingRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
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
    timeout: 120,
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
      if (force && (h.command !== command || h.timeout !== 120 || h.failClosed !== true)) {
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

function hasPnpmPackageManagerField(rootDir: string): boolean {
  const pkgPath = join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    return typeof parsed.packageManager === 'string' && parsed.packageManager.trim().startsWith('pnpm@');
  } catch {
    return false;
  }
}

function buildGithubWorkflow(rootDir: string, version: string, base?: string): string {
  const safeBase = base ? validateInitBaseRef(base) : undefined;
  const hasPnpm = existsSync(join(rootDir, 'pnpm-lock.yaml'));
  const hasYarn = existsSync(join(rootDir, 'yarn.lock'));
  const hasYarnBerry = existsSync(join(rootDir, '.yarnrc.yml'));
  const hasBun = existsSync(join(rootDir, 'bun.lock')) || existsSync(join(rootDir, 'bun.lockb'));
  const hasNpmLock =
    existsSync(join(rootDir, 'package-lock.json')) || existsSync(join(rootDir, 'npm-shrinkwrap.json'));

  const setupSteps: string[] = [];
  if (hasBun) {
    setupSteps.push(
      '      - uses: oven-sh/setup-bun@v2',
      '      - run: bun install --frozen-lockfile',
    );
  } else if (hasPnpm) {
    setupSteps.push('      - uses: pnpm/action-setup@v4');
    if (!hasPnpmPackageManagerField(rootDir)) {
      setupSteps.push('        with:', '          version: 9');
    }
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      "          cache: 'pnpm'",
      '      - run: pnpm install --frozen-lockfile',
    );
  } else if (hasYarn) {
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      '          package-manager-cache: false',
    );
    if (hasYarnBerry) {
      setupSteps.push('      - run: corepack enable', '      - run: yarn install --immutable');
    } else {
      setupSteps.push('      - run: yarn install --frozen-lockfile');
    }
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

  const actionStep = safeBase
    ? [`      - uses: falsum-dev/falsum@v${version}`, '        with:', `          base: ${JSON.stringify(safeBase)}`]
    : [`      - uses: falsum-dev/falsum@v${version}`];

  return [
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
    '    steps:',
    '      - uses: actions/checkout@v7',
    '        with:',
    '          fetch-depth: 0',
    '',
    ...setupSteps,
    '',
    ...actionStep,
    '',
  ].join('\n');
}

export function runInit(options: InitOptions): InitChange[] {
  const rootDir = resolveRepoRoot(options.cwd);
  const changes: InitChange[] = [];

  if (options.claude) {
    const rel = '.claude/settings.json';
    const full = join(rootDir, rel);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : undefined;
    const command = buildHookCommand('claude-code', options.base);
    const merged = mergeClaudeSettings(existing, command, options.force);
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
    const merged = mergeCursorHooks(existing, command, options.force);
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
      const content = buildGithubWorkflow(rootDir, options.version, options.base);
      const status = exists ? 'updated' : 'created';
      if (!options.dryRun) {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      }
      changes.push({
        file: rel,
        status,
        detail: `${options.dryRun ? 'would ' : ''}${status === 'created' ? 'create' : 'overwrite'} GitHub Actions workflow`,
        ...(options.dryRun ? { preview: content } : {}),
      });
    }
  }

  return changes;
}
