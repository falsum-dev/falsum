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

function buildHookCommand(target: 'claude-code' | 'cursor', base?: string): string {
  const parts = ['npx', '-y', 'falsum', 'hook', target];
  if (base) parts.push('--base', base);
  return parts.join(' ');
}

function mergeClaudeSettings(
  existingRaw: string | undefined,
  command: string,
  force: boolean,
): { status: 'created' | 'updated' | 'unchanged'; content: string } {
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
  for (let i = 0; i < stopList.length; i += 1) {
    const entry = stopList[i];
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) continue;
    const inner = [...entry.hooks];
    for (let j = 0; j < inner.length; j += 1) {
      const h = inner[j];
      if (isPlainObject(h) && typeof h.command === 'string' && h.command.includes('falsum hook claude-code')) {
        alreadyPresent = true;
        if (force && (h.command !== command || h.timeout !== 120 || h.type !== 'command')) {
          inner[j] = { ...h, ...desiredHook };
          stopList[i] = { ...entry, hooks: inner };
          existingUpdated = true;
        }
      }
    }
  }

  if (alreadyPresent && !existingUpdated) {
    return { status: 'unchanged', content: existingRaw ?? '' };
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
): { status: 'created' | 'updated' | 'unchanged'; content: string } {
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
  for (let i = 0; i < stopList.length; i += 1) {
    const h = stopList[i];
    if (isPlainObject(h) && typeof h.command === 'string' && h.command.includes('falsum hook cursor')) {
      alreadyPresent = true;
      if (force && (h.command !== command || h.timeout !== 120 || h.failClosed !== true)) {
        stopList[i] = { ...h, ...desiredHook };
        existingUpdated = true;
      }
    }
  }

  if (alreadyPresent && !existingUpdated) {
    return { status: 'unchanged', content: existingRaw ?? '' };
  }

  if (!alreadyPresent) {
    stopList.push(desiredHook);
  }

  const next = {
    version: typeof root.version === 'number' ? root.version : 1,
    ...root,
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

function buildGithubWorkflow(rootDir: string, version: string, base?: string): string {
  const hasPnpm = existsSync(join(rootDir, 'pnpm-lock.yaml'));
  const hasYarn = existsSync(join(rootDir, 'yarn.lock'));
  const hasBun = existsSync(join(rootDir, 'bun.lock')) || existsSync(join(rootDir, 'bun.lockb'));

  const setupSteps: string[] = [];
  if (hasBun) {
    setupSteps.push(
      '      - uses: oven-sh/setup-bun@v2',
      '      - run: bun install --frozen-lockfile',
    );
  } else if (hasPnpm) {
    setupSteps.push(
      '      - uses: pnpm/action-setup@v4',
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
      "          cache: 'yarn'",
      '      - run: corepack enable',
      '      - run: yarn install --immutable',
    );
  } else {
    setupSteps.push(
      '      - uses: actions/setup-node@v7',
      '        with:',
      "          node-version: '24'",
      "          cache: 'npm'",
      '      - run: npm ci',
    );
  }

  const actionStep = base
    ? [`      - uses: falsum-dev/falsum@v${version}`, '        with:', `          base: ${JSON.stringify(base)}`]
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
    const merged = mergeClaudeSettings(
      existing,
      buildHookCommand('claude-code', options.base),
      options.force,
    );
    if (merged.status !== 'unchanged' && !options.dryRun) {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, merged.content, 'utf8');
    }
    changes.push({
      file: rel,
      status: merged.status,
      detail:
        merged.status === 'unchanged'
          ? 'Claude Code Stop hook already configured'
          : `${options.dryRun ? 'would ' : ''}${merged.status === 'created' ? 'create' : 'merge'} Claude Code Stop hook`,
      ...(options.dryRun && merged.status !== 'unchanged' ? { preview: merged.content } : {}),
    });
  }

  if (options.cursor) {
    const rel = '.cursor/hooks.json';
    const full = join(rootDir, rel);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : undefined;
    const merged = mergeCursorHooks(
      existing,
      buildHookCommand('cursor', options.base),
      options.force,
    );
    if (merged.status !== 'unchanged' && !options.dryRun) {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, merged.content, 'utf8');
    }
    changes.push({
      file: rel,
      status: merged.status,
      detail:
        merged.status === 'unchanged'
          ? 'Cursor stop hook already configured'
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
