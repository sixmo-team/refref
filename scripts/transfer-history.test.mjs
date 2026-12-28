import assert from 'node:assert/strict';
import test from 'node:test';
import { historyRows, historicalEdition, eventLineage, historicalRule } from '../packages/referral/src/transfer/history-mapping.ts';
import { utcNotAfter } from '../packages/types/src/partner-time.ts';
const at = '2025-01-02T03:04:05.001234Z';
const base = { product_id: 'p', created_at: at, updated_at: at, program_id: null };
const row = (table, id, fields) => ({ table: `public.${table}`, id, absent: [], columns: {}, values: { ...base, id, ...fields } });
const parse = records => historyRows(records, (r, key) => r.values[key]);
const metadata = { schemaVersion: 1, source: 'api', orderId: '00001', orderAmount: 10 };
const event = parse([row('event', 'sale', { participant_id: 'buyer', referral_id: null, business_key: null,
  event_definition_id: 'purchase', occurred_at: at, status: 'processed', metadata: JSON.stringify(metadata) })])[0];

test('an accepted order cannot precede approval or follow payment by even one wire digit', () => {
  const later = '2025-01-02T03:04:05.001234001Z';
  assert.equal(utcNotAfter(later, at), false);
  assert.equal(utcNotAfter(at, later), true);
  assert.equal(utcNotAfter(at, '2025-01-02T03:04:05.001234000Z'), true);
  assert.equal(utcNotAfter('2025-01-03T03:04:05.001234001Z', at, 1), false);
  assert.equal(utcNotAfter('2025-01-03T03:04:05.001234Z', at, 1), true);
});

test('currentEdition: retain the F document and require an exact version-bound projection, never republish to obtain consent', () => {
  const config = { reward: { currency: 'RUB', amount: 5, unit: 'percent', type: 'cash' } };
  const commission = { basis: 'payable_amount', rules: [{ ruleId: 'ref', priority: 1, config }] };
  const rewardConfig = { firstPaidOnly: false };
  const row = { startDate: at, endDate: null, fingerprint: 'legacy', rewardConfig: JSON.stringify(rewardConfig), commission: JSON.stringify(commission) };
  const review = { startDate: at, endDate: null, digest: 'review', economics: { commission, currency: 'RUB' },
    effectiveRules: [{ id: 'ref', priority: 1, type: 'cash', origin: 'template', config }], rewardConfig };
  const current = historicalEdition(row, commission, review);
  assert.deepEqual(current.sourceEdition, { fingerprint: 'legacy', rewardConfig, commission });
  assert.equal(current.fingerprint, 'review');
  assert.deepEqual(current.effectiveRules, review.effectiveRules);
  const previous = historicalEdition(row, commission);
  assert.deepEqual(previous.effectiveRules, [{ id: 'ref', type: 'cash', priority: 1, config }]);
  assert.equal(previous.fingerprint, 'legacy');
  for (const edit of [{ startDate: null }, { endDate: at }, { rewardConfig: {} }, { economics: {} },
    { effectiveRules: [] }, { effectiveRules: [{ ...review.effectiveRules[0], priority: 2 }] }])
    assert.throws(() => historicalEdition(row, commission, { ...review, ...edit }), /Unresolved/);
});

test('historyIsEvidenceNotReplay: preserve order spelling without inferring currency, transport or outcome', () => {
  const fact = eventLineage(event, 'purchase', null);
  assert.equal(fact.businessKey, '00001');
  assert.equal(fact.transport, 'unknown');
  assert.equal(fact.outcome, 'unknown');
  assert.equal(fact.payment.currency, null);
  assert.equal(fact.payment.paidMinor, null);
  assert.equal(event.occurredAt, at);
  assert.throws(() => eventLineage({ ...event, businessKey: '1' }, 'purchase', null));
  assert.throws(() => eventLineage(event, 'purchase', 'sale'));
  assert.equal(eventLineage({ ...event, metadata: null }, 'signup', null).payment, null);
  for (const source of ['api', 'web']) {
    const signup = { ...event, metadata: { schemaVersion: 1, source }, programId: 'program', status: 'processed' };
    assert.deepEqual(eventLineage(signup, 'signup', null), { mode: 'classic', businessKey: null, payment: null,
      profile: 'unknown', transport: 'unknown', outcome: 'unknown' });
    assert.throws(() => eventLineage(signup, 'signup', signup.id), /Unresolved/);
  }
  for (const invalid of [{ orderId: 123 }, { orderId: '' }, { orderId: 'x'.repeat(201) }, { customData: { orderId: 'similar' } }])
    assert.throws(() => eventLineage({ ...event, metadata: invalid }, 'purchase', null));
  assert.equal(eventLineage({ ...event, metadata: null, businessKey: 'kept' }, 'purchase', null).businessKey, 'kept');
  for (const businessKey of [' ', 'x'.repeat(201)])
    assert.throws(() => eventLineage({ ...event, metadata: null, businessKey }, 'purchase', null));
  for (const product_id of [null, ' ', undefined])
    assert.throws(() => parse([row('event', 'sale', { product_id, participant_id: 'buyer', referral_id: null,
      business_key: null, event_definition_id: 'purchase', occurred_at: at, status: 'processed', metadata: null })]));
});

test('oldTermsAndClaims: only the referenced frozen event claims, even on a page with another sale', () => {
  const frozen = { ...event, businessKey: '00001', programId: 'program', referralId: 'r', metadata: {
    schemaVersion: 2, orderId: '00001', currency: 'USD', orderAmountMinor: 123,
    referralSnapshot: { firstPaidOnly: true, attribution: { productId: 'p', programId: 'program' } } } };
  assert.equal(eventLineage(frozen, 'purchase', 'sale').payment.paidMinor, 123n);
  for (const claim of [null, 'later']) assert.throws(() => eventLineage(frozen, 'purchase', claim));
  assert.throws(() => eventLineage({ ...frozen, projectId: 'wrong' }, 'purchase', 'sale'));
  assert.equal(eventLineage({ ...event, id: 'later' }, 'purchase', 'sale').payment.firstPaidOnly, false);
});

test('preserve incomplete legacy referrals but refuse half an attribution and noncanonical codes', () => {
  const referral = row('referral', 'r', { external_id: 'external', referrer_id: 'owner', refcode_id: null,
    applied_code: null, email: null, name: null });
  assert.equal(parse([referral])[0].programId, null);
  referral.values.applied_code = 'abc';
  assert.throws(() => parse([referral]));
  assert.throws(() => parse([row('refcode', 'c', { program_id: 'g', participant_id: 'owner', code: 'AbC', is_active: 'false' })]));
});

test('0004 applies only to proven template literals, never modern percent or a custom rule', () => {
  const config = { schemaVersion: 1, trigger: { event: 'purchase' }, participantType: 'referrer', reward: { type: 'cash', unit: 'percentage' } };
  const args = ['single-sided', 'template', 'referrer_purchase_reward'];
  assert.equal(historicalRule(...args, config).reward.unit, 'fixed');
  assert.throws(() => historicalRule('other', ...args.slice(1), config));
  assert.throws(() => historicalRule('single-sided', 'custom', args[2], config));
  assert.equal(config.reward.unit, 'percentage');
  const hidden = { schemaVersion: 1, trigger: { event: 'signup' }, participantType: 'referee',
    reward: { type: 'discount', amount: 25, unit: 'percentage' } };
  assert.deepEqual(historicalRule('single-sided', 'template', 'referee_signup_discount', hidden).reward,
    { type: 'discount', amount: 25, unit: 'fixed' });
  assert.throws(() => historicalRule('single-sided', 'unresolved', 'referee_signup_discount', hidden));
  assert.throws(() => historicalRule('single-sided', 'template', 'referee_signup_discount', config));
  config.reward.unit = 'percent';
  assert.equal(historicalRule(...args, config).reward.unit, 'percent');
});
