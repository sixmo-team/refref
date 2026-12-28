import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recoveryPath, missingPurchases, checkClientHandover, checkRecovery } from './cutover.mjs';

const frozen = { 'partner.purchase': '0:d41d8cd98f00b204e9800998ecf8427e' };
const changed = { 'partner.purchase': '1:5dbc98dcc983a70728bd082d1a47546e' };
const stop = { frozen, current: frozen, writers: [], workers: [], inFlight: 0, externalEffects: 0,
  clients: [], accepted: [], callbacks: [], purchases: [] };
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
    processing: 0, staleAccess: 0, handover: [], accepted: [order], callbacks: [paid], purchases: [order] };
  checkRecovery(incident, healthy);
  for (const bad of [{ ready: false }, { writers: [] }, { writers: ['F', 'forward'] }, { workers: [] },
    { workers: ['forward', 'forward'] }, { routes: ['F'] }, { routes: ['forward', 'F'] },
    { writers: ['F'], workers: ['F'], routes: ['F'] }, { processing: 1 }, { staleAccess: 1 }, { purchases: [] },
    { accepted: [], callbacks: [], purchases: [] }, { callbacks: [{ ...paid, chargeId: 'other' }] }])
    assert.throws(() => checkRecovery(incident, { ...healthy, ...bad }), /refused/);
});

test('recovery: reopen only the drained side and never replay a settled charge', () => {
  const resumed = (path, incident) => ({ ...incident, writers: [path], workers: [path], routes: [path],
    handover: [], ready: true, processing: 0, staleAccess: 0 });
  const before = resumed('F', stop);
  checkRecovery(stop, before);
  for (const bad of [{ workers: ['forward'] }, { writers: ['F', 'forward'] }, { routes: [] }, { ready: false }])
    assert.throws(() => checkRecovery(stop, { ...before, ...bad }), /refused/);

  const after = { ...stop, accepted: [order, second], callbacks: [paid, later, paid], purchases: [order] };
  assert.deepEqual(missingPurchases(after.accepted, after.callbacks, after.purchases), ['two']);
  const settled = { ...after, purchases: [order, second] };
  checkRecovery(after, resumed('forward', settled));
  assert.throws(() => checkRecovery(after, resumed('F', settled)), /refused/);
  assert.throws(() => checkRecovery(after, resumed('forward', after)), /refused/);
  assert.throws(() => checkRecovery(after, resumed('forward', { ...settled, purchases: [order, second, order] })), /refused/);
  assert.throws(() => checkRecovery({ ...after, inFlight: 1 }, resumed('forward', settled)), /refused/);
});

test('handover: require a fresh, scoped grant for each client of a shared legacy key, without extending expiry', () => {
  const grant = { sourceId: 'old', clientId: 'checkout', workspaceId: 'shop', environment: 'live',
    access: { projectId: 'p', programId: 'a', actions: ['resolve', 'purchase'] }, expiresAt: 2_000_000_000_000 };
  const clients = [grant, { ...grant, clientId: 'preview', access: { ...grant.access, actions: ['resolve'] } },
    { ...grant, sourceId: 'retired', access: null, expiresAt: null }];
  const [a, b, retired] = clients.map((c, i) => ({ ...c, oldValid: false, newValid: !!c.access,
    checkedAt: grant.expiresAt - 60_000, keyId: c.access ? `key-${i}` : null }));
  const probe = { ...a, expiresAt: grant.expiresAt - 1000 };
  checkClientHandover(clients, [b, retired, probe]);
  for (const observed of [[a, b], [a, a, retired], [a, b, { ...retired, keyId: 'unexpected' }], [a, b, retired, a],
    ...[{ keyId: b.keyId }, { keyId: 'retired' }, { keyId: null }, { oldValid: true }, { oldValid: undefined },
      { newValid: false }, { newValid: undefined }, { checkedAt: grant.expiresAt }, { checkedAt: undefined },
      { workspaceId: 'other' }, { environment: 'sandbox' }, { expiresAt: null }, { expiresAt: grant.expiresAt + 1 },
      { access: { ...grant.access, actions: ['resolve', 'purchase', 'adjust'] } },
      { access: { ...grant.access, projectId: 'sibling' } }].map(patch => [{ ...a, ...patch }, b, retired])])
    assert.throws(() => checkClientHandover(clients, observed), /refused/);
  const resumed = { ...stop, clients, externalEffects: 1 };
  const healthy = { writers: ['forward'], workers: ['forward'], routes: ['forward'], ready: true,
    processing: 0, staleAccess: 0, accepted: [], callbacks: [], purchases: [] };
  assert.throws(() => checkRecovery(resumed, { ...healthy, handover: [a, retired] }), /refused/);
  checkRecovery(resumed, { ...healthy, handover: [a, b, retired] });
});
