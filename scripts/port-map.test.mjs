import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkMap, checkParity, checkTraceability, decisionsFor, evidenceFor, inputs, load, parseRows, register,
} from './port-map.mjs';

const source = inputs();
const mapping = load('port-map');
const scenarios = load('parity');
const paths = (errors) => new Set(errors.map(s => s.split('\t')[0]));

test('all three Git trees and both rename-aware deltas have an owner', () => {
  assert.deepEqual(checkMap(mapping, source, 'plan'), []);
  assert.deepEqual(checkParity(scenarios, 'plan'), []);
  assert.equal(mapping.length, 1376);
  assert.equal(mapping.flatMap(r => [r.base, r.fork, r.core]).filter(x => x !== '-').length, 2117);
  assert.equal(mapping.filter(r => r.rename !== '-').length, 70);
  assert.equal(mapping.filter(r => r.conflict.endsWith(':both-auto')).length, 22);
  assert.equal(mapping.filter(r => r.conflict.endsWith(':F-only-delta')).length, 85);
  assert.equal(source.conflicts.size, 193);
  for (const [prefix, count] of [['feature:', 89], ['selfhost:', 229]]) {
    assert.equal(new Set(scenarios.filter(r => r.feature.startsWith(prefix)).map(r => r.feature)).size, count);
  }
  for (const [rev, count] of [['B', 18], ['F', 37], ['U', 128]]) {
    assert.equal(new Set(scenarios.map(r => r.sourceSuite).filter(s => s.startsWith(`${rev}:`))).size, count);
  }
});

test('a complete TSV cannot hide a moved matrix entry, a deleted implementation or a missing consumer test', () => {
  const absent = new Set(['apps/core/src/resend.ts', 'apps/core/test/mail.db.test.ts']);
  const target = scenarios.find(row => row.feature === 'selfhost:A01').case.split(' → ').at(-1);
  absent.add(target);
  const errors = checkTraceability(source, path => !absent.has(path), { selfhost: '| A01 | different line |' });
  assert.ok(errors.some(error => error.includes('selfhost:A01') && error.includes('matrix')));
  assert.ok(errors.some(error => error.includes(target) && error.includes('implementation')));
  assert.ok(errors.some(error => error.includes('apps/core/test/mail.db.test.ts')));
  const trees = { paths: new Map(source.paths) };
  const path = 'packages/auth/src/index.ts';
  trees.paths.set(path, { ...trees.paths.get(path), base: '-' });
  assert.ok(checkTraceability(trees).some(error => error.includes(`source:B:${path}`)));
});

test('missingCleanJournalAndRename', () => {
  const missing = new Set([
    'packages/coredb/drizzle/meta/_journal.json',
    'packages/ui/src/components/theme-switcher.tsx',
    'packages/coredb/src/partners.ts',
  ]);
  const errors = checkMap(mapping.filter(r => !missing.has(r.path)), source, 'plan');
  assert.deepEqual(paths(errors), missing);
  const row = mapping.find(r => r.path.endsWith('/_journal.json'));
  for (const change of [{core: row.fork}, {conflict: 'D/D:both-auto'}, {target: ''}, {target: '../leak'}]) {
    const altered = mapping.map(r => r === row ? {...row, ...change} : r);
    assert.deepEqual(paths(checkMap(altered, source, 'plan')), new Set([row.path]));
  }
});

test('bothDeletedDoesNotMeanDisposable', () => {
  const deleted = 'apps/api/src/services/reward-engine.ts';
  const removed = 'apps/webapp/instrumentation-client.ts';
  const renamed = 'apps/webapp/src/components/theme-switcher.tsx';
  const bad = mapping.filter(r => r.path !== deleted).map(r => {
    if (r.path === removed) return {...r, decision: 'native', target: r.path};
    if (r.path === renamed) return {...r, rename: '-'};
    return r;
  });
  assert.deepEqual(paths(checkMap(bad, source, 'plan')), new Set([deleted, removed, renamed]));
  assert.ok(checkMap([...mapping, mapping[0]], source, 'plan').length);
});

test('TSV preserves Unicode and spaces; malformed rows cannot shift a column', () => {
  const line = 'path\trename\nСтарый путь\tНовый файл\n';
  assert.deepEqual(parseRows(line, ['path', 'rename']), [{path: 'Старый путь', rename: 'Новый файл'}]);
  for (const suffix of ['\n', 'без колонки', 'x\ty\tz', 'x\ty\0']) {
    assert.throws(() => parseRows(line + suffix, ['path', 'rename']), /row/);
  }
});

test('orphanClaimsAndFalseGreen: register protects actual effects and variants, not just totals', () => {
  const anchor = scenarios.find(r => r.feature === 'feature:W05');
  for (const change of [{expected: ''}, {expected: 'accepted'}, {targetSuite: 'a.test.js'}, {status: 'skipped'}]) {
    assert.ok(checkParity(scenarios.map(r => r === anchor ? {...r, ...change} : r), 'plan').length);
  }
  const old = scenarios.find(r => r.sourceSuite.startsWith('F:'));
  for (const missing of [old, scenarios.find(r => r.feature === 'selfhost:A21'), scenarios.find(r => r.feature === 'selfhost:L08')]) {
    assert.ok(checkParity(scenarios.filter(r => r !== missing), 'plan').some(s => s.includes(missing.case)));
  }
  assert.ok(checkParity([...scenarios, old], 'plan').length);
  assert.ok(checkParity(scenarios, 'release').length);
  assert.ok(checkMap(mapping, source, 'release').length);
});

test('P10: existing consumers need a frozen ACK, independent E needs both approvals, even on the same tree', t => {
  const dir = mkdtempSync(join(tmpdir(), 'profiles-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const candidate = {tree: '5'.repeat(40), commit: 'a'.repeat(40), revision: 'T'};
  const record = (name, value) => {
    const bytes = JSON.stringify(value);
    const hash = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(dir, `${name || hash}.json`), bytes);
    return hash;
  };
  function approve(profile, H, M, checks, requiresR) {
    const doc = {...candidate, profile, H, M, decision: 'accept', requiresR, receipts: {}};
    for (const check of checks) doc.receipts[check] = record(null, {...candidate, profile, H, M, check, result: 'passed', matched: 1});
    return doc;
  }
  const checks = ['existing-client', 'checkout-repository', 'paid-reconciliation', 'live-ingress', 'portal', 'mobile-contract', 'frozen-ack'];
  function consumer(H, M, sourceSha256, reviews) {
    const doc = approve('R', H, M, checks.filter(key => key !== 'frozen-ack'));
    const probe = { profile: 'hono', revision: H, scenario: 'frozenConsumer', status: 'passed',
      sideEffects: { confirmations: 3, acknowledgedRewards: 2, reviews }, artifactDigest: reviews ? 'a'.repeat(64) : 'b'.repeat(64) };
    const ack = { ...candidate, H, M, sourceSha256, profile: 'R', check: 'frozen-ack', result: 'passed', matched: 1, probe };
    doc.receipts['frozen-ack'] = record(null, ack);
    return { doc: { ...doc, sourceSha256 }, ack };
  }
  const { doc: historical, ack: original } = consumer('c183924c755c0c8149352948d78aa755e5659969', '08daa618fa986e94de3e40b5e9872e444112e339',
    '97eece99d79909e1a1b2cd4a9c7dd2b3c2e934ebc225f8bbe76e742448c8c81b', 0);
  const { doc: current, ack } = consumer('f835d3c97b0351c2ee44be1635a0cb6eeb6cef53', 'b467744992087eea8f92aa573715b52da39e3727',
    '2d27ee098c0305b7d1dba52ab2f79e7858a8bc4f9ea04687842acc8d1b235e6c', 2);
  const { doc: previous } = consumer('ea5f3e1b490f54b30be45fff2293cfc49794ced2', '106cc4689e025b24e1205115c4f51b584d6772aa',
    '2bded0e983015d709f8200b5b810b0ee70fa126afebae7a730df0ab6e962740b', 2);
  const r = { ...current, historical };
  for (const invalid of [historical, current, { ...previous, historical }, { ...r, historical: current }, { ...r, M: historical.M },
    { ...r, historical: { ...historical, sourceSha256: r.sourceSha256 } }]) {
    record('R', invalid);
    assert.throws(() => decisionsFor(dir, candidate, 'R'), /R admission/);
  }
  for (const changed of [{ probe: undefined }, { sourceSha256: historical.sourceSha256 }, { probe: original.probe },
    { probe: { ...ack.probe, artifactDigest: original.probe.artifactDigest } },
    { probe: { ...ack.probe, sideEffects: original.probe.sideEffects } }, { probe: { ...ack.probe, status: 'skipped' } }]) {
    record('R', { ...r, receipts: { ...r.receipts, 'frozen-ack': record(null, { ...ack, ...changed }) } });
    assert.throws(() => decisionsFor(dir, candidate, 'R'), /R observation/);
  }
  record('R', { ...r, historical: { ...historical, receipts: r.receipts } });
  assert.throws(() => decisionsFor(dir, candidate, 'R'), /R observation/);
  const rDigest = record('R', r);
  assert.equal(decisionsFor(dir, candidate, 'R').R.digest, rDigest);
  assert.throws(() => decisionsFor(dir, candidate, 'E'), /E.json/);
  const e = approve('E', '7'.repeat(40), '6'.repeat(40),
    ['O5-G', 'EE-license', 'approved-bank', 'refund', 'entitlements', 'device-M1-M8', 'client-rollback'], rDigest);
  record('E', e);
  assert.equal(decisionsFor(dir, candidate, 'E').E.M, e.M);
  for (const field of ['approved-bank', 'entitlements']) {
    record('E', {...e, receipts: {...e.receipts, [field]: undefined}});
    assert.throws(() => decisionsFor(dir, candidate, 'E'), /E admission/);
    assert.equal(decisionsFor(dir, candidate, 'R').R.M, r.M);
  }
  for (const change of [{H: r.H}, {M: r.M}, {H: historical.H}, {M: historical.M}, {H: previous.H}, {M: previous.M},
    {requiresR: '9'.repeat(64)}, {M: e.H}, {decision: 'block'}]) {
    record('E', {...e, ...change});
    assert.throws(() => decisionsFor(dir, candidate, 'E'), /E admission/);
  }
  record('E', e);
  for (const field of ['frozen-ack', 'checkout-repository', 'live-ingress']) {
    record('R', {...r, receipts: {...r.receipts, [field]: undefined}});
    for (const tier of ['R', 'E']) assert.throws(() => decisionsFor(dir, candidate, tier), /R admission/);
  }
  record('R', {...r, receipts: {...r.receipts, 'frozen-ack': r.receipts.portal}});
  assert.throws(() => decisionsFor(dir, candidate, 'R'), /R observation/);
});

test('standalone R includes H02–H08 current clients but not the EE-only results', () => {
  const pending = scenarios.filter(row => row.case.startsWith('[E] '));
  const regular = scenarios.filter(row => !row.case.startsWith('[E] '));
  assert.deepEqual(new Set(regular.map(r => r.feature)), new Set(scenarios.map(r => r.feature)));
  assert.ok(pending.some(r => r.feature === 'feature:H08'));
  const submitted = scenarios.map(row => pending.includes(row) ? row : {...row, status: 'passed', artifactDigest: register(row)});
  const proof = {profile: 'R', files: new Set(regular.map(r => r.targetSuite)), verify: (r, digest) => register(r) === digest};
  assert.deepEqual(checkParity(submitted, 'release', proof), []);
  assert.ok(checkParity(submitted, 'release', {...proof, profile: 'E'}).some(key => key.includes('H08')));
  assert.ok(checkParity(submitted.filter(r => !r.case.startsWith('[R] current consumer H04')), 'release', proof).length);
});

test('website scripts resolve to the actual static builder, refusing an obsolete assignment', () => {
  const old = 'apps/www/scripts/generate-sitemap.mts';
  const broken = mapping.map(row => row.path === old ? {...row, target: old} : row);
  assert.deepEqual(paths(checkMap(broken, source, 'plan')), new Set([old]));
  for (const row of mapping.filter(row => row.target.startsWith('apps/www/')))
    assert.ok(existsSync(new URL('../' + row.target, import.meta.url)), row.target);
});
test('noCreditForCloudOnly: an observed result is scoped to one tree, test, source case and effect', t => {
  const dir = mkdtempSync(join(tmpdir(), 'parity-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const tree = 'd'.repeat(40);
  const row = scenarios.find(r => r.feature === 'selfhost:L08');
  const commit = 'e'.repeat(40);
  const candidate = {tree, commit, revision: 'T'};
  const approvals = { R: {H: '1'.repeat(40), M: '2'.repeat(40), digest: '5'.repeat(64)} };
  const item = {id: register(row), suite: row.targetSuite, test: 'deliver only to approved relay', assertions: 3, status: 'passed'};
  const pass = {...candidate, profile: 'R', H: approvals.R.H, M: approvals.R.M, admission: approvals.R.digest,
    matched: 1, result: 'passed', isolated: true, cases: [item]};
  const record = (value) => {
    const bytes = JSON.stringify(value);
    const sha = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(dir, `${sha}.json`), bytes);
    return sha;
  };
  const digest = record(pass);
  const other = scenarios.find(r => r.feature === 'selfhost:A25');
  const separate = {...item, id: register(other), suite: other.targetSuite, test: 'revoke the last sandbox key'};
  const common = {...pass, cases: [item, separate], matched: 2};
  const all = record(common);
  assert.ok(evidenceFor(dir, candidate, approvals)(other, all));
  for (const change of [{status: 'skipped'}, {status: 'failed'}, {assertions: 0}, {test: ''}, {suite: row.targetSuite}]) {
    const invalid = record({...common, cases: [item, {...separate, ...change}]});
    assert.equal(evidenceFor(dir, candidate, approvals)(other, invalid), false);
  }
  for (const patch of [{matched: 1}, {profile: 'E'}, {H: '9'.repeat(40)}, {M: undefined}, {cases: [item,item]},
    {cases: [register(row), register(other)]}, {admission: undefined}]) {
    assert.equal(evidenceFor(dir, candidate, approvals)(row, record({...common,...patch})), false);
  }
  const merge = {...candidate, revision: 'I', commit: 'a'.repeat(40)};
  assert.equal(evidenceFor(dir, merge, approvals)(row, digest), false);
  assert.equal(evidenceFor(dir, candidate, approvals)(row, record({...pass, revision: 'I'})), false);
  assert.equal(evidenceFor(dir, candidate, approvals)(row, record({...pass, commit: merge.commit})), false);
  assert.equal(evidenceFor(dir, candidate, approvals)(row, record({...pass, matched: 0})), false);
  assert.equal(evidenceFor(dir, candidate, approvals)(row, record({...pass, commit: undefined})), false);
  assert.ok(evidenceFor(dir, merge, approvals)(row, record({...pass, ...merge})));
  assert.ok(evidenceFor(dir, candidate, approvals)(row, digest));
  for (const partial of [{revision: 'B'}, {revision: 'U'}, {tree:'c'.repeat(40)}, {isolated:false}, {result:'skipped'}, {cases:[]}]) {
    assert.equal(evidenceFor(dir, candidate, approvals)(row, record({...pass, ...partial})), false);
  }
  for (const effect of ['log only', 'RefRef Cloud only']) {
    assert.equal(evidenceFor(dir, candidate, approvals)({...row, expected: effect}, digest), false);
  }
  writeFileSync(join(dir, `${digest}.json`), '{}');
  assert.equal(evidenceFor(dir, candidate, approvals)(row, digest), false);
  assert.equal(evidenceFor(dir, candidate, approvals)(row, '../payload'), false);
});
