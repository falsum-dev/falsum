// Enforce minimum Node.js version before importing modules that require Node 22.12+
// (e.g. path.posix.matchesGlob). Fails closed with exit code 2 and protocol-appropriate output.
const parts = process.versions.node.split('.').map(Number);
const major = parts[0] ?? 0;
const minor = parts[1] ?? 0;

if (major < 22 || (major === 22 && minor < 12)) {
  const message = `Falsum requires Node.js >= 22.12.0 (found v${process.versions.node}).`;
  const argv = process.argv.slice(2);
  const isHook = argv[0] === 'hook';
  const isCursor = isHook && argv[1] === 'cursor';
  const isJson = !isHook && argv.includes('--json');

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
  } else {
    console.error('INFRA_ERROR ' + message);
  }
  process.exit(2);
}
