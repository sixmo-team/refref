import { readFileSync } from 'node:fs';
import { admitEvidence, admitRecovery, extract, inspect } from '../../src/transfer/preflight.ts';

function connection(secret: 'source' | 'target' | 'recovery' | 'writer') {
  const role = secret === 'source' || secret === 'target' ? 'reader' : secret;
  const side = secret === 'writer' ? 'target' : secret;
  const url = readFileSync(`/run/secrets/transfer_${secret}`, 'utf8').replace(/\n$/, '');
  if (!new RegExp(`^postgres://transfer_${role}:[a-f0-9]{64}@transfer-${side}:5432/refref_${side}$`).test(url))
    throw new Error('Invalid connection');
  return url;
}

// The owner mounts the independently measured rehearsal evidence read-only.
// Never accept paths, hosts, credentials or admin connections from argv/env.
async function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || (mode !== 'normalize' && mode !== 'inspect' && mode !== 'import' && mode !== 'verify') ||
    process.execArgv.some(arg => arg !== '--experimental-strip-types') ||
    Object.keys(process.env).some(k => /^PG[A-Z]|^DATABASE_URL$|^NODE_OPTIONS$/.test(k))) {
    throw new Error('Invalid runner');
  }
  if (mode === 'normalize') {
    const plan = admitRecovery();
    extract('B');
    extract('F');
    const from = connection('source'), into = connection('recovery');
    const { normalizeFork } = await import('../../dist/transfer/recovery.js');
    const { createDb } = await import('@refref/coredb');
    const source = createDb(from).$client, copy = createDb(into).$client;
    try { console.log(JSON.stringify(await normalizeFork(source, copy, plan))); }
    finally { await Promise.all([source.end(), copy.end()]); }
    return;
  }
  const evidence = admitEvidence();
  for (const root of ['B', 'F', 'U'] as const) extract(root);
  if (![evidence.catalogs.B, evidence.catalogs.F, evidence.catalogs.target].every(x => /^[a-f0-9]{64}$/.test(x ?? '')) ||
    ![evidence.sourceMarker, evidence.targetMarker].every(x => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x)) ||
    evidence.sourceMarker === evidence.targetMarker) throw new Error('Invalid evidence');
  const from = connection('source'), into = connection('target');
  // The driver must not even load before independent supply admission.
  const { createDb } = await import('@refref/coredb');
  const source = createDb(from).$client, target = createDb(into).$client;
  try {
    if (mode === 'inspect') {
      const result = await inspect(source, target, evidence);
      console.log(JSON.stringify(result));
      if (result.blockers.length) process.exitCode = 1;
      return;
    }
    // Dist owns its own admission WeakMap. Validate there as well and refuse a
    // changed evidence file, rather than passing plain JSON as a credential.
    const proof = (await import('../../dist/transfer/preflight.js')).admitEvidence();
    if (JSON.stringify(proof) !== JSON.stringify(evidence)) throw new Error('Evidence changed');
    const { rehearse } = await import('../../dist/transfer/rehearsal.js');
    const result = await rehearse(mode, source, target, proof, () => {
      if (mode !== 'import') throw new Error('Read-only operation');
      return createDb(connection('writer'));
    });
    // Detailed differences are private, never print row IDs or source fields.
    const { blocking, unexplained, newPayments, businessDigest, counts,
      snapshot, targetDigest, instanceDigest, credentialDigest, differences } = result;
    console.log(JSON.stringify({ blocking, unexplained, newPayments, businessDigest, counts,
      snapshot, targetDigest, instanceDigest, credentialDigest, differences }));
    if (blocking || unexplained || newPayments) process.exitCode = 1;
  } finally {
    await Promise.all([source.end(), target.end()]);
  }
}

main().catch(() => {
  console.error('Transfer inspection refused.');
  process.exitCode = 1;
});
