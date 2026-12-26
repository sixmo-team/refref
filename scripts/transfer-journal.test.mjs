import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimPage, matchAcknowledgements, matchProgramScopes, mappedBlockers, transferMode, validatePlan } from '../packages/referral/src/transfer/rehearsal-policy.ts';

test('a signed program assignment or replacement key cannot name a different project or workspace', () => {
  const grant = { productId: 'live', programId: 'program' };
  const maps = { projects: new Map([['live', { orgId: 'workspace' }]]),
    keys: new Map([['key', { ...grant, orgId: 'workspace', action: 'reissue' }]]),
    programUsers: new Map([['member', grant]]) };
  const programs = new Map([['program', { projectId: 'live' }]]);
  matchProgramScopes(maps, programs);
  const key = maps.keys.get('key');
  for (const change of [{ productId: 'sandbox' }, { programId: 'absent' }, { orgId: 'foreign' }])
    assert.throws(() => matchProgramScopes({ ...maps, keys: new Map([['key', { ...key, ...change }]]) }, programs));
  assert.throws(() => matchProgramScopes({ ...maps, programUsers: new Map([['member', { ...grant, productId: 'foreign' }]]) }, programs));
});

test('previouslyPaidAck: the same accepted event must point to the same independent customer receipt', () => {
  const history = new Map([['event', { evidence: 'ack-1' }]]);
  for (const [id, evidence] of [['event', 'ack-2'], ['other', 'ack-1'], ['event', null]])
    assert.throws(() => matchAcknowledgements(history, new Map([[id, { evidence }]])), /refused/);
  assert.throws(() => matchAcknowledgements(new Map(), history), /refused/);
  assert.throws(() => matchAcknowledgements(history, new Map()), /refused/);
});

test('a participant map cannot excuse a duplicate order or incomplete owner coverage', () => {
  const conflicts = ['OWNER_MAPPING_REQUIRED', 'DUPLICATE_ORDER'];
  for (const n of [0, 1, 3]) assert.throws(() => mappedBlockers(conflicts, '2', n));
  assert.deepEqual(mappedBlockers(conflicts, '2', 2), ['DUPLICATE_ORDER']);
  assert.deepEqual(mappedBlockers(['OWNER_MAPPING_REQUIRED'], '2', 2), []);
});

test('interruptAfterEveryPhase: partial restores and amended maps never become new imports', () => {
  const snapshot = 'a'.repeat(64), changed = 'b'.repeat(64);
  assert.equal(transferMode('import', [], null, snapshot), 'write');
  assert.equal(transferMode('import', ['TARGET_NOT_EMPTY'], snapshot, snapshot), 'compare');
  assert.equal(transferMode('verify', ['TARGET_NOT_EMPTY'], snapshot, snapshot), 'compare');
  for (const [mode, blockers, current] of [['verify', [], null], ['import', [], changed],
    ['import', ['TARGET_NOT_EMPTY'], null], ['import', ['TARGET_NOT_EMPTY'], changed],
    ['import', ['TARGET_NOT_EMPTY', 'DUPLICATE_ORDER'], snapshot], ['import', ['TIME_BASIS'], null],
    ['verify', ['TARGET_NOT_EMPTY', 'SAME_DATABASE'], snapshot]])
    assert.throws(() => transferMode(mode, blockers, current, snapshot), /rehearsal refused/);
});
test('every source table once, even empty; every PK in a page exactly once or the transaction aborts', () => {
  const counts = { 'public.user': '2', 'public.session': '0' };
  validatePlan(counts, [['public.user'], ['public.session']]);
  for (const plan of [['public.user'], ['public.user', 'public.user'], ['public.session', 'public.bad']])
    assert.throws(() => validatePlan(counts, [plan]), /rehearsal refused/);
  const rows = ['a', 'b'].map(id => ({ id, table: 'public.user' }));
  const page = claimPage(rows);
  assert.throws(() => page.take('public.session', 'a'));
  assert.throws(() => page.take('public.user', 'unrelated'));
  page.take('public.user', 'a');
  assert.throws(() => page.take('public.user', 'a'));
  assert.throws(() => page.complete());
  page.take('public.user', 'b');
  assert.equal(page.complete(), 2);
});
