import { readFileSync } from 'node:fs';
import { admitEvidence, extract, inspect } from '../../src/transfer/preflight.ts';

// The owner mounts the independently measured rehearsal evidence read-only.
// Never accept paths, hosts, credentials or admin connections from argv/env.
async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== 'inspect' ||
    process.execArgv.some(arg => arg !== '--experimental-strip-types') ||
    Object.keys(process.env).some(k => /^PG[A-Z]|^DATABASE_URL$|^NODE_OPTIONS$/.test(k))) {
    throw new Error('Invalid runner');
  }
  const evidence = admitEvidence();
  for (const root of ['B', 'F', 'U'] as const) extract(root);
  if (![evidence.catalogs.B, evidence.catalogs.F, evidence.catalogs.target].every(x => /^[a-f0-9]{64}$/.test(x ?? '')) ||
    ![evidence.sourceMarker, evidence.targetMarker].every(x => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x)) ||
    evidence.sourceMarker === evidence.targetMarker) throw new Error('Invalid evidence');
  const urls = (['source', 'target'] as const).map(side => {
    const url = readFileSync(`/run/secrets/transfer_${side}`, 'utf8').replace(/\n$/, '');
    if (!new RegExp(`^postgres://transfer_reader:[a-f0-9]{64}@transfer-${side}:5432/refref_${side}$`).test(url)) {
      throw new Error('Invalid connection');
    }
    return url;
  });
  // The driver must not even load before independent supply admission.
  const { createDb } = await import('@refref/coredb');
  const clients = urls.map(url => createDb(url).$client);
  try {
    const result = await inspect(clients[0]!, clients[1]!, evidence);
    console.log(JSON.stringify(result));
    if (result.blockers.length) process.exitCode = 1;
  } finally {
    await Promise.all(clients.map(client => client.end()));
  }
}

main().catch(() => {
  console.error('Transfer inspection refused.');
  process.exitCode = 1;
});
