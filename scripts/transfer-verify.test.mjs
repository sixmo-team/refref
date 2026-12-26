import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';

// Load the real input modules before any workspace build; Node cannot
// resolve TypeScript's emitted .js names from a source-only runner.
const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier.replace(/^\.\/(finance|identity-mapping|history-mapping)\.js$/, './$1.ts'), context);
} });
const { compareRehearsals, computeSourceDigest, reconcileReceipts, sourceHasher } =
  await import('../packages/referral/src/transfer/verify.ts');
hooks.deregister();

const snapshot = 'a'.repeat(64);
const table = 'public.reward';
const counts = { [table]: '2', 'public.session': '0' };
const row = (id, amount) => ({ table, id, values: { id, amount, metadata: null, created_at: '2025-01-01 01:23:45.000001' } });
const rows = [row('a', '90071992547409.91'), row('b', '-1.00')];

function digest(page) {
  const h = sourceHasher(counts);
  for (const record of page) h.add(record);
  return h.digest();
}

test('same source fingerprint across pages and column order, including empty tables', async () => {
  async function* read(name) {
    if (name === table) for (const record of rows) {
      yield [{ ...record, values: Object.fromEntries(Object.entries(record.values).reverse()) }];
    }
  }
  assert.equal(await computeSourceDigest(read, counts), digest(rows));
  assert.notEqual(await computeSourceDigest(read, { [table]: '2' }), digest(rows));
  assert.throws(() => digest(rows.slice(1)));
  assert.throws(() => digest([rows[0], rows[0]]));
  assert.throws(() => digest([rows[0], { ...rows[1], table: 'public.payout' }]));
});

test('compensated minor drift, microseconds, SQL NULL and missing columns are not checkpoint equivalents', () => {
  const original = digest(rows);
  assert.notEqual(original, digest([row('a', '90071992547409.92'), row('b', '-1.01')]));
  for (const mutation of [{ metadata: 'null' }, { created_at: '2025-01-01 01:23:45.000002' }]) {
    assert.notEqual(original, digest([{ ...rows[0], values: { ...rows[0].values, ...mutation } }, rows[1]]));
  }
  const changed = structuredClone(rows);
  delete changed[0].values.metadata;
  assert.notEqual(original, digest(changed));
});

test('a count match cannot conceal a missing PK, changed disposition, detail, quarantine or foreign journal', () => {
  const expected = rows.map(({ id }) => ({ id, disposition: 'imported', detail: { archiveRef: 'owner-private', targetId: id } }));
  const journal = expected.map(({ id, disposition, detail }) => ({ source_table: table, source_id: id, snapshot, disposition, detail }));
  assert.deepEqual(reconcileReceipts(snapshot, table, expected, journal.toReversed()),
    { imported: 2, reissued: 0, revoked: 0, archived: 0, quarantined: 0 });
  for (const change of [{ source_id: 'a' }, { source_id: 'other' }, { disposition: 'revoked' }, { disposition: 'quarantined' },
    { snapshot: 'e'.repeat(64) }, { source_table: 'public.user' }, { detail: { archiveRef: 'owner-private', targetId: 'other' } }]) {
    assert.throws(() => reconcileReceipts(snapshot, table, expected, [journal[0], { ...journal[1], ...change }]),
      error => !/owner-private|other/.test(error.message));
  }
  assert.throws(() => reconcileReceipts(snapshot, table, expected, [journal[0]]));
});

test('replay requires independent instances and rotated credentials; restore requires the original exact checkpoint', () => {
  const tables = ['account', 'apikey', 'event', 'event_definition', 'invitation', 'org', 'org_user', 'participant',
    'payout', 'product', 'product_secret', 'product_user', 'program', 'program_acceptance', 'program_terms',
    'program_user', 'refcode', 'referral', 'reflink', 'reward', 'reward_rule', 'session', 'user', 'verification'];
  const first = { snapshot, businessDigest: 'b'.repeat(64), instanceDigest: '1'.repeat(64), targetDigest: '2'.repeat(64),
    credentialDigest: '3'.repeat(64), blocking: 0, unexplained: 0, differences: [], newPayments: 0,
    counts: Object.fromEntries(tables.map(name => [`public.${name}`, {
      imported: name === 'product' ? 1 : 0, reissued: 0, revoked: 0, archived: 0, quarantined: 0,
    }])) };
  const repeat = { ...first, instanceDigest: '4'.repeat(64), targetDigest: '5'.repeat(64), credentialDigest: '6'.repeat(64) };
  const restored = { ...first, instanceDigest: '7'.repeat(64) };
  assert.equal(compareRehearsals(first, repeat, restored), first.businessDigest);
  for (const change of [{ snapshot: repeat.instanceDigest }, { instanceDigest: first.instanceDigest }, { newPayments: 1 },
    { credentialDigest: first.credentialDigest }, { unexplained: 1 }, { blocking: 1 }, { differences: [{ type: 'money' }] },
    { businessDigest: '8'.repeat(64) }, { counts: {} }]) {
    assert.throws(() => compareRehearsals(first, { ...repeat, ...change }, restored));
  }
  assert.throws(() => compareRehearsals(first, repeat, { ...restored, targetDigest: repeat.targetDigest }));
  assert.throws(() => compareRehearsals(first, repeat, first));
  const blocked = structuredClone(first.counts);
  blocked['public.reward'].quarantined = 1;
  const renamed = structuredClone(first.counts);
  renamed['public.foreign'] = renamed['public.product'];
  delete renamed['public.product'];
  for (const invalid of [{}, blocked, renamed]) {
    assert.throws(() => compareRehearsals(...[first, repeat, restored].map(run => ({ ...run, counts: invalid }))));
  }
});
