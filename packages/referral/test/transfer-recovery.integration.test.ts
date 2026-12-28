import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../coredb/test/disposable-postgres.js';
import { classify, extract, inventory, pages } from '../src/transfer/preflight.js';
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
  await source`INSERT INTO participant(id,product_id,external_id) VALUES ('seller','project','merchant')`;
  await source`INSERT INTO referral(id,referrer_id,external_id) VALUES ('ref','seller','customer')`;
  await source`INSERT INTO event_definition(id,name,type) VALUES ('sale','Purchase','purchase')`;
  await source`INSERT INTO event(id,product_id,program_id,referral_id,event_definition_id,status,metadata)
    VALUES ('event','project','program','ref','sale','processed','{"schemaVersion":1,"orderId":"00042","orderAmount":10}')`;
  await source`INSERT INTO reward(id,participant_id,program_id,reward_rule_id,event_id,reward_type,status,currency,amount)
    VALUES ('credit','seller','program','rule','event','cash','approved','USD',4.00)`;
  const tables = extract('B').steps.at(-1)!.tables;
  const populated = ['user','apikey','product','program','reward_rule','participant','referral','event_definition','event','reward'];
  const counts = Object.fromEntries(Object.keys(tables).map(t => [t, populated.includes(t.slice(7)) ? '1' : '0']));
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
  const { catalogs } = await legacyFixture(cluster, 'reference', 8);
  const fork = extract('F');
  const stages = await copy.begin('isolation level serializable', async tx => {
    const stages = [];
    for (const step of fork.steps.slice(3)) {
      await tx`SET LOCAL search_path = public, pg_catalog`;
      for (const statement of step.sql.split('--> statement-breakpoint')) if (statement.trim()) await tx.unsafe(statement);
      await tx`SET LOCAL search_path = pg_catalog`;
      await tx`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES (${step.hash},${step.when})`;
      const db = await inventory(tx);
      stages.push(classify(fork, db.journal, db.summary.schema, catalogs));
    }
    return stages;
  });
  expect(stages).toEqual(['F:4', 'F:5', 'F:6', 'F:7', 'F']);
  expect(await copy`SELECT reference_id,config_id FROM apikey`).toMatchObject([{ reference_id: 'owner', config_id: 'default' }]);
  expect(await copy`SELECT product_id,program_id,refcode_id,applied_code FROM referral`)
    .toMatchObject([{ product_id: 'project', program_id: 'program', refcode_id: null, applied_code: null }]);
  expect(await copy`SELECT business_key,occurred_at FROM event`).toMatchObject([{ business_key: '00042', occurred_at: null }]);
  expect(await copy`SELECT w.amount::text, w.status, r.config#>>'{reward,unit}' AS unit FROM reward w JOIN reward_rule r ON r.id=w.reward_rule_id`)
    .toMatchObject([{ amount: '4.00', status: 'approved', unit: 'fixed' }]);
  expect(await source`SELECT config#>>'{reward,unit}' AS unit FROM reward_rule`).toMatchObject([{ unit: 'percentage' }]);
});
