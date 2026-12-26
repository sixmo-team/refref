import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { extract, pages } from '../src/transfer/preflight.js';
import { projectBase } from '../src/transfer/recovery.js';
import { computeSourceDigest } from '../src/transfer/verify.js';
import { legacyFixture } from './transfer-source.js';

let cluster: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => { cluster = await startPostgres(); }, 60_000);
afterAll(async () => { await cluster?.close(); });

it('baseIsNotAnEmptyFork: project a pushed copy by FK and compare before converting old template literals', async () => {
  const { sql: source } = await legacyFixture(cluster, 'bare', 3, true);
  const { sql: copy } = await legacyFixture(cluster, 'archived', 3);
  await source`INSERT INTO public."user"(id,name,email,email_verified) VALUES ('owner','legacy','owner@example.invalid',false)`;
  await source`INSERT INTO apikey(id,key,user_id) VALUES ('key','synthetic-only','owner')`;
  await source`INSERT INTO product(id,name) VALUES ('project','Legacy')`;
  await source`INSERT INTO program(id,product_id,program_template_id,name,status)
    VALUES ('program','project','single-sided','Historical','active')`;
  await source`INSERT INTO reward_rule(id,program_id,name,type,config,priority,is_active)
    VALUES ('rule','program','Old','referrer_purchase_reward',
    '{"schemaVersion":1,"reward":{"type":"cash","unit":"percentage","amount":4.000001},"trigger":{"event":"purchase"},"participantType":"referrer"}',1,true)`;
  const tables = extract('B').steps.at(-1)!.tables;
  const counts = Object.fromEntries(Object.keys(tables).map(t => [t, ['user','apikey','product','program','reward_rule']
    .includes(t.slice(7)) ? '1' : '0']));
  const before = await source.begin('isolation level repeatable read read only', async tx =>
    computeSourceDigest(name => pages(tx, name, tables, tables), counts));
  const project = () => source.begin('isolation level repeatable read read only', async src =>
    copy.begin('isolation level serializable', async dst => projectBase(src, dst, tables)));
  await project();
  expect(await copy.begin('isolation level repeatable read read only', async tx =>
    computeSourceDigest(name => pages(tx, name, tables, tables), counts))).toBe(before);
  await expect(project()).rejects.toThrow();
  expect(await copy`SELECT user_id FROM apikey`).toMatchObject([{ user_id: 'owner' }]);
  expect(await source`SELECT to_regclass('drizzle.__drizzle_migrations') AS journal`).toMatchObject([{ journal: null }]);
  expect(await source`SELECT config#>>'{reward,unit}' AS unit FROM reward_rule`).toMatchObject([{ unit: 'percentage' }]);
  expect(await copy`SELECT config#>>'{reward,amount}' AS amount FROM reward_rule`).toMatchObject([{ amount: '4.000001' }]);
});
