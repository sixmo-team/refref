import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { extract } from '../packages/referral/src/transfer/preflight.ts';
import { checkRehearsal } from './cutover.mjs';

// Disposable test identity. No admission files, database credentials or usable lease.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const bytes = value => Buffer.from(JSON.stringify(value));
const digest = value => createHash('sha256').update(value).digest('hex');
const candidate = { revision: 'I', commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
const admission = digest('product-r');
function evidence() {
  const counts = Object.fromEntries(Object.keys(extract('F').steps.at(-1).tables).map(table => [table,
    { imported: 1, reissued: 0, revoked: 0, archived: 0, quarantined: 0 }]));
  const plan = { ...candidate, profile: 'R', admission, purpose: 'isolated-rehearsal',
    rtoMs: 200, rpoMs: 20, snapshot: digest('F'), runs: [] };
  const recovery = { runs: [] };
  const health = () => ({ writableClusters: 1, workers: 1, activeRoutes: 1, peakWriters: 1, peakWorkers: 1,
    unknownCallbacks: 0, duplicateCharges: 0, unexplained: 0, absoluteDriftMinor: '0', staleKeyAccepts: 0,
    crossTenantReads: 0, unexpectedEgress: 0, ready: true });
  for (const id of ['one', 'two']) {
    const transfer = { counts: structuredClone(counts), snapshot: plan.snapshot, blocking: 0, unexplained: 0,
      differences: [], newPayments: 0, instanceDigest: digest(`cluster-${id}`), targetDigest: digest(`db-${id}`),
      credentialDigest: digest(`credentials-${id}`), businessDigest: digest('business') };
    const callback = digest(`payment-${id}`), accepted = digest(`received-${id}`);
    const freeze = { writers: 0, inFlight: 0, workers: 0, forwarded: 0, checkoutOpen: false, bankInboxDurable: true,
      checkpoint: digest('freeze'), backup: digest(`backup-${id}`), received: [callback, accepted] };
    const stage = { ...health(), writableAt: 20, readyAt: 15, frozenAt: 10, reconciledAt: 25, payoutsAt: 26,
      processingUnverified: 0, fsync: true, serverMajor: 16 };
    plan.runs.push({ transfer, freeze, stage });
    const outcome = (writer, writes, effects) => ({ ...health(), writer, newObligations: writes, externalEffects: effects,
      failedAt: 100, recoveredAt: 300, recoveredThrough: 80, alreadyApplied: [accepted], replayed: [callback],
      reconciled: [callback, accepted], reissued: true });
    recovery.runs.push({ instanceDigest: transfer.instanceDigest, before: outcome('F', 0, 0),
      after: { ...outcome('I', 1, 0), wal: digest(`wal-${id}`), externalUnmatched: 0 } });
  }
  recovery.restored = { ...structuredClone(plan.runs[0].transfer), instanceDigest: digest('restore') };
  return { plan, recovery };
}
function signed({ plan, recovery }) {
  const cutover = bytes(plan);
  const result = bytes({ ...recovery, cutover: digest(cutover) });
  return [cutover, result, sign(null, result, privateKey), publicKey];
}
const check = value => checkRehearsal(candidate, 'R', admission, ...signed(value));

test('cutover: only two independent rehearsals and a matching restore on the admitted merge', () => {
  const data = evidence();
  assert.deepEqual(check(data), { worstRtoMs: 200, worstRpoMs: 20 });
  const [cutover, recovery, signature, key] = signed(data);
  for (const args of [[candidate, 'E', admission], [{ ...candidate, revision: 'T' }, 'R', admission],
    [{ ...candidate, tree: 'c'.repeat(40) }, 'R', admission], [candidate, 'R', digest('stale')]])
    assert.throws(() => checkRehearsal(...args, cutover, recovery, signature, key));
  for (const inputs of [[Buffer.concat([cutover, Buffer.from(' ')]), recovery, signature],
    [cutover, Buffer.concat([recovery, Buffer.from(' ')]), signature], [cutover, recovery, Buffer.alloc(64)]])
    assert.throws(() => checkRehearsal(candidate, 'R', admission, ...inputs, key));
  for (const change of [x => x.plan.runs.pop(), x => x.recovery.runs.reverse(),
    x => { x.recovery.restored.targetDigest = digest('wrong'); }, x => { x.plan.runs[1] = x.plan.runs[0]; },
    x => { x.plan.runs[1].transfer.snapshot = digest('later'); }, x => { x.plan.rtoMs = 199; }, x => { x.plan.rpoMs = 19; },
    x => { for (const run of [x.recovery.restored, ...x.plan.runs.map(r => r.transfer)]) {
      run.counts['public.unknown'] = run.counts['public.reward']; delete run.counts['public.reward'];
    } }]) {
    const changed = structuredClone(data); change(changed);
    assert.throws(() => check(changed));
  }
});

test('cutover: never reopen before drain, readiness and settlement, not even with one minor of drift', () => {
  const data = evidence();
  for (const [phase, changes] of Object.entries({
    freeze: { writers: 1, workers: 1, inFlight: 1, forwarded: 1, bankInboxDurable: false, checkoutOpen: true },
    stage: { absoluteDriftMinor: '1', ready: false, writableAt: 14, payoutsAt: 24, processingUnverified: 1,
      peakWorkers: 2, workers: 0, peakWriters: 2, activeRoutes: 2, writableClusters: 2, staleKeyAccepts: 1,
      unknownCallbacks: 1, unexpectedEgress: 1, crossTenantReads: 1, fsync: false, serverMajor: 15 },
    transfer: { blocking: 1, newPayments: 1, differences: [{ count: 1 }] },
  })) for (const [field, value] of Object.entries(changes)) {
    const changed = structuredClone(data); changed.plan.runs[1][phase][field] = value;
    assert.throws(() => check(changed), field);
  }
});

test('recovery: never return to F after an obligation or external effect, never replay a settled callback', () => {
  const data = evidence();
  const after = data.recovery.runs[0].after;
  after.newObligations = 0;
  after.externalEffects = 1;
  assert.equal(check(data).worstRtoMs, 200);
  for (const [phase, changes] of Object.entries({ before: { newObligations: 1, externalEffects: 1, reissued: false },
    after: { writer: 'F', externalEffects: 0, wal: '', externalUnmatched: 1, replayed: after.alreadyApplied,
      reconciled: after.replayed, unknownCallbacks: 1, recoveredAt: 99, duplicateCharges: 1, unexplained: 1 } })) {
    for (const [field, value] of Object.entries(changes)) {
      const changed = structuredClone(data); changed.recovery.runs[0][phase][field] = value;
      assert.throws(() => check(changed), field);
    }
  }
  for (const ids of [[], [...after.replayed, ...after.replayed], [digest('other')]]) {
    const changed = structuredClone(data); changed.recovery.runs[0].before.replayed = ids;
    assert.throws(() => check(changed));
  }
});
