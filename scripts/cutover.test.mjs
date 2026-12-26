import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recoveryPath, missingPurchases, checkRecovery } from './cutover.mjs';

const frozen = { 'partner.purchase': '0:d41d8cd98f00b204e9800998ecf8427e' };
const changed = { 'partner.purchase': '1:5dbc98dcc983a70728bd082d1a47546e' };
const stop = { frozen, current: frozen, writers: [], workers: [], inFlight: 0, externalEffects: 0,
  accepted: [], callbacks: [], purchases: [] };
const order = { projectId: 'live', programId: 'program', orderId: 'one', amountMinor: '101', currency: 'USD' };
const second = { ...order, orderId: 'two' };
const paid = { ...order, status: 'paid', chargeId: 'charge-1' };
const later = { ...second, status: 'paid', chargeId: 'charge-2' };

test('no rollback with a retained writer, stuck worker, unknown boundary or a single new effect', () => {
  assert.equal(recoveryPath(stop), 'F');
  assert.equal(recoveryPath({ ...stop, current: changed }), 'forward');
  assert.equal(recoveryPath({ ...stop, externalEffects: 1 }), 'forward');
  const late = { ...stop, accepted: [order], callbacks: [paid] };
  assert.equal(recoveryPath(late), 'forward');
  assert.throws(() => recoveryPath({ ...late, callbacks: [{ ...paid, status: 'unknown' }] }), /refused/);
  for (const bad of [{ writers: ['F'] }, { workers: ['forward'] }, { inFlight: 1 }, { externalEffects: null },
    { externalEffects: -1 }, { current: undefined }, { current: {}, frozen: {} }])
    assert.throws(() => recoveryPath({ ...stop, ...bad }), /refused/);
});

test('a lost ACK is not a missing purchase; compare every scoped charge, not the net total', () => {
  const missing = (bank, applied = [order]) => missingPurchases([order, second], bank, applied);
  assert.deepEqual(missing([later, paid, paid]), ['two']);
  assert.deepEqual(missing([later, paid], [second, order]), []);
  for (const bank of [[paid], [paid, { ...later, status: 'unknown' }], [paid, { ...later, chargeId: paid.chargeId }],
    [paid, later, { ...paid, chargeId: 'charge-3' }], [paid, { ...later, projectId: 'sandbox' }],
    [{ ...paid, amountMinor: '102' }, { ...later, amountMinor: '100' }]])
    assert.throws(() => missing(bank), /refused/);
  for (const applied of [[order, order], [{ ...order, amountMinor: '100' }], [{ ...order, currency: 'EUR' }],
    [{ ...order, programId: 'other' }], [{ ...order, orderId: 'other' }]])
    assert.throws(() => missing([paid, later], applied), /refused/);
  assert.throws(() => missingPurchases([order, order], [paid], []), /refused/);
});

test('a confirmed unpaid callback needs no replay and must have no purchase', () => {
  const cancelled = { ...order, status: 'cancelled', chargeId: null };
  assert.deepEqual(missingPurchases([order], [cancelled], []), []);
  assert.throws(() => missingPurchases([order], [cancelled], [order]), /refused/);
  assert.throws(() => missingPurchases([order], [cancelled, paid], []), /refused/);
});

test('recovery requires exactly one aligned writer/worker/route and reconciled processing before payouts', () => {
  const incident = { ...stop, accepted: [order], callbacks: [paid] };
  const healthy = { writers: ['forward'], workers: ['forward'], routes: ['forward'], ready: true,
    processing: 0, staleAccess: 0, accepted: [order], callbacks: [paid], purchases: [order] };
  checkRecovery(incident, healthy);
  for (const bad of [{ ready: false }, { writers: [] }, { writers: ['F', 'forward'] }, { workers: [] },
    { workers: ['forward', 'forward'] }, { routes: ['F'] }, { routes: ['forward', 'F'] },
    { writers: ['F'], workers: ['F'], routes: ['F'] }, { processing: 1 }, { staleAccess: 1 }, { purchases: [] },
    { accepted: [], callbacks: [], purchases: [] }, { callbacks: [{ ...paid, chargeId: 'other' }] }])
    assert.throws(() => checkRecovery(incident, { ...healthy, ...bad }), /refused/);
});
