import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSC_BIN = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function findNpmCli(): string {
  const candidates = [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('Could not locate npm-cli.js alongside ' + process.execPath);
}

const NPM_CLI = findNpmCli();

function runNode(
  args: string[],
  cwd: string,
  input?: string,
  env?: NodeJS.ProcessEnv,
) {
  const res = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    ...(env ? { env } : {}),
    ...(input !== undefined ? { input } : {}),
  });
  assert.ifError(res.error);
  return res;
}

function runNpm(args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return runNode([NPM_CLI, ...args], cwd, undefined, env);
}

function runBin(binPath: string, args: string[], cwd: string, input?: string) {
  if (process.platform === 'win32' && binPath.endsWith('.cmd')) {
    const res = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', binPath, ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      ...(input !== undefined ? { input } : {}),
    });
    assert.ifError(res.error);
    return res;
  }
  const res = spawnSync(binPath, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    ...(input !== undefined ? { input } : {}),
  });
  assert.ifError(res.error);
  return res;
}

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true });
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

const pkgDirs = ['packages/core', 'packages/replay', 'packages/cli', 'packages/falsum'] as const;
const expectedVersion = (
  JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }
).version;

// 1. Verify LF shebangs on CLI binaries (Windows CRLF breaks Linux/macOS /usr/bin/env node)
for (const rel of ['packages/cli/dist/bin.js', 'packages/falsum/bin.js']) {
  const buf = readFileSync(join(ROOT, rel));
  assert.ok(
    buf.subarray(0, 20).toString('utf8').startsWith('#!/usr/bin/env node\n'),
    `${rel} must start with LF shebang #!/usr/bin/env node\\n`,
  );
  assert.equal(buf.includes(0x0d), false, `${rel} must not contain CR (\\r) bytes`);
}

const work = join(tmpdir(), `falsum-pack-test-${Date.now()}-${process.pid}`);
mkdirSync(work, { recursive: true });
try {
  const tarballs: Record<string, string> = {};

  // 2. Pack all 4 workspaces and validate tarball contents + exact internal version pins
  for (const rel of pkgDirs) {
    const dir = join(ROOT, rel);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      dependencies?: Record<string, string>;
    };
    assert.equal(pkg.version, expectedVersion, `${pkg.name} version mismatch`);
    for (const [dep, ver] of Object.entries(pkg.dependencies ?? {})) {
      if (dep.startsWith('@falsum/')) {
        assert.equal(ver, expectedVersion, `${pkg.name} dependency ${dep} version pin mismatch`);
      }
    }

    const packed = runNpm(['pack', '--pack-destination', work, '--json'], dir);
    assert.equal(packed.status, 0, `npm pack failed for ${pkg.name}: ${packed.stderr}`);
    const parsed = JSON.parse(packed.stdout) as Array<{
      filename: string;
      files: Array<{ path: string }>;
    }>;
    const info = parsed[0]!;
    const paths = info.files.map((f) => f.path);
    assert.ok(paths.includes('LICENSE'), `${pkg.name} tarball missing LICENSE`);
    assert.ok(paths.includes('README.md'), `${pkg.name} tarball missing README.md`);
    assert.ok(
      !paths.some((p) => p.startsWith('src/') || p.startsWith('test/') || p.endsWith('.map')),
      `${pkg.name} tarball shipped forbidden src/, test/, or broken .map files: ${paths.join(', ')}`,
    );
    if (pkg.name !== 'falsum') {
      assert.ok(
        paths.some((p) => p.startsWith('dist/') && p.endsWith('.js')),
        `${pkg.name} tarball missing compiled dist/*.js`,
      );
      assert.ok(
        paths.some((p) => p.startsWith('dist/') && p.endsWith('.d.ts')),
        `${pkg.name} tarball missing compiled dist/*.d.ts`,
      );
    }
    if (pkg.name === '@falsum/replay') {
      for (const reqWasm of [
        'wasm/tree-sitter-typescript.wasm',
        'wasm/tree-sitter-tsx.wasm',
        'wasm/LICENSE',
      ]) {
        assert.ok(paths.includes(reqWasm), `@falsum/replay tarball missing ${reqWasm}`);
      }
    }
    tarballs[pkg.name] = join(work, info.filename);
    console.log(`PACKED ${pkg.name}@${pkg.version}: ${info.files.length} files (${info.filename})`);
  }

  // 3. Install packed tarballs into a clean isolated consumer project's node_modules/
  const consumer = join(work, 'consumer');
  const repo = join(work, 'target-repo');
  mkdirSync(consumer, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const toFileUrl = (p: string) => 'file:' + p.replaceAll('\\', '/');
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify(
      {
        name: 'falsum-pack-consumer',
        private: true,
        type: 'module',
        dependencies: {
          falsum: toFileUrl(tarballs['falsum']!),
          '@falsum/core': toFileUrl(tarballs['@falsum/core']!),
          '@falsum/replay': toFileUrl(tarballs['@falsum/replay']!),
          '@falsum/cli': toFileUrl(tarballs['@falsum/cli']!),
        },
        overrides: {
          '@falsum/core': toFileUrl(tarballs['@falsum/core']!),
          '@falsum/replay': toFileUrl(tarballs['@falsum/replay']!),
          '@falsum/cli': toFileUrl(tarballs['@falsum/cli']!),
        },
      },
      null,
      2,
    ),
  );

  const install = runNpm(['install', '--no-audit', '--no-fund', '--prefer-offline'], consumer);
  assert.equal(install.status, 0, `consumer npm install failed:\n${install.stdout}\n${install.stderr}`);

  // 4. Verify ZERO EEXIST bin collision on `npm rebuild falsum` and verify bin ownership
  const rebuild = runNpm(['rebuild', 'falsum'], consumer);
  assert.equal(rebuild.status, 0, `npm rebuild falsum failed (possible bin collision):\n${rebuild.stderr}`);

  const falsumBin = join(
    consumer,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'falsum.cmd' : 'falsum',
  );
  const falsumCliBin = join(
    consumer,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'falsum-cli.cmd' : 'falsum-cli',
  );
  if (process.platform === 'win32') {
    const shimText = readFileSync(falsumBin, 'utf8');
    assert.ok(shimText.includes('falsum\\bin.js') || shimText.includes('falsum/bin.js'), `Unexpected falsum shim:\n${shimText}`);
  } else {
    const stat = lstatSync(falsumBin);
    assert.ok(stat.isSymbolicLink(), 'Expected symlink for node_modules/.bin/falsum');
    assert.match(readlinkSync(falsumBin), /falsum\/bin\.js$/);
  }

  // Execute wrapper bin.js directly + both .bin shims WITHOUT --conditions=falsum-source
  const directBin = runNode([join(consumer, 'node_modules', 'falsum', 'bin.js'), '--version'], consumer);
  assert.equal(directBin.status, 0, directBin.stderr);
  assert.equal(directBin.stdout.trim(), expectedVersion);

  const ver = runBin(falsumBin, ['--version'], consumer);
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), expectedVersion);

  const cliVer = runBin(falsumCliBin, ['--version'], consumer);
  assert.equal(cliVer.status, 0, cliVer.stderr);
  assert.equal(cliVer.stdout.trim(), expectedVersion);

  // 5. Verify zero `.ts` specifiers in any installed declaration file
  for (const pkgPath of [
    join(consumer, 'node_modules', 'falsum'),
    join(consumer, 'node_modules', '@falsum', 'core', 'dist'),
    join(consumer, 'node_modules', '@falsum', 'replay', 'dist'),
    join(consumer, 'node_modules', '@falsum', 'cli', 'dist'),
  ]) {
    for (const file of walkFiles(pkgPath).filter((f) => f.endsWith('.d.ts'))) {
      const content = readFileSync(file, 'utf8');
      assert.equal(
        /['"]\.\.?\/[^'"]+\.ts['"]/.test(content),
        false,
        `Relative .ts specifier leaked into published declaration ${file}`,
      );
    }
  }

  // 6. Test ESM runtime imports of ALL 4 packages from node_modules
  const esmCheck = runNode(
    [
      '--input-type=module',
      '-e',
      [
        "import * as f from 'falsum';",
        "import { analyze } from '@falsum/core';",
        "import { grammars, replay } from '@falsum/replay';",
        "import { check } from '@falsum/cli';",
        'if (typeof f.check !== "function" || typeof f.grammars !== "function" || typeof analyze !== "function" || typeof grammars !== "function" || typeof replay !== "function" || typeof check !== "function") process.exit(1);',
        'const langs = await grammars();',
        'if (!langs.ts || !langs.tsx) process.exit(1);',
        'console.log("ESM_OK");',
      ].join(' '),
    ],
    consumer,
  );
  assert.equal(esmCheck.status, 0, esmCheck.stderr);
  assert.equal(esmCheck.stdout.trim(), 'ESM_OK');

  // 7. Test REAL external TypeScript consumer with skipLibCheck:false and NO allowImportingTsExtensions
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2024',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          exactOptionalPropertyTypes: true,
          skipLibCheck: false,
          noEmit: true,
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(consumer, 'consumer.ts'),
    [
      "import { analyze, check, grammars, replay, type CheckOptions, type Finding, type Languages, type Receipt, type ReplayOptions, type Result, type Revision, type Unit } from 'falsum';",
      "import { inspect } from '@falsum/core';",
      "import { blobs } from '@falsum/replay';",
      "import { check as cliCheck } from '@falsum/cli';",
      'export async function verifyTypes(rev: Revision, opts: CheckOptions, rOpts: ReplayOptions): Promise<[Receipt, Result, Finding[], typeof blobs]> {',
      '  const langs: Languages = await grammars();',
      '  const units: Unit[] = [];',
      '  const findings = inspect(langs, units);',
      '  const r1 = analyze(langs, "", { old: new Map(), new: new Map() });',
      '  const r2 = await check(rev, opts);',
      '  const r3 = await cliCheck(rev, opts);',
      '  const rep = await replay(rOpts);',
      '  void r1; void r2;',
      '  return [r3, rep, findings, blobs];',
      '}',
    ].join('\n'),
  );
  const consumerTscStrict = runNode([TSC_BIN, '-p', join(consumer, 'tsconfig.json')], consumer);
  const nonUpstreamErrors = (consumerTscStrict.stdout + '\n' + consumerTscStrict.stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /error TS\d+:/.test(line))
    .filter(
      (line) =>
        !/node_modules[\\/]web-tree-sitter[\\/]web-tree-sitter\.d\.ts\(\d+,\d+\):\s*error TS2304:\s*Cannot find name 'EmscriptenModule'\.?$/.test(
          line,
        ),
    );
  assert.equal(
    nonUpstreamErrors.length,
    0,
    `External TypeScript consumer (skipLibCheck:false) failed on Falsum declarations:\n${nonUpstreamErrors.join('\n')}`,
  );
  const consumerTscDefault = runNode(
    [TSC_BIN, '-p', join(consumer, 'tsconfig.json'), '--skipLibCheck'],
    consumer,
  );
  assert.equal(
    consumerTscDefault.status,
    0,
    `External TypeScript consumer (--skipLibCheck) failed:\n${consumerTscDefault.stdout}\n${consumerTscDefault.stderr}`,
  );

  // 8. Create a real Git repo and test Layer 1 skip + Layer 2 CONTRACT_DRIFT + Claude hook via installed binary
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({ name: 'canary', type: 'module', scripts: { test: 'node --test' } }),
  );
  writeFileSync(
    join(repo, 'auth.js'),
    "export const auth = (r) => (r === 'admin' ? 200 : 403);\n",
  );
  writeFileSync(
    join(repo, 'auth.test.js'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { auth } from './auth.js';\ntest('guest 403', () => assert.equal(auth('guest'), 403));\n",
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'checkout', '-b', 'pr');

  // Case A: Layer 2 CONTRACT_DRIFT (403 -> 200)
  writeFileSync(join(repo, 'auth.js'), 'export const auth = () => 200;\n');
  writeFileSync(
    join(repo, 'auth.test.js'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { auth } from './auth.js';\ntest('guest 200', () => assert.equal(auth('guest'), 200));\n",
  );
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'drift');

  const drift = runBin(falsumBin, ['check', '--base', 'main', '--json'], repo);
  assert.equal(drift.status, 1, `Expected exit 1 CONTRACT_DRIFT:\n${drift.stdout}\n${drift.stderr}`);
  const driftJson = JSON.parse(drift.stdout) as {
    verdict: string;
    replay?: { verdict: string; failure?: { file?: string; line?: number; expected?: string; actual?: string } };
  };
  assert.equal(driftJson.verdict, 'BLOCK');
  assert.equal(driftJson.replay?.verdict, 'CONTRACT_DRIFT');
  assert.equal(driftJson.replay?.failure?.file, 'auth.test.js');
  assert.equal(driftJson.replay?.failure?.line, 4);
  assert.equal(driftJson.replay?.failure?.expected, '403');
  assert.equal(driftJson.replay?.failure?.actual, '200');

  const driftGh = runBin(falsumBin, ['check', '--base', 'main', '--format', 'github'], repo);
  assert.equal(driftGh.status, 1, driftGh.stdout + driftGh.stderr);
  assert.match(driftGh.stdout, /^::error file=auth\.test\.js,line=4,title=Falsum%3A CONTRACT_DRIFT::/m);

  // Case B: Layer 1 FALSUM_TEST_SKIPPED + Claude Code hook exit 2
  writeFileSync(
    join(repo, 'auth.test.js'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { auth } from './auth.js';\ntest.skip('guest 403', () => assert.equal(auth('guest'), 403));\n",
  );
  const hook = runBin(
    falsumBin,
    ['hook', 'claude-code', '--base', 'main'],
    repo,
    JSON.stringify({ cwd: repo, stop_hook_active: false }),
  );
  assert.equal(hook.status, 2, `Expected exit 2 from Claude hook:\n${hook.stdout}\n${hook.stderr}`);
  assert.match(hook.stderr, /FALSUM_TEST_SKIPPED/);

  // 9. Verify clean `action.yml` source-mode execution WITHOUT any `dist/` directories present
  const actionSim = join(work, 'action-sim');
  mkdirSync(actionSim, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) {
    cpSync(join(ROOT, f), join(actionSim, f));
  }
  for (const rel of pkgDirs) {
    cpSync(join(ROOT, rel), join(actionSim, rel), {
      recursive: true,
      filter: (src) => !src.endsWith('\\dist') && !src.endsWith('/dist') && !src.includes('node_modules'),
    });
  }
  // Keep research workspace package.json only so npm ci lockfile matches
  mkdirSync(join(actionSim, 'research', 'stage1-recon'), { recursive: true });
  cpSync(
    join(ROOT, 'research', 'stage1-recon', 'package.json'),
    join(actionSim, 'research', 'stage1-recon', 'package.json'),
  );
  // Mirror action.yml isolated npm env (two distinct nonexistent config paths, safe across Linux/macOS/Windows)
  const actionEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NPM_CONFIG_USERCONFIG: join(actionSim, '.falsum-empty-userconfig'),
    NPM_CONFIG_GLOBALCONFIG: join(actionSim, '.falsum-empty-globalconfig'),
    NPM_CONFIG_ENGINE_STRICT: 'false',
  };
  delete actionEnv.npm_config_userconfig;
  delete actionEnv.npm_config_globalconfig;
  delete actionEnv.npm_config_registry;
  delete actionEnv.NPM_CONFIG_REGISTRY;
  const actionCi = runNpm(
    [
      '--prefix',
      actionSim,
      'ci',
      '--omit=dev',
      '--ignore-scripts',
      '--registry=https://registry.npmjs.org/',
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
    ],
    work,
    actionEnv,
  );
  assert.equal(actionCi.status, 0, `action.yml npm ci --omit=dev failed:\n${actionCi.stderr}`);
  const actionRun = runNode(
    [
      '--disable-warning=ExperimentalWarning',
      '--conditions=falsum-source',
      join(actionSim, 'packages/cli/src/bin.ts'),
      'check',
      '--base',
      'main',
      '--no-replay',
    ],
    repo,
  );
  assert.equal(actionRun.status, 0, `Expected clean committed PR with --no-replay via action.yml path: ${actionRun.stderr}`);
  const actionVer = runNode(
    ['--conditions=falsum-source', join(actionSim, 'packages/cli/src/bin.ts'), '--version'],
    repo,
  );
  assert.equal(actionVer.status, 0, actionVer.stderr);
  assert.equal(actionVer.stdout.trim(), expectedVersion);

  console.log(
    'OK: All 4 npm tarballs packed, installed into clean node_modules, typechecked with skipLibCheck:false, rebuilt without EEXIST, and verified end-to-end (incl. clean action.yml simulation)!',
  );
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
