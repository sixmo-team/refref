import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { parseRecovery, extract, baseProjection } from '../packages/referral/src/transfer/preflight.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const chain = ['B', 'F:4', 'F:5', 'F:6', 'F:7', 'F'];
const input = { purpose: 'recovery-copy', stage: 'B_PUSH', sourceMarker: randomUUID(), copyMarker: randomUUID(),
  archiveRef: 'restricted:baseline', availableBytes: '65536', requiredBytes: '32768',
  stages: chain.map(stage => ({ stage, schema: digest(stage), data: digest(stage + ':rows') })) };
function plan(doc) {
  const bytes = Buffer.from(JSON.stringify(doc));
  return parseRecovery(bytes, digest(bytes));
}

test('baseIsNotAnEmptyFork: normalize from the attested prefix only, never stamp a push or skip financial history', () => {
  assert.deepEqual(plan(input).stages.map(step => step.stage), chain);
  assert.deepEqual(plan({ ...input, stage: 'F:5', stages: input.stages.slice(2) }).stages.map(s => s.stage), chain.slice(2));
  for (const change of [{ stage: 'F' }, { stage: 'F:5' }, { stage: 'UNKNOWN' }, { copyMarker: input.sourceMarker },
    { purpose: 'production' }, { archiveRef: '' }, { availableBytes: '32767' }, { stage: 'B', stages: input.stages.slice(1) },
    { stages: input.stages.toReversed() }, { stages: input.stages.slice(0, -1) }, { stages: input.stages.map(s => ({ ...s, data: null })) }])
    assert.throws(() => plan({ ...input, ...change }), /unverified/i);
  assert.throws(() => parseRecovery(Buffer.from(JSON.stringify(input)), digest('other')), /unverified/i);
  const duplicate = Buffer.from(`{"stage":"F",${JSON.stringify(input).slice(1)}`);
  assert.throws(() => parseRecovery(duplicate, digest(duplicate)), /unverified/i);
});

test('B projection: include the old key owner and nullable fields, order every dependency before its consumer', () => {
  const tables = extract('B').steps.at(-1).tables;
  const order = baseProjection(tables);
  assert.equal(order.length, 21);
  assert.deepEqual(new Set(order), new Set(Object.keys(tables)));
  for (const [table, { foreignKeys }] of Object.entries(tables)) for (const { tableTo } of Object.values(foreignKeys))
    assert.ok(order.indexOf(`public.${tableTo}`) < order.indexOf(table));
  assert.ok(tables['public.apikey'].columns.user_id && !tables['public.apikey'].columns.reference_id);
  assert.throws(() => baseProjection(extract('F').steps.at(-1).tables), /unverified/i);
});
