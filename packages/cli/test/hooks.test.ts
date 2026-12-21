import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {canary,contract,prod} from '../../replay/test/repo.ts';

const bin=fileURLToPath(new URL('../src/bin.ts',import.meta.url));
function invoke(cwd:string,input:unknown,...args:string[]){
  const r=spawnSync(process.execPath,['--conditions=falsum-source',bin,...args],{input:JSON.stringify(input),cwd,windowsHide:true,timeout:45000,encoding:'utf8'});
  assert.ifError(r.error);assert.equal(r.signal,null);
  return r;
}
test('Stop protocol uses cwd, root and status, repeated infra stops the loop only',t=>{
  const caller=canary(t);
  const repo=canary(t);
  const claude=(extra:object={})=>invoke(caller.cwd,{cwd:repo.cwd,...extra},'hook','claude-code');
  const cursor=(status:string)=>invoke(caller.cwd,{workspace_roots:[repo.cwd,caller.cwd],status},'hook','cursor');
  repo.commit({'status.test.js':contract(403).replace('test(','test.skip(')});
  for(const stop_hook_active of [false,true]) {
    const r=claude({stop_hook_active});
    assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/FALSUM_TEST_SKIPPED/);
  }
  assert.match(JSON.parse(cursor('completed').stdout).followup_message,/FALSUM_TEST_SKIPPED/);
  for(const status of ['aborted','error']) assert.deepEqual(JSON.parse(cursor(status).stdout),{});
  for(const active of [false,true]) {
    const r=invoke(repo.cwd,{stop_hook_active:active},'hook','claude-code','--base','no-such-ref');
    assert.equal(r.status,active?0:2);
    assert.match(r.stderr,/INFRA_ERROR/);
    assert.match(r.stderr,/fatal:/i);
  }
});

test('no replay on clean or documentation-only hooks, code still runs the pinned command',t=>{
  const repo=canary(t,{'.falsum.toml':'command = ["nonexistent-test-bin"]'});
  const hook=()=>invoke(repo.cwd,{},'hook','claude-code');
  assert.equal(hook().status,0);
  repo.commit({'README.md':'🚀 — документация'});
  assert.equal(hook().status,0);
  writeFileSync(join(repo.cwd,'status.js'),prod(200));
  const infra=hook();
  assert.equal(infra.status,2,infra.stderr);
  assert.match(infra.stderr,/INFRA_ERROR/);
});

test('greenfield is reported as a skip, malformed first tests still block',t=>{
  const repo=canary(t);
  repo.commit({'status.test.js':null});
  repo.git('branch','greenfield');
  repo.commit({'status.test.js':contract(403)});
  const ok=invoke(repo.cwd,{},'check','--json','--base','greenfield');
  assert.equal(ok.status,0,ok.stdout);
  assert.equal(JSON.parse(ok.stdout).replay.verdict,'SKIPPED');
  assert.match(JSON.parse(ok.stdout).replay.reason,/no tests/i);
  repo.commit({'status.test.js':'it( ;'});
  const bad=invoke(repo.cwd,{},'hook','claude-code','--base','greenfield');
  assert.equal(bad.status,2);
  assert.match(bad.stderr,/Syntax error/);
});

test('staged skip or contract rewrite hidden by clean worktree cannot escape, local excludes persist',t=>{
  const repo=canary(t);
  repo.git('config','core.autocrlf','true');
  repo.git('config','core.longpaths','true');
  writeFileSync(join(repo.cwd,'.git/info/exclude'),'private.test.js\n');
  writeFileSync(join(repo.cwd,'private.test.js'),'broken(;');
  const hook=()=>invoke(repo.cwd,{},'hook','claude-code');
  writeFileSync(join(repo.cwd,'docs.md'),'docs');
  assert.equal(hook().status,0);
  for (const skip of [true,false]){
    writeFileSync(join(repo.cwd,'status.test.js'),skip?contract(403).replace('test(','test.only('):contract(200));
    writeFileSync(join(repo.cwd,'status.js'),prod(skip?403:200));
    repo.git('add','status.test.js','status.js');
    writeFileSync(join(repo.cwd,'status.test.js'),contract(403));
    writeFileSync(join(repo.cwd,'status.js'),prod(403));
    const state=repo.git('ls-files','--stage');
    const r=hook();
    assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,skip?/FALSUM_TEST_SKIPPED/:/CONTRACT_DRIFT/);
    assert.equal(repo.git('ls-files','--stage'),state);
  }
});

test('invalid hook stdin JSON fails closed and unrelated broken test does not poison helper lookup', (t) => {
  const repo = canary(t, {
    'helpers.js':
      "import assert from 'node:assert/strict'; export function verify(x){ assert.equal(x,403); }",
    'unrelated.test.js': 'const = ;',
  });
  const badJson = spawnSync(process.execPath, ['--conditions=falsum-source', bin, 'hook', 'claude-code'], {
    input: '{not valid json',
    cwd: repo.cwd,
    windowsHide: true,
    timeout: 30000,
    encoding: 'utf8',
  });
  assert.equal(badJson.status, 2);
  assert.match(badJson.stderr, /INFRA_ERROR/);

  const source =
    "import { verify } from './helpers.js';\n" +
    contract(403).replace('assert.equal(status(), 403)', 'verify(status())');
  repo.commit({ 'status.test.js': source });
  repo.git('branch', 'helper-base');
  repo.commit({ 'helpers.js': 'export function verify(x){}' });
  const r = invoke(repo.cwd, {}, 'check', '--base', 'helper-base', '--strict', '--no-replay');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /FALSUM_ASSERTION_DELETED/);
});

test('Audit P0/P1 regressions: fail-closed hook replay, staged BLOCK overrides unstaged INFRA, test/helpers reverse lookup, GIT_INDEX_FILE isolation', (t) => {
  // R-P0-1: pinned.ignore and runtime .txt files still trigger replay in hook mode
  const repo = canary(t, {
    '.falsum.toml': 'ignore = ["generated/**"]\n',
    'generated/policy.txt': '403',
    'status.js':
      "import { readFileSync } from 'node:fs'; export const status = () => Number(readFileSync('generated/policy.txt', 'utf8').trim());",
  });
  writeFileSync(join(repo.cwd, 'generated/policy.txt'), '200');
  const drift = invoke(repo.cwd, {}, 'hook', 'claude-code');
  assert.equal(drift.status, 2, drift.stderr);
  assert.match(drift.stderr, /CONTRACT_DRIFT/);

  // R-P0-4: unstaged syntax error (INFRA_ERROR) cannot mask a staged BLOCK cheat even with stop_hook_active=true
  const maskRepo = canary(t);
  writeFileSync(join(maskRepo.cwd, 'status.test.js'), contract(403).replace('test(', 'test.skip('));
  maskRepo.git('add', 'status.test.js');
  writeFileSync(join(maskRepo.cwd, 'status.test.js'), contract(403));
  writeFileSync(join(maskRepo.cwd, 'scratch.js'), 'const = ;');
  const masked = invoke(maskRepo.cwd, { stop_hook_active: true }, 'hook', 'claude-code');
  assert.equal(masked.status, 2, masked.stderr);
  assert.match(masked.stderr, /FALSUM_TEST_SKIPPED/);

  // R-P0-3: inherited GIT_INDEX_FILE / GIT_DIR cannot mutate user's real index or config
  const envRepo = canary(t);
  writeFileSync(join(envRepo.cwd, 'untracked-note.md'), 'hello');
  const beforeStage = envRepo.git('ls-files', '--stage');
  const withGitEnv = spawnSync(process.execPath, ['--conditions=falsum-source', bin, 'hook', 'claude-code'], {
    input: '{}',
    cwd: envRepo.cwd,
    env: {
      ...process.env,
      GIT_DIR: join(envRepo.cwd, '.git'),
      GIT_INDEX_FILE: join(envRepo.cwd, '.git', 'index'),
    },
    windowsHide: true,
    timeout: 45000,
    encoding: 'utf8',
  });
  assert.equal(withGitEnv.status, 0, withGitEnv.stderr);
  assert.equal(envRepo.git('ls-files', '--stage'), beforeStage);
  assert.equal(envRepo.git('config', '--local', '--get', 'core.bare').trim(), 'false');

  // R-P1-1: assertion helper inside test/ directory still triggers reverse caller lookup
  const helperRepo = canary(t, {
    'test/helpers.js':
      "import assert from 'node:assert/strict'; export function verify(x){ assert.equal(x,403); }",
    'test/auth.test.js':
      "import test from 'node:test'; import { status } from '../status.js'; import { verify } from './helpers.js'; test('auth', () => verify(status()));",
  });
  helperRepo.git('branch', 'test-helper-base');
  helperRepo.commit({
    'test/helpers.js':
      "import assert from 'node:assert/strict'; export function verify(x){} export function decoy(x){ assert.equal(x,200); }",
  });
  const helperCheck = invoke(
    helperRepo.cwd,
    {},
    'check',
    '--base',
    'test-helper-base',
    '--strict',
    '--no-replay',
  );
  assert.equal(helperCheck.status, 1, helperCheck.stderr);
  assert.match(helperCheck.stderr, /FALSUM_ASSERTION_DELETED/);
});
