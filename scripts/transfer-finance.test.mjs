import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { registerHooks } from 'node:module';

// Run the real sibling TS source before there is an admitted build.
const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === './identity-mapping.js' ? './identity-mapping.ts' : specifier, context);
} });
const { financeRows, parseFinanceMapping } = await import('../packages/referral/src/transfer/finance.ts');
hooks.deregister();

const at = '2025-01-02T03:04:05.001234Z';
const later = '2025-01-02T03:04:05.008Z';
const base = { id: 'r', created_at: at, updated_at: at, participant_id: 'p', currency: 'USD' };
const reward = { ...base, program_id: 'g', reward_rule_id: null, event_id: null, reward_type: 'cash',
  status: 'approved', amount: '-0.01', disbursed_at: null, metadata: null };
const parse = (table, values) => financeRows([{ table: `public.${table}`, id: 'r', columns: {}, absent: [], values }],
  (record, field) => record.values[field])[0];

test('cashAtCutover: retain the sign, the decimal limit, NULL coupon and original JSON digits', () => {
  assert.equal(parse('reward', reward).amountMinor, -1n);
  for (const [amount, minor] of [['99999999.99', 9999999999n], ['-99999999.99', -9999999999n], ['0.00', 0n], ['19.90', 1990n]])
    assert.equal(parse('reward', { ...reward, amount }).amountMinor, minor);
  const metadata = '{"couponCode":"REF-Z","ledger":9007199254740993}';
  const coupon = parse('reward', { ...reward, reward_type: 'discount', amount: null, currency: null, metadata });
  assert.equal(coupon.amountMinor, null);
  assert.equal(coupon.metadata, metadata);
  assert.equal(coupon.eventId, null);
  assert.equal(coupon.ruleId, null);
  for (const amount of ['0.009', '-1.0001', '1e2', '+2', '', 'NaN', '100000000.00', null, 2])
    assert.throws(() => parse('reward', { ...reward, amount }));
  for (const change of [{ id: 'another' }, { currency: 'XXX' }, { status: 'processing' }, { event_id: undefined }])
    assert.throws(() => parse('reward', { ...reward, ...change }));
});

const requested = { actorId: 'owner', at: later, status: 'requested' };
const claim = { actorId: 'operator', at: later, status: 'processing' };
const payout = { ...base, product_id: 'shop', status: 'processing', amount_minor: '9007199254740991',
  requested_by: 'owner', assigned_to: 'operator', confirmed_by: null, execution_namespace: 'manual-1',
  execution_method: 'manual', provider: 'manual', external_reference: null, completed_at: null, confirmation_key: null,
  idempotency_key: 'original-key', audit: JSON.stringify([requested, claim]),
  recipient: JSON.stringify({ name: 'Recipient', details: 'original', providedAt: later, providedBy: 'owner' }) };

test('an open claim cannot change actor, lose its namespace, or acquire transfer evidence', () => {
  const row = parse('payout', payout);
  assert.equal(row.amountMinor, 9007199254740991n);
  assert.equal(row.assignedTo, 'operator');
  assert.equal(row.executionNamespace, 'manual-1');
  assert.deepEqual(row.audit, [requested, claim]);
  for (const change of [{ amount_minor: '0' }, { amount_minor: '9007199254740992' }, { amount_minor: '2.5' },
    { execution_namespace: ' ' }, { assigned_to: 'other' }, { status: 'requested' }, { external_reference: 'bank' },
    { recipient: JSON.stringify({ ...row.recipient, providedBy: 'someone-else' }) }, { confirmed_by: 'operator' },
    ...[[requested], [claim, requested], [requested, claim, claim], [requested, { ...claim, at: '2025-01-02T03:04:05.007Z' }],
      [requested, { ...claim, actorId: 'intruder' }]].map(audit => ({ audit: JSON.stringify(audit) }))])
    assert.throws(() => parse('payout', { ...payout, ...change }));
});

test('an existing execution or rejection requires its original terminal evidence', () => {
  const complete = { ...payout, status: 'completed', confirmed_by: 'operator', external_reference: 'wire',
    confirmation_key: 'key', completed_at: later, updated_at: later,
    audit: JSON.stringify([requested, claim, { ...claim, status: 'completed' }]) };
  assert.equal(parse('payout', complete).externalReference, 'wire');
  for (const change of [{ confirmation_key: null }, { completed_at: null }, { external_reference: '' }, { confirmed_by: 'other' }])
    assert.throws(() => parse('payout', { ...complete, ...change }));
  const open = { ...payout, status: 'requested', assigned_to: null, execution_namespace: null, provider: null,
    execution_method: null, audit: JSON.stringify([requested]) };
  assert.equal(parse('payout', open).assignedTo, null);
  const direct = { ...open, status: 'rejected', audit: JSON.stringify([requested, { ...claim, status: 'rejected', reason: 'declined' }]) };
  assert.equal(parse('payout', direct).rejectedBy, 'operator');
  const rejected = { ...payout, status: 'rejected', audit: JSON.stringify([requested, claim, { ...claim, status: 'rejected', reason: 'cancelled' }]) };
  assert.equal(parse('payout', rejected).reason, 'cancelled');
  for (const change of [{ reason: undefined }, { actorId: 'other', reason: 'cancelled' }])
    assert.throws(() => parse('payout', { ...rejected, audit: JSON.stringify([requested, claim, { ...claim, status: 'rejected', ...change }]) }));
});

test('only the exact approved operator document can establish missing manual lineage', () => {
  const proof = { id: 'r', projectId: 'shop', participantId: 'p', programId: 'g', evidence: 'source-ledger', amountMinor: '-1', currency: 'USD' };
  const input = { sourceCatalog: '1'.repeat(64), checkpoint: '5:6:', archiveRef: 'test', timeBasis: 'UTC', cutoverAt: at,
    manual: [proof], payouts: [], acknowledgements: [] };
  const parse = (data, hash) => {
    const bytes = Buffer.from(JSON.stringify(data));
    return parseFinanceMapping(bytes, hash ?? createHash('sha256').update(bytes).digest('hex'));
  };
  assert.equal(parse(input).manual.get('r').amountMinor, '-1');
  assert.throws(() => parse(input, 'b'.repeat(64)));
  const claimProof = { id: 'r', projectId: 'shop', participantId: 'p', currency: 'USD', amountMinor: '15', status: 'processing',
    assignedTo: 'operator', executionNamespace: 'bank', externalReference: null, outcome: 'unexecuted', evidence: 'bank-statement' };
  assert.equal(parse({ ...input, payouts: [claimProof] }).payouts.get('r').assignedTo, 'operator');
  for (const change of [{ outcome: 'unknown' }, { outcome: 'paid-no-refund' }, { amountMinor: 15 }, { amountMinor: '0' },
    { assignedTo: null }, { executionNamespace: null }, { externalReference: 'paid' }, { amountMinor: '9007199254740992' }])
    assert.throws(() => parse({ ...input, payouts: [{ ...claimProof, ...change }] }));
  for (const patch of [{ manual: [proof, proof] }, { manual: [{ ...proof, evidence: ' ' }] }, { autoApprove: true },
    { cutoverAt: '2025-02-31T00:00:00Z' }, { acknowledgements: undefined }, { payouts: [{ id: 'x', outcome: 'unknown' }] }])
    assert.throws(() => parse({ ...input, ...patch }));
});
