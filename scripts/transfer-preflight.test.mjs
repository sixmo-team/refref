import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { extract, classify, validateFiles } from '../packages/referral/src/transfer/preflight.ts';

const cwd = new URL('../', import.meta.url);
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const B = extract('B');
const F = extract('F');
const U = extract('U');

test('approved SHA, complete Git tree, journal order and raw SQL hashes', () => {
  for (const [chain, ref, count] of [[B, '81af934', 3], [F, '3c7a0d0', 8], [U, '3ea17bf', 2]]) {
    assert.equal(chain.sha, git('rev-parse', ref).trim());
    const paths = ['packages/coredb/drizzle'];
    if (chain !== U) paths.push('packages/coredb/src/schema.ts', 'packages/coredb/drizzle.config.ts',
      chain === B ? 'docker-compose.yml' : 'infra/migrate.mjs');
    const entries = git('ls-tree', '-r', chain.sha, ...paths);
    assert.equal(chain.tree, createHash('sha256').update(entries).digest('hex'));
    assert.equal(chain.steps.length, count);
    for (const step of chain.steps) {
      const sql = git('show', `${chain.sha}:packages/coredb/drizzle/${step.tag}.sql`);
      assert.equal(step.hash, createHash('sha256').update(sql).digest('hex'));
    }
  }
  assert.deepEqual(F.steps.slice(0, 3), B.steps);
  assert.equal(Object.keys(B.steps.at(-1).tables).length, 21);
  assert.equal(Object.keys(F.steps.at(-1).tables).length, 24);
  assert.ok(B.steps.at(-1).tables['public.apikey'].columns.user_id);
  assert.ok(F.steps.at(-1).tables['public.apikey'].columns.reference_id);
});

test('B push model and SQL agree on the 21 snapshot tables, columns and declared index names', () => {
  const snapshot = B.steps.at(-1).tables;
  const schema = B.files['packages/coredb/src/schema.ts'];
  const model = [...schema.matchAll(/pgTable\(\s*"(\w+)",([\s\S]*?)\n(?:\}|\))/g)];
  const ddl = B.steps.flatMap(step => [...step.sql.matchAll(/CREATE TABLE "(\w+)"/g)].map(m => `public.${m[1]}`));
  assert.deepEqual(ddl.sort(), Object.keys(snapshot).sort());
  assert.deepEqual(model.map(m => `public.${m[1]}`).sort(), ddl);
  for (const [, name, body] of model) {
    const table = snapshot[`public.${name}`];
    const fields = [...body.matchAll(/\b(?:text|timestamp|boolean|jsonb|numeric|integer|decimal)\("(\w+)"/g)];
    assert.deepEqual(['id', 'created_at', 'updated_at', ...fields.map(m => m[1])], Object.keys(table.columns));
    assert.deepEqual([...body.matchAll(/(?:uniqueIndex|index)\("(\w+)"\)/g)].map(m => m[1]).sort(), Object.keys(table.indexes).sort());
    assert.equal(table.columns.id.primaryKey, true);
  }
});

test('reject modified push schema, config, journal, SQL, metadata and additional migrations', () => {
  assert.throws(() => extract('../F'));
  for (const name of Object.keys(B.files).concat('packages/coredb/drizzle/0003_foreign.sql')) {
    assert.throws(() => validateFiles('B', { ...B.files, [name]: (B.files[name] ?? '') + '\n' }));
  }
});

test('lineage requires both independent catalog evidence and exact ordered rows', () => {
  const rows = F.steps.map(({ hash, when }) => ({ hash, created_at: String(when) }));
  const b = 'b'.repeat(64), f = 'f'.repeat(64), intermediate = '3'.repeat(64);
  const references = { B: b, F: f, 'F:4': intermediate };
  const identify = (journal, digest) => classify(F, journal, digest, references);
  assert.equal(identify(null, b), 'B_PUSH');
  assert.equal(identify([], b), 'UNKNOWN');
  assert.equal(identify(rows.slice(0, 3), b), 'B');
  assert.equal(identify(rows.slice(0, 4), intermediate), 'F:4');
  assert.equal(identify(rows, f), 'F');
  for (const journal of [null, [], [...rows, ...rows], rows.slice(0, 3), rows.toReversed(),
    [{ ...rows[0], created_at: '1' }, ...rows.slice(1)], [{ ...rows[0], hash: U.steps[0].hash }, ...rows.slice(1)]]) {
    assert.equal(identify(journal, f), 'UNKNOWN');
  }
  assert.equal(identify(rows, b), 'UNKNOWN');
  assert.equal(identify(rows, '0'.repeat(64)), 'UNKNOWN');
  assert.equal(classify(F, rows, f, {}), 'UNKNOWN');
});

test('CLI refuses unapproved modes and DSN arguments without leaking them', () => {
  const cli = fileURLToPath(new URL('packages/referral/scripts/transfer/main.ts', cwd));
  for (const args of [[], ['import'], ['verify'], ['inspect', 'synthetic-private-value'], ['inspect']]) {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
      cwd, env: { NODE_NO_WARNINGS: '1', PGHOST: 'synthetic-private-value' }, encoding: 'utf8',
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.trim(), 'Transfer inspection refused.');
  }
});
