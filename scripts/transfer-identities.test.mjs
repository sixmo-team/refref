import assert from 'node:assert/strict';
import test from 'node:test';
import { transferSource } from './transfer-test-source.mjs';
const { identityRows, accountLinks, userAccess, memberAccess, participantBinding, keyLifetime, requireOrderDomains } =
  await transferSource(() => import('../packages/referral/src/transfer/identity-mapping.ts'));

const at = '2025-01-01T00:00:00.123456Z';
const party = {
  id: 'party', productId: 'live', externalId: 'opaque', ownerUserId: null,
  ownershipVerifiedAt: null, ownershipVerifiedBy: null, ownershipEvidence: null,
  firstPurchaseEventId: null, payoutRecipient: null, email: 'merchant@example.invalid',
};
const tenant = { id: 'party', productId: 'live', externalId: 'opaque', origin: 'tenant', ownerUserId: null };
const project = { id: 'live', customerKind: 'group', console: false };

test('mixed activation preserves a distinct partner buyer for every outstanding frozen order', () => {
  const order = frozenOrder('one', 'opaque');
  const seller = affiliate();
  const check = (engine, participantIds, claims = [], subject = tenant) => {
    const domains = [{ id: 'group', engine, participantIds }];
    const projects = new Map([['live', { ...project, ingress: 'mixed', domains }]]);
    const participants = new Map([...participantIds.map(id => [id, id === 'party' ? subject : { ...tenant, id, externalId: id }]), seller]);
    requireOrderDomains({ projects, participants }, { orders: [order], claims });
  };
  check('partner', ['party']);
  for (const args of [['native', ['party']], ['partner', ['other']], ['partner', ['party', seller[0]]],
    ['partner', ['party', 'alias'], [{ projectId: 'live', buyerId: 'alias' }]],
    ['partner', ['party'], [], { ...tenant, origin: 'classic' }]])
    assert.throws(() => check(...args), /Unresolved transfer identity/);
});

function frozenOrder(orderId, externalId, firstPaidOnly = true, projectId = 'live') {
  const programId = `program-${orderId}`;
  return { orderId, externalId, projectId, programId, snapshot: { firstPaidOnly,
    attribution: { productId: projectId, programId, referrerParticipantId: `ref-${projectId}` } } };
}

test('partner cutover checks prior first claims by project and buyer kind, and rejects self even on repeat orders', () => {
  const individual = { ...tenant, id: 'person', origin: 'classic' };
  const participants = new Map([[tenant.id, tenant], [individual.id, individual], affiliate()]);
  const ref = participants.get('ref-live');
  const projects = new Map([['live', { ...project, ingress: 'partner', domains: [] }]]);
  const first = frozenOrder('one', 'opaque');
  const repeat = frozenOrder('two', 'opaque', false);
  const check = (buyerId, orders) => requireOrderDomains({ projects, participants },
    { orders, claims: [{ projectId: 'live', buyerId, eventId: 'paid' }] });
  assert.throws(() => check('party', [first]), /Unresolved transfer identity/);
  check('party', [repeat, frozenOrder('three', 'Opaque')]);
  check('person', [first]);
  assert.throws(() => check('party', [frozenOrder('self', ref.externalId, false)]), /Unresolved transfer identity/);
  projects.get('live').customerKind = 'individual';
  assert.throws(() => check('person', [first]), /Unresolved transfer identity/);
});

test('outstanding partner orders cannot compete across programs for an existing or creatable first buyer', () => {
  const projects = new Map(['live', 'other'].map(id => [id, { ...project, id, ingress: 'partner', domains: [] }]));
  const participants = new Map([['party', tenant], affiliate(), affiliate('other')]);
  const check = orders => requireOrderDomains({ projects, participants }, { orders, claims: [] });
  for (const externalId of ['opaque', 'new']) {
    const first = frozenOrder('one', externalId);
    assert.throws(() => check([first, frozenOrder('two', externalId)]), /Unresolved transfer identity/);
    check([frozenOrder('repeat', externalId, false), first, frozenOrder('other', externalId, true, 'other')]);
  }
});

test('outstanding mixed orders share one first claim across partner aliases but not distinct tenants', () => {
  const domains = [['party', 'alias'], ['different']].map(participantIds => ({ engine: 'partner', participantIds }));
  const projects = new Map([['live', { ...project, ingress: 'mixed', domains }]]);
  const participants = new Map([affiliate(), ...['party', 'alias', 'different'].map(id => [id, { ...tenant, id, externalId: id }])]);
  const check = orders => requireOrderDomains({ projects, participants }, { orders, claims: [] });
  const first = frozenOrder('one', 'party');
  assert.throws(() => check([first, frozenOrder('two', 'alias')]), /Unresolved transfer identity/);
  check([first, frozenOrder('repeat', 'alias', false), frozenOrder('three', 'different')]);
});

test('doNotInferOwner: a matching address grants nothing; the attested project and subject choose the kind', () => {
  const result = participantBinding(party, tenant, project, false);
  assert.deepEqual(result, { kind: 'group', origin: 'tenant', externalId: 'opaque', owner: null });
  for (const mismatch of [undefined, { ...tenant, productId: 'other' }, { ...tenant, externalId: 'Opaque' },
    { ...tenant, ownerUserId: 'merchant' }, { ...tenant, id: 'someone-else' }]) {
    assert.throws(() => participantBinding(party, mismatch, project, false));
  }
  assert.throws(() => participantBinding({ ...party, externalId: null }, undefined, project, false));
  assert.equal(participantBinding({ ...party, externalId: null }, tenant, project, false).externalId, 'opaque');
  const unused = { id: 'party', productId: 'live', origin: 'archive-unused', decisionRef: 'archive-7' };
  assert.equal(participantBinding({ ...party, externalId: null }, unused, project, false), null);
  assert.throws(() => participantBinding({ ...party, externalId: null, firstPurchaseEventId: 'event' }, unused, project, false));
});

test('identityIsNotAnAddress: Console collision needs the exact F owner, verifier and independently bound user', () => {
  const consoleProject = { id: 'live', customerKind: 'individual', console: true };
  const signed = { ...tenant, origin: 'console', ownerUserId: 'opaque' };
  const owned = { ...party, ownerUserId: 'opaque', ownershipVerifiedBy: 'admin', ownershipEvidence: 'ticket', ownershipVerifiedAt: at };
  assert.deepEqual(participantBinding(owned, signed, consoleProject, true).owner,
    { userId: 'opaque', verifiedBy: 'admin', verifiedAt: at, evidence: 'ticket' });
  for (const row of [party, { ...owned, ownershipVerifiedAt: null }, { ...owned, ownershipEvidence: null },
    { ...owned, ownerUserId: 'different' }, { ...owned, payoutRecipient: { providedBy: 'different' } }]) {
    assert.throws(() => participantBinding(row, signed, consoleProject, true));
  }
  assert.throws(() => participantBinding(party, { ...tenant, origin: 'classic' }, { ...consoleProject, console: false }, true));
  assert.throws(() => participantBinding(owned, signed, project, true));
});

test('account links require a unique provider identity and never carry a password or OAuth grant', () => {
  const record = (id, user) => ({ table: 'public.account', id, absent: [], values: {
    id, user_id: user, provider_id: 'google', account_id: 'subject', created_at: 'local', updated_at: 'local',
    password: 'discard', access_token: 'discard', refresh_token: 'discard', id_token: 'discard', scope: 'discard',
  } });
  const rows = identityRows([record('a', 'user')], () => at);
  assert.deepEqual(accountLinks(rows), [{ id: 'a', createdAt: at, updatedAt: at, userId: 'user', providerId: 'google', accountId: 'subject' }]);
  assert.throws(() => accountLinks(identityRows([record('a', 'user'), record('b', 'other')], () => at)));
  assert.throws(() => accountLinks([{ ...rows[0], providerId: 'credential', accountId: 'other' }]));
  assert.throws(() => identityRows([record('a', 'user')], () => '2025-01-01 00:00:00'));
});

test('independent merchant admission, service exclusion and all 101 membership IDs, without role promotion', () => {
  const users = new Map([['u', { admission: 'merchant' }], ['p', { admission: 'portal' }], ['s', { admission: 'service' }]]);
  assert.equal(userAccess({ id: 'u', role: null }, users).enabled, true);
  assert.equal(userAccess({ id: 'p', role: 'user' }, users).enabled, false);
  assert.deepEqual(userAccess({ id: 's', role: 'service' }, users), { enabled: false, service: true });
  assert.throws(() => userAccess({ id: 's', role: null }, users));
  assert.throws(() => userAccess({ id: 'missing', role: 'admin' }, users));
  const rows = Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, orgId: `w${i}`, userId: 'u', role: 'member' }));
  const members = new Map(rows.map(row => [row.id, row]));
  assert.deepEqual(rows.map(row => memberAccess(row, users, members).workspaceId), rows.map(row => row.orgId));
  for (const change of [{ role: 'owner' }, { orgId: 'other' }, { userId: 'p' }])
    assert.throws(() => memberAccess({ ...rows[0], ...change }, users, members));
  const service = { ...rows[0], userId: 's' };
  assert.equal(memberAccess(service, users, new Map([[service.id, service]])), null);
});

test('keyLifetime: preserve the absolute expiry, never round the last day up or revive a disabled key', () => {
  const decide = (expiresAt, enabled = true) => keyLifetime({ enabled, expiresAt }, at);
  assert.deepEqual(decide('2026-01-01T00:00:00.123456Z'), { state: 'active', remainingSeconds: 31536000 });
  assert.deepEqual(decide('2027-01-01T00:00:00.123456Z'), { state: 'active', remainingSeconds: 63072000 });
  assert.deepEqual(decide('2027-01-01T00:00:00.123455Z'), { state: 'active', remainingSeconds: 63071999 });
  assert.deepEqual(decide(null), { state: 'never', remainingSeconds: null });
  assert.equal(decide(at).state, 'expired');
  assert.equal(decide(null, false).state, 'revoked');
  assert.equal(decide('2025-01-02T00:00:00.123455Z').state, 'rotate-before-cutover');
  assert.equal(decide('2025-01-02T00:00:00.123456Z').remainingSeconds, 86400);
  assert.throws(() => decide('2025-02-29T00:00:00Z'));
  assert.throws(() => decide(null, null));
});

test('B and F reference users, not workspaces; all keys retain scope but not bearer material', () => {
  const source = Array.from({ length: 101 }, (_, i) => ({ table: 'public.apikey', id: `k${i}`, absent: [], values: {
    id: `k${i}`, reference_id: 'service', key: 'discard', metadata: null, permissions: null, config_id: 'default',
    enabled: 'true', expires_at: null, rate_limit_max: '120', rate_limit_time_window: '60000', rate_limit_enabled: 'true',
    created_at: 'local', updated_at: 'local',
  } }));
  const base = structuredClone(source[0]);
  base.absent = ['reference_id', 'config_id'];
  delete base.values.reference_id;
  delete base.values.config_id;
  base.values.user_id = 'original-user';
  const scoped = source[100].values;
  scoped.metadata = JSON.stringify({ organizationId: 'ws', referralScope: { productId: 'product', programId: 'program' } });
  scoped.permissions = JSON.stringify({ ws: ['full_access'], referrals: ['resolve', 'purchase'] });
  const rows = identityRows(source, () => at);
  assert.deepEqual(rows.map(row => row.id), source.map(row => row.id));
  assert.equal(rows[100].referenceId, 'service');
  assert.deepEqual(rows[100].scope, { orgId: 'ws', productId: 'product', programId: 'program' });
  scoped.permissions = JSON.stringify({ foreign: ['full_access'], referrals: ['resolve', 'purchase'] });
  assert.throws(() => identityRows([source[100]], () => at));
  assert.equal(identityRows([base], () => at)[0].referenceId, 'original-user');
  assert.doesNotMatch(JSON.stringify(rows), /discard/);
});

function affiliate(productId = 'live') {
  const id = `ref-${productId}`;
  return [id, { id, productId, origin: 'classic', externalId: 'affiliate', ownerUserId: 'seller' }];
}

test('an accepted order cannot outlive its seller binding even with no commission', () => {
  const projects = new Map([['live', { ...project, ingress: 'partner', domains: [] }]]);
  const [id, seller] = affiliate();
  const order = frozenOrder('unpaid', 'customer');
  const check = ref => requireOrderDomains({ projects, participants: new Map([[id, ref]]) }, { orders: [order], claims: [] });
  check(seller);
  for (const changed of [undefined, { ...seller, ownerUserId: null }, { ...seller, origin: 'archive-unused' }, { ...seller, productId: 'other' }])
    assert.throws(() => check(changed), /Unresolved transfer identity/);
});

test('only an object can carry the grants of an imported workspace, even with a numeric ID', () => {
  const values = { id: 'key-1', reference_id: 'user', metadata: '{"organizationId":"0"}', config_id: 'default',
    enabled: 'true', expires_at: null, rate_limit_max: '120', rate_limit_time_window: '60000', rate_limit_enabled: 'true',
    created_at: 'local', updated_at: 'local' };
  const read = permissions => identityRows([{ table: 'public.apikey', id: values.id, absent: [],
    values: { ...values, permissions } }], () => at)[0].scope;
  assert.deepEqual(read('{"0":["full_access"]}'), { orgId: '0', productId: null, programId: null });
  for (const invalid of ['[["full_access"]]', 'null', '{}'])
    assert.throws(() => read(invalid), /Unresolved transfer identity/);
});
