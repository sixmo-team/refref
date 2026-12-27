import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { extract, classify, validateFiles, validatePartnerSteps, parseTimeBasis, confirmedZone } from '../packages/referral/src/transfer/preflight.ts';

const cwd = new URL('../', import.meta.url);
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const B = extract('B');
const F = extract('F');
const U = extract('U');

test('approved SHA, complete Git tree, journal order and raw SQL hashes', () => {
  for (const [chain, ref, count] of [[B, '81af934', 3], [F, '3c7a0d0', 8], [U, '3ea17bf', 2]]) {
    assert.equal(chain.sha, git('rev-parse', ref).trim());
    const paths = ['packages/coredb/drizzle'];
    if (chain !== U) paths.push('packages/coredb/src/schema.ts', 'packages/coredb/drizzle.config.ts',
      chain === B ? 'docker-compose.yml' : 'infra/migrate.mjs');
    const entries = git('ls-tree', '-r', chain.sha, ...paths);
    assert.equal(chain.tree, createHash('sha256').update(entries).digest('hex'));
    assert.equal(chain.steps.length, count);
    for (const step of chain.steps) {
      const sql = git('show', `${chain.sha}:packages/coredb/drizzle/${step.tag}.sql`);
      assert.equal(step.hash, createHash('sha256').update(sql).digest('hex'));
    }
  }
  assert.deepEqual(F.steps.slice(0, 3), B.steps);
  assert.equal(Object.keys(B.steps.at(-1).tables).length, 21);
  assert.equal(Object.keys(F.steps.at(-1).tables).length, 24);
  assert.ok(B.steps.at(-1).tables['public.apikey'].columns.user_id);
  assert.ok(F.steps.at(-1).tables['public.apikey'].columns.reference_id);
});

test('a matching target declaration cannot substitute different partner SQL for the admitted release', () => {
  const dir = 'packages/coredb/partner-drizzle';
  const { entries } = JSON.parse(readFileSync(new URL(`${dir}/meta/_journal.json`, cwd)));
  const inputs = {};
  const steps = entries.map(({ tag, when }) => {
    const path = `${dir}/${tag}.sql`;
    const hash = createHash('sha256').update(readFileSync(new URL(path, cwd))).digest('hex');
    inputs[path] = hash;
    return { when, hash };
  });
  validatePartnerSteps(steps, entries, inputs);
  assert.throws(() => validatePartnerSteps(steps, entries.toReversed(), inputs));
  assert.throws(() => validatePartnerSteps(steps.slice(1), entries, inputs));
  assert.throws(() => validatePartnerSteps(steps.slice(0, -1), entries.slice(0, -1), inputs));
  inputs[`${dir}/${entries[1].tag}.sql`] = 'f'.repeat(64);
  assert.throws(() => validatePartnerSteps(steps, entries, inputs));
});

test('B push model and SQL agree on the 21 snapshot tables, columns and declared index names', () => {
  const snapshot = B.steps.at(-1).tables;
  const schema = B.files['packages/coredb/src/schema.ts'];
  const model = [...schema.matchAll(/pgTable\(\s*"(\w+)",([\s\S]*?)\n(?:\}|\))/g)];
  const ddl = B.steps.flatMap(step => [...step.sql.matchAll(/CREATE TABLE "(\w+)"/g)].map(m => `public.${m[1]}`));
  assert.deepEqual(ddl.sort(), Object.keys(snapshot).sort());
  assert.deepEqual(model.map(m => `public.${m[1]}`).sort(), ddl);
  for (const [, name, body] of model) {
    const table = snapshot[`public.${name}`];
    const fields = [...body.matchAll(/\b(?:text|timestamp|boolean|jsonb|numeric|integer|decimal)\("(\w+)"/g)];
    assert.deepEqual(['id', 'created_at', 'updated_at', ...fields.map(m => m[1])], Object.keys(table.columns));
    assert.deepEqual([...body.matchAll(/(?:uniqueIndex|index)\("(\w+)"\)/g)].map(m => m[1]).sort(), Object.keys(table.indexes).sort());
    assert.equal(table.columns.id.primaryKey, true);
  }
});

test('reject modified push schema, config, journal, SQL, metadata and additional migrations', () => {
  assert.throws(() => extract('../F'));
  for (const name of Object.keys(B.files).concat('packages/coredb/drizzle/0003_foreign.sql')) {
    assert.throws(() => validateFiles('B', { ...B.files, [name]: (B.files[name] ?? '') + '\n' }));
  }
});

test('lineage requires both independent catalog evidence and exact ordered rows', () => {
  const rows = F.steps.map(({ hash, when }) => ({ hash, created_at: String(when) }));
  const b = 'b'.repeat(64), f = 'f'.repeat(64), intermediate = '3'.repeat(64);
  const references = { B: b, F: f, 'F:4': intermediate };
  const identify = (journal, digest) => classify(F, journal, digest, references);
  assert.equal(identify(null, b), 'B_PUSH');
  assert.equal(identify([], b), 'UNKNOWN');
  assert.equal(identify(rows.slice(0, 3), b), 'B');
  assert.equal(identify(rows.slice(0, 4), intermediate), 'F:4');
  assert.equal(identify(rows, f), 'F');
  for (const journal of [null, [], [...rows, ...rows], rows.slice(0, 3), rows.toReversed(),
    [{ ...rows[0], created_at: '1' }, ...rows.slice(1)], [{ ...rows[0], hash: U.steps[0].hash }, ...rows.slice(1)]]) {
    assert.equal(identify(journal, f), 'UNKNOWN');
  }
  assert.equal(identify(rows, b), 'UNKNOWN');
  assert.equal(identify(rows, '0'.repeat(64)), 'UNKNOWN');
  assert.equal(classify(F, rows, f, {}), 'UNKNOWN');
});

const source = {
  sourceMarker: '00000000-0000-0000-0000-000000000001', sourceCatalog: 'f'.repeat(64),
  cluster: '1234567890123456789', database: '16420', checkpoint: '875:875:',
};
const observations = [
  ['2025-03-09T06:59:59.999999Z', '2025-03-09T01:59:59.999999'],
  ['2025-03-09T07:00:00.000000Z', '2025-03-09T03:00:00.000000'],
  ['2025-11-02T05:59:59.999999Z', '2025-11-02T01:59:59.999999'],
  ['2025-11-02T06:00:00.000000Z', '2025-11-02T01:00:00.000000'],
  ['2025-07-01T12:00:00.123456Z', '2025-07-01T08:00:00.123456'],
  ['2025-07-01T12:00:00.123457Z', '2025-07-01T08:00:00.123457'],
].map(([utc, local], index) => ({ id: `p09-time-${index}`, utc, local }));
const basis = { ...source, zone: 'America/New_York', observations };
const encode = data => Buffer.from(JSON.stringify(data));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('TIME_BASIS binds the admitted bytes to the actual F snapshot and immutable observations', () => {
  const bytes = encode(basis);
  const proof = parseTimeBasis(bytes, sha256(bytes));
  assert.equal(confirmedZone(proof, source, observations), basis.zone);
  for (const [field, value] of Object.entries({
    sourceMarker: '00000000-0000-0000-0000-000000000002', sourceCatalog: 'e'.repeat(64),
    cluster: '1234567890123456790', database: '16421', checkpoint: '876:876:',
  })) assert.equal(confirmedZone(proof, { ...source, [field]: value }, observations), null);
  assert.equal(confirmedZone(proof, source, observations.slice(1)), null);
  const changed = structuredClone(observations);
  changed[5].local = changed[4].local;
  assert.equal(confirmedZone(proof, source, changed), null);
  assert.throws(() => parseTimeBasis(bytes, undefined));
  assert.throws(() => parseTimeBasis(bytes, 'a'.repeat(64)));
  assert.throws(() => parseTimeBasis(encode({ ...basis, checkpoint: '876:876:' }), sha256(bytes)));
});

test('TIME_BASIS rejects missing or contradictory measurements even with matching artifact hashes', () => {
  const bad = [
    { zone: 'UTC', dstEvidence: 'a'.repeat(64), precisionEvidence: 'b'.repeat(64) },
    { ...basis, observations: [] }, { ...basis, observations: observations.slice(0, 4) },
    { ...basis, zone: 'Invalid/Zone' }, { ...basis, zone: 'UTC' },
  ];
  for (const [index, edit] of [
    [0, { local: '2025-03-09T02:59:59.999999' }], [3, { local: '2025-11-02T02:00:00.000000' }],
    [4, { utc: '2025-07-01T12:00:00.123Z' }], [5, { local: observations[4].local }],
    [5, { id: observations[4].id }],
  ]) {
    const changed = structuredClone(basis);
    Object.assign(changed.observations[index], edit);
    bad.push(changed);
  }
  for (const data of bad) {
    const bytes = encode(data);
    assert.throws(() => parseTimeBasis(bytes, sha256(bytes)));
  }
});

test('TIME_BASIS also requires seasonal controls in a non-DST zone', () => {
  const controls = ['2025-01-01T11:59:59.999999Z', '2025-01-01T12:00:00.000000Z',
    '2025-07-01T11:59:59.999999Z', '2025-07-01T12:00:00.000000Z', observations[4].utc, observations[5].utc]
    .map((utc, index) => ({ id: `p09-time-${index}`, utc, local: utc.slice(0, -1) }));
  const bytes = encode({ ...source, zone: 'UTC', observations: controls });
  assert.equal(confirmedZone(parseTimeBasis(bytes, sha256(bytes)), source, controls), 'UTC');
});

test('CLI refuses unapproved modes and DSN arguments without leaking them', () => {
  const cli = fileURLToPath(new URL('packages/referral/scripts/transfer/main.ts', cwd));
  for (const args of [[], ['normalize'], ['normalize', '--source'], ['import'], ['verify'], ['inspect', 'synthetic-private-value'], ['inspect'], ['restore'],
    ['import', '--force'], ['verify', '--writer'], ['import', 'postgres://synthetic-private-value']]) {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
      cwd, env: { NODE_NO_WARNINGS: '1', PGHOST: 'synthetic-private-value' }, encoding: 'utf8',
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.trim(), 'Transfer inspection refused.');
  }
});
