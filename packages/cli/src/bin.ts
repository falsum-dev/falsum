#!/usr/bin/env node
// Enforce minimum Node.js version BEFORE dynamically importing the CLI modules
// so static ESM linking on Node < 22.12 cannot crash ahead of the guard.
const parts = process.versions.node.split('.').map(Number);
const major = parts[0] ?? 0;
const minor = parts[1] ?? 0;

if (major < 22 || (major === 22 && minor < 12)) {
  const message = `Falsum requires Node.js >= 22.12.0 (found v${process.versions.node}).`;
  const argv = process.argv.slice(2);
  const isHook = argv[0] === 'hook';
  const isCursor = isHook && argv[1] === 'cursor';
  const fmtIdx = argv.indexOf('--format');
  const fmtVal =
    fmtIdx >= 0
      ? argv[fmtIdx + 1]
      : argv.find((a) => a.startsWith('--format='))?.slice('--format='.length);
  const isJson = !isHook && (argv.includes('--json') || fmtVal === 'json');
  const isGitHub = !isHook && !isJson && fmtVal === 'github';

  if (isCursor) {
    console.log(JSON.stringify({ followup_message: 'INFRA_ERROR ' + message }));
    process.exit(0);
  }
  if (isJson) {
    console.log(
      JSON.stringify({
        schemaVersion: 'falsum.receipt.v1',
        verdict: 'INFRA_ERROR',
        findings: [],
        errors: [message],
      }),
    );
  } else if (isGitHub) {
    console.log(`::error title=Falsum%3A INFRA_ERROR::${message}`);
  } else {
    console.error('INFRA_ERROR ' + message);
  }
  process.exit(2);
}

await import('./main.ts');
